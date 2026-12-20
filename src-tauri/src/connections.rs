use serde::Serialize;
use std::os::windows::process::CommandExt;
use windows::core::{GUID, HSTRING, PCWSTR};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::NetworkManagement::WiFi::{
    dot11_BSS_type_infrastructure, dot11_radio_state_off, wlan_connection_mode_profile,
    wlan_interface_state_connected, wlan_intf_opcode_current_connection,
    wlan_intf_opcode_radio_state, WlanCloseHandle, WlanConnect, WlanDeleteProfile,
    WlanDisconnect, WlanEnumInterfaces, WlanFreeMemory, WlanGetAvailableNetworkList,
    WlanGetProfileList, WlanOpenHandle, WlanQueryInterface, WlanScan, WlanSetProfile,
    DOT11_SSID, WLAN_AVAILABLE_NETWORK_CONNECTED, WLAN_AVAILABLE_NETWORK_HAS_PROFILE,
    WLAN_AVAILABLE_NETWORK_LIST, WLAN_CONNECTION_ATTRIBUTES, WLAN_CONNECTION_PARAMETERS,
    WLAN_INTERFACE_INFO_LIST, WLAN_PROFILE_INFO_LIST, WLAN_RADIO_STATE,
};

const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Serialize, Clone)]
pub struct WifiNetwork {
    ssid: String,
    signal: u32,
    secured: bool,
    connected: bool,
    known: bool,
}

#[derive(Serialize)]
pub struct BluetoothDeviceInfo {
    id: String,
    name: String,
    connected: bool,
}

struct Wlan {
    handle: HANDLE,
    interface: GUID,
}

impl Wlan {
    fn open() -> Result<Self, String> {
        unsafe {
            let mut negotiated = 0u32;
            let mut handle = HANDLE::default();
            if WlanOpenHandle(2, None, &mut negotiated, &mut handle) != 0 {
                return Err("Wi-Fi is not available on this PC".into());
            }
            let mut list: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
            let status = WlanEnumInterfaces(handle, None, &mut list);
            let interface = if status == 0 && !list.is_null() && (*list).dwNumberOfItems > 0 {
                Some((*list).InterfaceInfo[0].InterfaceGuid)
            } else {
                None
            };
            if !list.is_null() {
                WlanFreeMemory(list as *const _);
            }
            match interface {
                Some(interface) => Ok(Wlan { handle, interface }),
                None => {
                    WlanCloseHandle(handle, None);
                    Err("No Wi-Fi adapter found".into())
                }
            }
        }
    }
}

impl Drop for Wlan {
    fn drop(&mut self) {
        unsafe { WlanCloseHandle(self.handle, None) };
    }
}

fn ssid_to_string(ssid: &DOT11_SSID) -> String {
    let len = (ssid.uSSIDLength as usize).min(ssid.ucSSID.len());
    String::from_utf8_lossy(&ssid.ucSSID[..len]).into_owned()
}

fn ssid_from_str(name: &str) -> Result<DOT11_SSID, String> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return Err("Invalid network name".into());
    }
    let mut ssid = DOT11_SSID { uSSIDLength: bytes.len() as u32, ucSSID: [0; 32] };
    ssid.ucSSID[..bytes.len()].copy_from_slice(bytes);
    Ok(ssid)
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

fn profile_xml(ssid: &str, password: Option<&str>) -> String {
    let name = xml_escape(ssid);
    let security = match password {
        Some(key) => format!(
            "<authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption>\
             <sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>",
            xml_escape(key)
        ),
        None => "<authEncryption><authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX></authEncryption>".to_string(),
    };
    format!(
        "<?xml version=\"1.0\"?><WLANProfile xmlns=\"http://www.microsoft.com/networking/WLAN/profile/v1\">\
         <name>{name}</name><SSIDConfig><SSID><name>{name}</name></SSID></SSIDConfig>\
         <connectionType>ESS</connectionType><connectionMode>auto</connectionMode>\
         <MSM><security>{security}</security></MSM></WLANProfile>"
    )
}

