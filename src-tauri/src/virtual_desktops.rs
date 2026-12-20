use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};
use windows::core::{GUID, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HWND, WAIT_OBJECT_0};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegGetValueW, RegNotifyChangeKeyValue, RegOpenKeyExW, HKEY,
    HKEY_CURRENT_USER, KEY_NOTIFY, KEY_READ, REG_NOTIFY_CHANGE_LAST_SET,
    REG_NOTIFY_CHANGE_NAME, RRF_RT_REG_BINARY,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY,
    VK_D, VK_LCONTROL, VK_LEFT, VK_LWIN, VK_RIGHT,
};
use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};

const VD_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops";
const MAX_APPS_PER_DESKTOP: usize = 4;

static VD_ICON_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceAppIcon {
    pub name: String,
    pub path: String,
    pub icon: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct VirtualDesktopState {
    pub count: usize,
    pub current: usize,
    pub apps_by_desktop: Vec<Vec<WorkspaceAppIcon>>,
}

fn read_reg_binary(subkey: &str, value_name: &str) -> Option<Vec<u8>> {
    let key_w: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let val_w: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
    let mut size: u32 = 0;

    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(key_w.as_ptr()),
            PCWSTR(val_w.as_ptr()),
            RRF_RT_REG_BINARY,
            None,
            None,
            Some(&mut size),
        )
    };
    if status != ERROR_SUCCESS || size == 0 {
        return None;
    }

    let mut buf = vec![0u8; size as usize];
    let status2 = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(key_w.as_ptr()),
            PCWSTR(val_w.as_ptr()),
            RRF_RT_REG_BINARY,
            None,
            Some(buf.as_mut_ptr() as *mut _),
            Some(&mut size),
        )
    };
    if status2 != ERROR_SUCCESS {
        return None;
    }
    buf.truncate(size as usize);
    Some(buf)
}

fn guid_to_le_bytes(g: &GUID) -> [u8; 16] {
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&g.data1.to_le_bytes());
    out[4..6].copy_from_slice(&g.data2.to_le_bytes());
    out[6..8].copy_from_slice(&g.data3.to_le_bytes());
    out[8..16].copy_from_slice(&g.data4);
    out
}

fn read_desktop_guids() -> (Vec<[u8; 16]>, usize, usize) {
    let ids_bytes = read_reg_binary(VD_SUBKEY, "VirtualDesktopIDs").unwrap_or_default();
    let ids: Vec<[u8; 16]> = ids_bytes
        .chunks_exact(16)
        .filter_map(|chunk| <[u8; 16]>::try_from(chunk).ok())
        .collect();

    let count = ids.len().max(1);
    let current_bytes = read_reg_binary(VD_SUBKEY, "CurrentVirtualDesktop");

    let current = if let Some(cur) = current_bytes.as_deref() {
        if cur.len() == 16 {
            ids.iter().position(|id| id.as_slice() == cur).unwrap_or(0)
        } else {
            0
        }
    } else {
        0
    };

    (ids, count, current)
}

fn cached_workspace_app_icon(dedup_key: &str, app_info: &crate::types::AppInfo) -> Option<String> {
    let cache = VD_ICON_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(icon) = guard.get(dedup_key) {
            return Some(icon.clone());
        }
    }
    let icon = crate::commands::resolve_open_window_icon_sync(app_info)?;
    if let Ok(mut guard) = cache.lock() {
        guard.insert(dedup_key.to_string(), icon.clone());
    }
    Some(icon)
}

fn collect_apps_by_desktop(ids: &[[u8; 16]], count: usize, current: usize) -> Vec<Vec<WorkspaceAppIcon>> {
    let mut grouped: Vec<Vec<WorkspaceAppIcon>> = vec![Vec::new(); count];
    let mut seen: Vec<HashSet<String>> = vec![HashSet::new(); count];

    let com_ok = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok() };
    let manager: Option<IVirtualDesktopManager> =
        unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_ALL).ok() };

    let open_windows = crate::services::enumerate_open_windows_all_desktops();

    for app_info in open_windows {
        let lower_path = app_info.path.to_lowercase();
        if lower_path.contains("nectar.exe") {
            continue;
        }
        let Some(hwnd_raw) = app_info.hwnd else {
            continue;
        };
        let hwnd = HWND(hwnd_raw as *mut _);

        let desktop_idx = if ids.is_empty() || count == 1 {
            Some(0)
        } else if let Some(ref mgr) = manager {
            match unsafe { mgr.GetWindowDesktopId(hwnd) } {
                Ok(guid) => {
                    let bytes = guid_to_le_bytes(&guid);
                    if bytes == [0u8; 16] {
                        None
                    } else {
                        ids.iter().position(|id| *id == bytes)
                    }
                }
                Err(_) => match unsafe { mgr.IsWindowOnCurrentVirtualDesktop(hwnd) } {
                    Ok(on_cur) if on_cur.as_bool() => Some(current.min(count - 1)),
                    _ => None,
                },
            }
        } else {
            None
        };

        let Some(idx) = desktop_idx else {
            continue;
        };
        if idx >= count || grouped[idx].len() >= MAX_APPS_PER_DESKTOP {
            continue;
        }

        let dedup_key = if let Some(ref aumid) = app_info.aumid {
            format!("aumid:{}", aumid.to_lowercase())
        } else if lower_path.contains("applicationframehost.exe") {
            format!("{}:{}", lower_path, app_info.name.to_lowercase())
        } else {
            lower_path
        };

        if !seen[idx].insert(dedup_key.clone()) {
            continue;
        }

        let icon = cached_workspace_app_icon(&dedup_key, &app_info);
        grouped[idx].push(WorkspaceAppIcon {
            name: app_info.name,
            path: app_info.path,
            icon,
        });
    }

    if com_ok {
        unsafe { CoUninitialize(); }
    }

    grouped
}