pub(crate) fn get_current_connection_via_netsh() -> Option<(String, u32)> {
    let output = std::process::Command::new("netsh")
        .args(["wlan", "show", "interfaces"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut ssid = String::new();
    let mut signal = 80u32;
    let mut is_connected = false;
    let mut is_disconnected = false;

    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("SSID") && !trimmed.starts_with("BSSID") {
            if let Some((key, val)) = trimmed.split_once(':') {
                if key.trim().eq_ignore_ascii_case("SSID") {
                    let v = val.trim();
                    if !v.is_empty() {
                        ssid = v.to_string();
                    }
                }
            }
            continue;
        }
        if let Some((key, val)) = trimmed.split_once(':') {
            let key = key.trim().to_lowercase();
            let val_lower = val.trim().to_lowercase();
            if key == "state" || key == "trạng thái" {
                if val_lower.contains("disconnected") || val_lower.contains("ngắt kết nối") {
                    is_disconnected = true;
                } else if val_lower.contains("connected") || val_lower.contains("đã kết nối") {
                    is_connected = true;
                }
            } else if key == "signal" || key == "tín hiệu" {
                let sig_str = val.trim().trim_end_matches('%').trim();
                if let Ok(num) = sig_str.parse::<u32>() {
                    signal = num;
                }
            }
        }
    }

    if !is_disconnected && !ssid.is_empty() && (is_connected || !text.is_empty()) {
        Some((ssid, signal))
    } else {
        None
    }
}

fn has_saved_profile(wlan: &Wlan, ssid: &str) -> bool {
    unsafe {
        let mut prof_list: *mut WLAN_PROFILE_INFO_LIST = std::ptr::null_mut();
        if WlanGetProfileList(wlan.handle, &wlan.interface, None, &mut prof_list) == 0 && !prof_list.is_null() {
            let count = (*prof_list).dwNumberOfItems as usize;
            let items = std::slice::from_raw_parts((*prof_list).ProfileInfo.as_ptr(), count);
            let found = items.iter().any(|item| {
                let name_slice = &item.strProfileName;
                let end = name_slice.iter().position(|&c| c == 0).unwrap_or(name_slice.len());
                String::from_utf16_lossy(&name_slice[..end]).trim() == ssid
            });
            WlanFreeMemory(prof_list as *mut _);
            return found;
        }
    }
    false
}

fn connect_network(ssid: &str, password: Option<&str>) -> Result<(), String> {
    // Configure WPA2 profile when password is supplied, or create an open profile if none exists yet.
    if let Ok(wlan) = Wlan::open() {
        let pw_opt = password.filter(|p| !p.is_empty());
        if pw_opt.is_some() || !has_saved_profile(&wlan, ssid) {
            unsafe {
                let xml = wide(&profile_xml(ssid, pw_opt));
                let mut reason = 0u32;
                let _ = WlanSetProfile(wlan.handle, &wlan.interface, 0, PCWSTR(xml.as_ptr()), None, true, None, &mut reason);
            }
        }
    }

    // Primary action: netsh wlan connect name="<Tên_Profile>"
    let output = std::process::Command::new("netsh")
        .args(["wlan", "connect", &format!("name={}", ssid)])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    match output {
        Ok(out) => {
            let out_str = String::from_utf8_lossy(&out.stdout);
            let err_str = String::from_utf8_lossy(&out.stderr);
            if !out.status.success() || out_str.contains("failed") || out_str.contains("error") {
                // Fallback to WlanConnect API
                if let Ok(wlan) = Wlan::open() {
                    if let Ok(mut dot11) = ssid_from_str(ssid) {
                        let profile_name = wide(ssid);
                        unsafe {
                            let params = WLAN_CONNECTION_PARAMETERS {
                                wlanConnectionMode: wlan_connection_mode_profile,
                                strProfile: PCWSTR(profile_name.as_ptr()),
                                pDot11Ssid: &mut dot11,
                                pDesiredBssidList: std::ptr::null_mut(),
                                dot11BssType: dot11_BSS_type_infrastructure,
                                dwFlags: 0,
                            };
                            if WlanConnect(wlan.handle, &wlan.interface, &params, None) == 0 {
                                return Ok(());
                            }
                        }
                    }
                }
                let msg = if !err_str.trim().is_empty() {
                    err_str.trim().to_string()
                } else if !out_str.trim().is_empty() {
                    out_str.trim().to_string()
                } else {
                    "Could not connect to Wi-Fi".to_string()
                };
                return Err(msg);
            }
            Ok(())
        }
        Err(e) => Err(format!("Failed to execute netsh: {}", e)),
    }
}

pub(crate) fn fast_wlan_status() -> Option<(bool, bool, Option<String>)> {
    let wlan = Wlan::open().ok()?;
    unsafe {
        let mut data_size = 0u32;
        let mut data: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut connected = false;
        let mut ssid_out = None;
        if WlanQueryInterface(
            wlan.handle,
            &wlan.interface,
            wlan_intf_opcode_current_connection,
            None,
            &mut data_size,
            &mut data,
            None,
        ) == 0
            && !data.is_null()
        {
            let attrs = &*(data as *const WLAN_CONNECTION_ATTRIBUTES);
            if attrs.isState == wlan_interface_state_connected {
                connected = true;
                let dot11 = &attrs.wlanAssociationAttributes.dot11Ssid;
                let len = (dot11.uSSIDLength as usize).min(dot11.ucSSID.len());
                let ssid = String::from_utf8_lossy(&dot11.ucSSID[..len])
                    .trim_matches('\0')
                    .trim()
                    .to_string();
                if !ssid.is_empty() {
                    ssid_out = Some(ssid);
                }
            }
            WlanFreeMemory(data);
        }

        if connected {
            return Some((true, true, ssid_out));
        }

        let mut radio_size = 0u32;
        let mut radio_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut enabled = true;
        if WlanQueryInterface(
            wlan.handle,
            &wlan.interface,
            wlan_intf_opcode_radio_state,
            None,
            &mut radio_size,
            &mut radio_ptr,
            None,
        ) == 0
            && !radio_ptr.is_null()
        {
            let state = &*(radio_ptr as *const WLAN_RADIO_STATE);
            let phys = (state.dwNumberOfPhys as usize).min(state.PhyRadioState.len());
            if phys > 0 {
                enabled = state.PhyRadioState[..phys].iter().any(|phy| {
                    phy.dot11SoftwareRadioState != dot11_radio_state_off
                        && phy.dot11HardwareRadioState != dot11_radio_state_off
                });
            }
            WlanFreeMemory(radio_ptr);
        }

        Some((enabled, false, None))
    }
}

fn scan_wifi_via_netsh(
    known_profiles: &std::collections::HashSet<String>,
    current_ssid: &str,
    current_signal: u32,
) -> Vec<WifiNetwork> {
    use std::collections::HashMap;

    let output = std::process::Command::new("netsh")
        .args(["wlan", "show", "networks", "mode=bssid"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    let Ok(out) = output else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut by_ssid: HashMap<String, WifiNetwork> = HashMap::new();
    let mut active_ssid = String::new();
    let mut active_secured: bool;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some((left, right)) = line.split_once(':') {
            let key = left.trim();
            let val = right.trim();
            let key_lower = key.to_ascii_lowercase();

            if key_lower.starts_with("ssid ") && key_lower[5..].trim().chars().all(|c| c.is_ascii_digit()) {
                active_ssid = val.to_string();
                active_secured = true;
                if !active_ssid.is_empty() {
                    let connected = !current_ssid.is_empty() && active_ssid == current_ssid;
                    let known = known_profiles.contains(&active_ssid) || connected;
                    by_ssid.entry(active_ssid.clone()).or_insert(WifiNetwork {
                        ssid: active_ssid.clone(),
                        signal: if connected && current_signal > 0 { current_signal } else { 0 },
                        secured: active_secured,
                        connected,
                        known,
                    });
                }
                continue;
            }

            if active_ssid.is_empty() {
                continue;
            }

            if key_lower.contains("authentication") || key_lower.contains("xác thực") {
                active_secured = !val.to_ascii_lowercase().contains("open") && !val.to_ascii_lowercase().contains("mở");
                if let Some(entry) = by_ssid.get_mut(&active_ssid) {
                    entry.secured = active_secured;
                }
            } else if val.ends_with('%') {
                if let Ok(pct) = val.trim_end_matches('%').trim().parse::<u32>() {
                    if let Some(entry) = by_ssid.get_mut(&active_ssid) {
                        entry.signal = entry.signal.max(pct.min(100));
                    }
                }
            }
        }
    }

    if !current_ssid.is_empty() {
        by_ssid.entry(current_ssid.to_string()).or_insert(WifiNetwork {
            ssid: current_ssid.to_string(),
            signal: if current_signal > 0 { current_signal } else { 80 },
            secured: true,
            connected: true,
            known: true,
        });
    }

    let mut list: Vec<WifiNetwork> = by_ssid.into_values().collect();
    list.sort_by(|a, b| {
        b.connected
            .cmp(&a.connected)
            .then_with(|| b.signal.cmp(&a.signal))
            .then_with(|| b.known.cmp(&a.known))
            .then_with(|| a.ssid.to_lowercase().cmp(&b.ssid.to_lowercase()))
    });
    list
}

fn scan_nearby_wifi_networks() -> Result<Vec<WifiNetwork>, String> {
    use std::collections::{HashMap, HashSet};

    let Ok(wlan) = Wlan::open() else {
        if let Some((ssid, signal)) = get_current_connection_via_netsh() {
            return Ok(vec![WifiNetwork {
                ssid,
                signal,
                secured: true,
                connected: true,
                known: true,
            }]);
        }
        return Ok(Vec::new());
    };

    unsafe {
        // 1. Collect known profile names
        let mut known_profiles: HashSet<String> = HashSet::new();
        let mut prof_list: *mut WLAN_PROFILE_INFO_LIST = std::ptr::null_mut();
        if WlanGetProfileList(wlan.handle, &wlan.interface, None, &mut prof_list) == 0 && !prof_list.is_null() {
            let count = (*prof_list).dwNumberOfItems as usize;
            let items = std::slice::from_raw_parts((*prof_list).ProfileInfo.as_ptr(), count);
            for item in items {
                let name_slice = &item.strProfileName;
                let end = name_slice.iter().position(|&c| c == 0).unwrap_or(name_slice.len());
                let name = String::from_utf16_lossy(&name_slice[..end]).trim().to_string();
                if !name.is_empty() {
                    known_profiles.insert(name);
                }
            }
            WlanFreeMemory(prof_list as *mut _);
        }

        // 2. Check current connected SSID + signal
        let mut current_ssid = String::new();
        let mut current_signal = 0u32;
        let mut current_secured = true;
        let mut data_size = 0u32;
        let mut data: *mut std::ffi::c_void = std::ptr::null_mut();
        if WlanQueryInterface(
            wlan.handle,
            &wlan.interface,
            wlan_intf_opcode_current_connection,
            None,
            &mut data_size,
            &mut data,
            None,
        ) == 0
            && !data.is_null()
        {
            let attrs = &*(data as *const WLAN_CONNECTION_ATTRIBUTES);
            if attrs.isState == wlan_interface_state_connected {
                let dot11 = &attrs.wlanAssociationAttributes.dot11Ssid;
                let len = (dot11.uSSIDLength as usize).min(dot11.ucSSID.len());
                current_ssid = String::from_utf8_lossy(&dot11.ucSSID[..len]).trim().to_string();
                current_signal = attrs.wlanAssociationAttributes.wlanSignalQuality.min(100);
                current_secured = attrs.wlanSecurityAttributes.bSecurityEnabled.as_bool();
            }
            WlanFreeMemory(data);
        }
        if current_ssid.is_empty() {
            if let Some((ssid, sig)) = get_current_connection_via_netsh() {
                current_ssid = ssid;
                current_signal = sig;
            }
        }

        // 3. Read immediately available networks without blocking on WlanScan
        let mut avail_list: *mut WLAN_AVAILABLE_NETWORK_LIST = std::ptr::null_mut();
        let status = WlanGetAvailableNetworkList(wlan.handle, &wlan.interface, 0, None, &mut avail_list);

        if status == 0 && !avail_list.is_null() {
            let count = (*avail_list).dwNumberOfItems as usize;
            let entries = std::slice::from_raw_parts((*avail_list).Network.as_ptr(), count);
            let mut by_ssid: HashMap<String, WifiNetwork> = HashMap::new();

            for entry in entries {
                let len = (entry.dot11Ssid.uSSIDLength as usize).min(entry.dot11Ssid.ucSSID.len());
                if len == 0 {
                    continue;
                }
                let ssid = String::from_utf8_lossy(&entry.dot11Ssid.ucSSID[..len])
                    .trim_matches('\0')
                    .trim()
                    .to_string();
                if ssid.is_empty() {
                    continue;
                }

                let sig = entry.wlanSignalQuality.min(100);
                let secured = entry.bSecurityEnabled.as_bool();
                let connected = (entry.dwFlags & WLAN_AVAILABLE_NETWORK_CONNECTED) != 0
                    || (!current_ssid.is_empty() && ssid == current_ssid);
                let known = (entry.dwFlags & WLAN_AVAILABLE_NETWORK_HAS_PROFILE) != 0
                    || known_profiles.contains(&ssid);

                by_ssid
                    .entry(ssid.clone())
                    .and_modify(|existing| {
                        existing.signal = existing.signal.max(sig);
                        existing.secured |= secured;
                        existing.connected |= connected;
                        existing.known |= known;
                    })
                    .or_insert(WifiNetwork {
                        ssid,
                        signal: sig,
                        secured,
                        connected,
                        known,
                    });
            }
            WlanFreeMemory(avail_list as *mut _);

            if !current_ssid.is_empty() {
                by_ssid.entry(current_ssid.clone()).or_insert(WifiNetwork {
                    ssid: current_ssid.clone(),
                    signal: if current_signal > 0 { current_signal } else { 80 },
                    secured: current_secured,
                    connected: true,
                    known: true,
                });
            }

            if !by_ssid.is_empty() {
                // Ask WLAN driver to refresh nearby APs in background for the next poll without delaying this return.
                std::thread::spawn(|| {
                    if let Ok(bg_wlan) = Wlan::open() {
                        let _ = WlanScan(bg_wlan.handle, &bg_wlan.interface, None, None, None);
                    }
                });
                let mut result: Vec<WifiNetwork> = by_ssid.into_values().collect();
                result.sort_by(|a, b| {
                    b.connected
                        .cmp(&a.connected)
                        .then_with(|| b.signal.cmp(&a.signal))
                        .then_with(|| b.known.cmp(&a.known))
                        .then_with(|| a.ssid.to_lowercase().cmp(&b.ssid.to_lowercase()))
                });
                return Ok(result);
            }
        } else if !avail_list.is_null() {
            WlanFreeMemory(avail_list as *mut _);
        }

        // 4. Fallback via `netsh wlan show networks mode=bssid` (in-range networks only)
        let netsh_list = scan_wifi_via_netsh(&known_profiles, &current_ssid, current_signal);
        if !netsh_list.is_empty() {
            return Ok(netsh_list);
        }

        // Never populate offline saved profiles; if nothing else is in range, return only connected network (if any).
        if !current_ssid.is_empty() {
            return Ok(vec![WifiNetwork {
                ssid: current_ssid,
                signal: if current_signal > 0 { current_signal } else { 80 },
                secured: current_secured,
                connected: true,
                known: true,
            }]);
        }
    }

    Ok(Vec::new())
}

#[tauri::command]
pub async fn wifi_scan() -> Result<Vec<WifiNetwork>, String> {
    tauri::async_runtime::spawn_blocking(scan_nearby_wifi_networks).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wifi_connect(ssid: String, password: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || connect_network(&ssid, password.as_deref().filter(|p| !p.is_empty())))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wifi_disconnect() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let _ = std::process::Command::new("netsh")
            .args(["wlan", "disconnect"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        if let Ok(wlan) = Wlan::open() {
            unsafe {
                let _ = WlanDisconnect(wlan.handle, &wlan.interface, None);
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wifi_forget(ssid: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::process::Command::new("netsh")
            .args(["wlan", "delete", "profile", &format!("name={}", ssid)])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        if let Ok(wlan) = Wlan::open() {
            let name = wide(&ssid);
            unsafe {
                let _ = WlanDeleteProfile(wlan.handle, &wlan.interface, PCWSTR(name.as_ptr()), None);
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct LanStatus {
    present: bool,
    connected: bool,
    name: String,
}

fn lan_status_sync() -> LanStatus {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    const IF_TYPE_ETHERNET: u32 = 6;
    const VIRTUAL_MARKERS: [&str; 10] =
        ["virtual", "vmware", "hyper-v", "vethernet", "vpn", "tap-", "tunnel", "loopback", "docker", "bluetooth"];
    let none = LanStatus { present: false, connected: false, name: String::new() };
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS;

    unsafe {
        let mut size = 0u32;
        GetAdaptersAddresses(0, flags, None, None, &mut size);
        if size == 0 {
            return none;
        }
        let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
        let first = buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
        if GetAdaptersAddresses(0, flags, None, Some(first), &mut size) != 0 {
            return none;
        }

        let mut status = none;
        let mut adapter = first as *const IP_ADAPTER_ADDRESSES_LH;
        while !adapter.is_null() {
            let a = &*adapter;
            let description = a.Description.to_string().unwrap_or_default();
            let lowered = description.to_lowercase();
            if a.IfType == IF_TYPE_ETHERNET
                && a.PhysicalAddressLength > 0
                && !VIRTUAL_MARKERS.iter().any(|marker| lowered.contains(marker))
            {
                status.present = true;
                let has_route = !a.FirstGatewayAddress.is_null();
                if a.OperStatus == IfOperStatusUp && has_route && !status.connected {
                    status.connected = true;
                    status.name = a.FriendlyName.to_string().unwrap_or(description);
                }
            }
            adapter = a.Next;
        }
        status
    }
}

#[tauri::command]
pub async fn get_lan_status() -> LanStatus {
    tauri::async_runtime::spawn_blocking(lan_status_sync)
        .await
        .unwrap_or(LanStatus { present: false, connected: false, name: String::new() })
}

#[tauri::command]
pub fn open_ethernet_settings() {
    use windows::Win32::UI::Shell::ShellExecuteA;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    unsafe {
        let _ = ShellExecuteA(
            None,
            windows::core::PCSTR(c"open".as_ptr() as *const u8),
            windows::core::PCSTR(c"ms-settings:network-ethernet".as_ptr() as *const u8),
            windows::core::PCSTR::null(),
            windows::core::PCSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

fn paired_bluetooth_devices() -> Result<Vec<BluetoothDeviceInfo>, String> {
    use windows::Devices::Bluetooth::{BluetoothConnectionStatus, BluetoothDevice};
    use windows::Devices::Enumeration::DeviceInformation;
    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
    }
    let selector = BluetoothDevice::GetDeviceSelectorFromPairingState(true).map_err(|e| e.to_string())?;
    let infos = DeviceInformation::FindAllAsyncAqsFilter(&selector)
        .and_then(|op| op.get())
        .map_err(|e| e.to_string())?;
    let mut devices = Vec::new();
    for i in 0..infos.Size().unwrap_or(0) {
        let Ok(info) = infos.GetAt(i) else { continue };
        let (Ok(id), Ok(name)) = (info.Id(), info.Name()) else { continue };
        let connected = BluetoothDevice::FromIdAsync(&id)
            .and_then(|op| op.get())
            .and_then(|device| device.ConnectionStatus())
            .map(|status| status == BluetoothConnectionStatus::Connected)
            .unwrap_or(false);
        devices.push(BluetoothDeviceInfo { id: id.to_string(), name: name.to_string(), connected });
    }
    devices.sort_by(|a, b| b.connected.cmp(&a.connected).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(devices)
}

#[tauri::command]
pub async fn bluetooth_devices() -> Result<Vec<BluetoothDeviceInfo>, String> {
    tauri::async_runtime::spawn_blocking(paired_bluetooth_devices).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn bluetooth_unpair(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use windows::Devices::Enumeration::{DeviceInformation, DeviceUnpairingResultStatus};
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
        }
        let info = DeviceInformation::CreateFromIdAsync(&HSTRING::from(id))
            .and_then(|op| op.get())
            .map_err(|e| e.to_string())?;
        let result = info
            .Pairing()
            .and_then(|pairing| pairing.UnpairAsync())
            .and_then(|op| op.get())
            .map_err(|e| e.to_string())?;
        match result.Status() {
            Ok(DeviceUnpairingResultStatus::Unpaired) | Ok(DeviceUnpairingResultStatus::AlreadyUnpaired) => Ok(()),
            _ => Err("Could not remove this device".to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