pub fn read_virtual_desktop_state() -> VirtualDesktopState {
    let (ids, count, current) = read_desktop_guids();
    let apps_by_desktop = collect_apps_by_desktop(&ids, count, current);
    VirtualDesktopState {
        count,
        current,
        apps_by_desktop,
    }
}

fn send_win_ctrl_combo(vk: VIRTUAL_KEY) {
    let make_key = |k: VIRTUAL_KEY, flags| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: k,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    let inputs = [
        make_key(VK_LWIN, Default::default()),
        make_key(VK_LCONTROL, Default::default()),
        make_key(vk, Default::default()),
        make_key(vk, KEYEVENTF_KEYUP),
        make_key(VK_LCONTROL, KEYEVENTF_KEYUP),
        make_key(VK_LWIN, KEYEVENTF_KEYUP),
    ];

    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

#[tauri::command]
pub async fn get_virtual_desktops() -> VirtualDesktopState {
    tauri::async_runtime::spawn_blocking(read_virtual_desktop_state)
        .await
        .unwrap_or_else(|_| {
            let (_, count, current) = read_desktop_guids();
            VirtualDesktopState {
                count,
                current,
                apps_by_desktop: vec![Vec::new(); count],
            }
        })
}

#[tauri::command]
pub async fn switch_virtual_desktop_index(app: AppHandle, index: usize) -> VirtualDesktopState {
    tauri::async_runtime::spawn_blocking(move || {
        let (_, count, current) = read_desktop_guids();
        if index < count && index != current {
            let steps = (index as isize - current as isize).unsigned_abs();
            let vk = if index > current { VK_RIGHT } else { VK_LEFT };
            for i in 0..steps {
                send_win_ctrl_combo(vk);
                if i + 1 < steps {
                    std::thread::sleep(std::time::Duration::from_millis(30));
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(90));
        }
        let next = read_virtual_desktop_state();
        let _ = app.emit_to("main", "virtual-desktops-changed", next.clone());
        next
    })
    .await
    .unwrap_or_else(|_| read_virtual_desktop_state())
}

#[tauri::command]
pub async fn create_virtual_desktop(app: AppHandle) -> VirtualDesktopState {
    tauri::async_runtime::spawn_blocking(move || {
        send_win_ctrl_combo(VK_D);
        std::thread::sleep(std::time::Duration::from_millis(140));
        let next = read_virtual_desktop_state();
        let _ = app.emit_to("main", "virtual-desktops-changed", next.clone());
        next
    })
    .await
    .unwrap_or_else(|_| read_virtual_desktop_state())
}

pub fn start_watcher(app: AppHandle) {
    std::thread::spawn(move || unsafe {
        let key_w: Vec<u16> = VD_SUBKEY.encode_utf16().chain(std::iter::once(0)).collect();
        let mut last_state = read_virtual_desktop_state();

        loop {
            let mut hkey = HKEY::default();
            if RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(key_w.as_ptr()),
                Some(0),
                KEY_NOTIFY | KEY_READ,
                &mut hkey,
            ) != ERROR_SUCCESS
            {
                std::thread::sleep(std::time::Duration::from_secs(2));
                continue;
            }

            let Ok(event) = CreateEventW(None, false, false, PCWSTR::null()) else {
                let _ = RegCloseKey(hkey);
                std::thread::sleep(std::time::Duration::from_secs(2));
                continue;
            };

            loop {
                let reg_res = RegNotifyChangeKeyValue(
                    hkey,
                    false,
                    REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET,
                    Some(event),
                    true,
                );
                if reg_res != ERROR_SUCCESS {
                    break;
                }

                let wait = WaitForSingleObject(event, 0xFFFF_FFFF);
                if wait != WAIT_OBJECT_0 {
                    break;
                }

                std::thread::sleep(std::time::Duration::from_millis(30));
                let next_state = read_virtual_desktop_state();
                if next_state != last_state {
                    last_state = next_state.clone();
                    let _ = app.emit_to("main", "virtual-desktops-changed", next_state);
                }
            }

            let _ = CloseHandle(event);
            let _ = RegCloseKey(hkey);
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    });
}
