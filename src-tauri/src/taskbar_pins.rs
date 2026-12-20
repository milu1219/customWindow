use std::collections::HashSet;
use std::path::Path;
use windows::core::{Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HWND, PROPERTYKEY, RPC_E_CHANGED_MODE};
use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile, CLSCTX_ALL,
    COINIT_APARTMENTTHREADED, STGM,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_BINARY,
    REG_VALUE_TYPE,
};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    ExtractIconExW, IShellLinkW, SHGetNameFromIDList, ShellLink, SIGDN_DESKTOPABSOLUTEPARSING,
    SIGDN_NORMALDISPLAY,
};
use windows::Win32::UI::WindowsAndMessaging::DestroyIcon;

use crate::types::AppInfo;
use crate::utils::icon_to_base64;

// System.AppUserModel.ID = {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}, PID 5
const PKEY_APPUSERMODEL_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
    pid: 5,
};

struct ComGuard(bool);

impl ComGuard {
    unsafe fn new() -> Self {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if hr.is_ok() {
            Self(true)
        } else if hr == RPC_E_CHANGED_MODE {
            Self(false)
        } else {
            Self(false)
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

unsafe fn pwstr_to_string(pwstr: PWSTR) -> String {
    if pwstr.0.is_null() {
        return String::new();
    }
    let s = pwstr.to_string().unwrap_or_default();
    CoTaskMemFree(Some(pwstr.0 as *const _));
    s
}

fn expand_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var = &after_start[..end];
            if !var.is_empty() {
                if let Ok(val) = std::env::var(var) {
                    out.push_str(&val);
                    rest = &after_start[end + 1..];
                    continue;
                }
            }
            out.push('%');
            rest = after_start;
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn read_registry_binary(subkey: &str, value_name: &str) -> Option<Vec<u8>> {
    unsafe {
        let mut hkey = HKEY::default();
        let subkey_w: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return None;
        }

        let val_w: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut reg_type = REG_VALUE_TYPE::default();
        let mut size = 0u32;
        let query_len = RegQueryValueExW(
            hkey,
            PCWSTR(val_w.as_ptr()),
            None,
            Some(&mut reg_type),
            None,
            Some(&mut size),
        );
        if query_len.is_err() || reg_type != REG_BINARY || size == 0 {
            let _ = RegCloseKey(hkey);
            return None;
        }

        let mut buf = vec![0u8; size as usize];
        let query_data = RegQueryValueExW(
            hkey,
            PCWSTR(val_w.as_ptr()),
            None,
            Some(&mut reg_type),
            Some(buf.as_mut_ptr()),
            Some(&mut size),
        );
        let _ = RegCloseKey(hkey);

        if query_data.is_err() {
            return None;
        }
        buf.truncate(size as usize);
        Some(buf)
    }
}

fn parse_favorites_pidls(data: &[u8]) -> Vec<Vec<u8>> {
    let mut pos = 0;
    let mut pidls = Vec::new();
    while pos < data.len() {
        let tag = data[pos];
        pos += 1;
        if tag == 0xFF {
            break;
        }
        if tag != 0x00 || pos + 4 > data.len() {
            break;
        }
        let cb =
            u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        pos += 4;
        if cb == 0 || pos + cb > data.len() {
            break;
        }
        pidls.push(data[pos..pos + cb].to_vec());
        pos += cb;
    }
    pidls
}

fn extract_utf16_aumid_from_bytes(pidl: &[u8]) -> Option<String> {
    if pidl.len() < 12 {
        return None;
    }
    for offset in [0usize, 1usize] {
        let u16s: Vec<u16> = pidl[offset..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let mut start = 0;
        while start < u16s.len() {
            while start < u16s.len() && u16s[start] == 0 {
                start += 1;
            }
            let mut end = start;
            while end < u16s.len() && u16s[end] != 0 {
                end += 1;
            }
            if end > start + 5 {
                let s = String::from_utf16_lossy(&u16s[start..end]);
                if s.contains('!')
                    && s.contains('_')
                    && !s.contains('\\')
                    && !s.contains('/')
                    && !s.contains(':')
                    && s.chars()
                        .all(|ch| ch.is_ascii_graphic() || ch == '.' || ch == '-')
                {
                    return Some(s);
                }
            }
            start = end + 1;
        }
    }
    None
}

unsafe fn shell_link_aumid(shell_link: &IShellLinkW) -> Option<String> {
    let prop_store: IPropertyStore = shell_link.cast().ok()?;
    let prop = prop_store.GetValue(&PKEY_APPUSERMODEL_ID).ok()?;
    let pwstr = PropVariantToStringAlloc(&prop).ok()?;
    let s = pwstr_to_string(pwstr);
    let trimmed = s.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

struct ResolvedLnk {
    target: String,
    args: String,
    aumid: Option<String>,
    idlist_parsing: Option<String>,
    icon_location: Option<(String, i32)>,
}

unsafe fn inspect_lnk(lnk_path: &str) -> Option<ResolvedLnk> {
    let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_ALL).ok()?;
    let persist_file: IPersistFile = shell_link.cast().ok()?;
    let wide_path: Vec<u16> = lnk_path.encode_utf16().chain(std::iter::once(0)).collect();
    persist_file
        .Load(PCWSTR(wide_path.as_ptr()), STGM(0))
        .ok()?;
    // 1=SLR_NO_UI | 16=SLR_NOUPDATE | 32=SLR_NOSEARCH
    let _ = shell_link.Resolve(HWND(std::ptr::null_mut()), 1 | 16 | 32);

    let mut target_buf = [0u16; 520];
    let mut find_data = WIN32_FIND_DATAW::default();
    let _ = shell_link.GetPath(&mut target_buf, &mut find_data, 0);
    let target = String::from_utf16_lossy(&target_buf)
        .trim_matches('\0')
        .trim()
        .to_string();

    let mut arg_buf = [0u16; 1024];
    let _ = shell_link.GetArguments(&mut arg_buf);
    let args = String::from_utf16_lossy(&arg_buf)
        .trim_matches('\0')
        .trim()
        .to_string();

    let aumid = shell_link_aumid(&shell_link);

    let idlist_parsing = shell_link.GetIDList().ok().and_then(|pidl| {
        if pidl.is_null() {
            return None;
        }
        let res = SHGetNameFromIDList(pidl, SIGDN_DESKTOPABSOLUTEPARSING)
            .ok()
            .map(|p| pwstr_to_string(p));
        CoTaskMemFree(Some(pidl as *const _));
        res.filter(|s| !s.trim().is_empty())
    });

    let mut icon_buf = [0u16; 520];
    let mut icon_idx: i32 = 0;
    let icon_location = if shell_link
        .GetIconLocation(&mut icon_buf, &mut icon_idx)
        .is_ok()
    {
        let raw_icon = String::from_utf16_lossy(&icon_buf)
            .trim_matches('\0')
            .trim()
            .to_string();
        if raw_icon.is_empty() {
            None
        } else {
            Some((expand_env_vars(&raw_icon), icon_idx))
        }
    } else {
        None
    };

    Some(ResolvedLnk {
        target,
        args,
        aumid,
        idlist_parsing,
        icon_location,
    })
}

fn is_aumid_string(s: &str) -> bool {
    let trimmed = s.trim();
    trimmed.starts_with("shell:AppsFolder\\")
        || (!trimmed.contains('\\')
            && !trimmed.contains('/')
            && trimmed.contains('!')
            && !trimmed.starts_with("http"))
}

fn normalize_aumid_path(s: &str) -> (String, String) {
    let raw = s
        .trim()
        .strip_prefix("shell:AppsFolder\\")
        .unwrap_or(s.trim())
        .to_string();
    (format!("shell:AppsFolder\\{}", raw), raw)
}

fn app_from_lnk(lnk_path: &str, display_name_override: Option<&str>) -> Option<AppInfo> {
    let resolved = unsafe { inspect_lnk(lnk_path) }?;

    let fallback_name = Path::new(lnk_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "App".to_string());
    let name = display_name_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_name);

    let target_lower = resolved.target.to_lowercase();
    let is_windows_apps_target = target_lower.contains("\\windowsapps\\");

    // Store / UWP shortcuts (empty GetPath, or directly targeting protected WindowsApps folder)
    if (resolved.target.is_empty() || is_windows_apps_target)
        && (resolved.aumid.is_some()
            || resolved
                .idlist_parsing
                .as_deref()
                .is_some_and(is_aumid_string))
    {
        let raw_aumid = resolved
            .aumid
            .or_else(|| {
                resolved
                    .idlist_parsing
                    .as_deref()
                    .filter(|s| is_aumid_string(s))
                    .map(|s| normalize_aumid_path(s).1)
            })
            .unwrap();
        let (path, aumid) = normalize_aumid_path(&raw_aumid);
        return Some(AppInfo {
            name,
            path,
            icon: None,
            is_running: false,
            hwnd: None,
            executable: Path::new(&resolved.target)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .filter(|s| !s.is_empty()),
            all_hwnds: None,
            args: None,
            aumid: Some(aumid),
            is_focused: false,
        });
    }

    if resolved.target.is_empty() {
        return None;
    }

    let executable = Path::new(&resolved.target)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty());

    let args = if resolved.args.is_empty() {
        None
    } else {
        Some(resolved.args)
    };

    Some(AppInfo {
        name,
        path: resolved.target,
        icon: None,
        is_running: false,
        hwnd: None,
        executable,
        all_hwnds: None,
        args,
        aumid: resolved.aumid,
        is_focused: false,
    })
}

fn read_pins_from_registry() -> Vec<AppInfo> {
    let Some(fav_bytes) = read_registry_binary(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Taskband",
        "Favorites",
    ) else {
        return Vec::new();
    };

    let pidls = parse_favorites_pidls(&fav_bytes);
    if pidls.is_empty() {
        return Vec::new();
    }

    let mut apps = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    for pidl in pidls {
        let (parsing_name, display_name) = unsafe {
            let pidl_ptr = pidl.as_ptr() as *const ITEMIDLIST;
            let parsing = SHGetNameFromIDList(pidl_ptr, SIGDN_DESKTOPABSOLUTEPARSING)
                .ok()
                .map(|p| pwstr_to_string(p))
                .filter(|s| !s.trim().is_empty());
            let display = SHGetNameFromIDList(pidl_ptr, SIGDN_NORMALDISPLAY)
                .ok()
                .map(|p| pwstr_to_string(p))
                .filter(|s| !s.trim().is_empty());
            (parsing, display)
        };

        let parsing = parsing_name.or_else(|| extract_utf16_aumid_from_bytes(&pidl));
        let Some(parsing) = parsing else {
            continue;
        };

        let app_opt = if parsing.to_lowercase().ends_with(".lnk") && Path::new(&parsing).exists() {
            app_from_lnk(&parsing, display_name.as_deref())
        } else if is_aumid_string(&parsing) {
            let (path, aumid) = normalize_aumid_path(&parsing);
            let name = display_name.unwrap_or_else(|| aumid.clone());
            Some(AppInfo {
                name,
                path,
                icon: None,
                is_running: false,
                hwnd: None,
                executable: None,
                all_hwnds: None,
                args: None,
                aumid: Some(aumid),
                is_focused: false,
            })
        } else if Path::new(&parsing).exists() {
            let executable = Path::new(&parsing)
                .file_name()
                .map(|s| s.to_string_lossy().to_string());
            let name = display_name.unwrap_or_else(|| {
                Path::new(&parsing)
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| parsing.clone())
            });
            Some(AppInfo {
                name,
                path: parsing,
                icon: None,
                is_running: false,
                hwnd: None,
                executable,
                all_hwnds: None,
                args: None,
                aumid: None,
                is_focused: false,
            })
        } else {
            None
        };

        if let Some(app) = app_opt {
            let key = (
                app.path.to_lowercase(),
                app.args.as_deref().unwrap_or("").to_lowercase(),
            );
            if seen.insert(key) {
                apps.push(app);
            }
        }
    }

    apps
}

fn user_pinned_taskbar_dir() -> Option<std::path::PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    let dir = Path::new(&appdata).join("Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar");
    if dir.exists() {
        Some(dir)
    } else {
        None
    }
}

fn read_pins_from_lnk_folder() -> Vec<AppInfo> {
    let Some(dir) = user_pinned_taskbar_dir() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut lnk_paths: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
        })
        .collect();
    lnk_paths.sort();

    let mut apps = Vec::new();
    for path in lnk_paths {
        if let Some(app) = app_from_lnk(&path.to_string_lossy(), None) {
            apps.push(app);
        }
    }
    apps
}

/// Read the user's pinned Windows 11 Taskbar items in exact left-to-right order,
/// including both traditional `.lnk` shortcuts and Microsoft Store / UWP apps.
pub fn read_pins() -> Option<Vec<AppInfo>> {
    let _com = unsafe { ComGuard::new() };
    let from_reg = read_pins_from_registry();
    if !from_reg.is_empty() {
        return Some(from_reg);
    }
    let from_folder = read_pins_from_lnk_folder();
    if from_folder.is_empty() {
        None
    } else {
        Some(from_folder)
    }
}

unsafe fn extract_icon_at_index(icon_path: &str, idx: i32) -> Option<String> {
    if icon_path.trim().is_empty() || !Path::new(icon_path).exists() {
        return None;
    }
    let wide: Vec<u16> = icon_path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut large = windows::Win32::UI::WindowsAndMessaging::HICON::default();
    let count = ExtractIconExW(PCWSTR(wide.as_ptr()), idx, Some(&mut large), None, 1);
    if count > 0 && !large.is_invalid() {
        let b64 = icon_to_base64(large);
        let _ = DestroyIcon(large);
        return b64;
    }
    None
}

/// Look up a custom icon defined on a pinned `.lnk` shortcut (e.g. Sticky Notes `joticon.exe,5`).
/// Matches `(target, args)` first, then falls back to `target` alone when no args are given.
pub fn icon_for_target_with_args(target: &str, args: Option<&str>) -> Option<String> {
    let _com = unsafe { ComGuard::new() };
    let dir = user_pinned_taskbar_dir()?;
    let entries = std::fs::read_dir(dir).ok()?;

    let target_norm = target.trim().to_lowercase();
    let args_norm = args.unwrap_or("").trim().to_lowercase();

    let mut fallback_custom: Option<(String, i32)> = None;

    for entry in entries.flatten() {
        let p = entry.path();
        if !p
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
        {
            continue;
        }
        let Some(resolved) = (unsafe { inspect_lnk(&p.to_string_lossy()) }) else {
            continue;
        };
        if resolved.target.trim().to_lowercase() != target_norm {
            continue;
        }
        let Some((icon_path, icon_idx)) = resolved.icon_location else {
            continue;
        };
        if resolved.args.trim().to_lowercase() == args_norm {
            if let Some(b64) = unsafe { extract_icon_at_index(&icon_path, icon_idx) } {
                return Some(b64);
            }
        } else if args_norm.is_empty() && fallback_custom.is_none() {
            fallback_custom = Some((icon_path, icon_idx));
        }
    }

    if let Some((icon_path, icon_idx)) = fallback_custom {
        return unsafe { extract_icon_at_index(&icon_path, icon_idx) };
    }
    None
}

/// Watch `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Taskband` and
/// `%AppData%\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar` for changes,
/// debouncing bursts and keeping the Nectar Dock synchronized automatically.
pub fn start_taskbar_pins_watcher(app: tauri::AppHandle) {
    let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);

    // Debounced worker: coalesces bursts of Registry + .lnk writes into a single sync.
    let worker_app = app.clone();
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            std::thread::sleep(std::time::Duration::from_millis(220));
            while rx.try_recv().is_ok() {}
            let _ = crate::commands::sync_pins_with_windows_taskbar(&worker_app);
        }
    });

    // Registry watcher using Win32 RegNotifyChangeKeyValue (zero polling overhead).
    let reg_tx = tx.clone();
    std::thread::spawn(move || unsafe {
        use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, WAIT_OBJECT_0};
        use windows::Win32::System::Registry::{
            RegCloseKey, RegNotifyChangeKeyValue, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_NOTIFY,
            KEY_READ, REG_NOTIFY_CHANGE_LAST_SET, REG_NOTIFY_CHANGE_NAME,
        };
        use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

        let subkey = windows::core::w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Taskband");
        loop {
            let mut hkey = HKEY::default();
            if RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey,
                Some(0),
                KEY_NOTIFY | KEY_READ,
                &mut hkey,
            ) != ERROR_SUCCESS
            {
                std::thread::sleep(std::time::Duration::from_secs(3));
                continue;
            }

            let Ok(event) = CreateEventW(None, false, false, PCWSTR::null()) else {
                let _ = RegCloseKey(hkey);
                std::thread::sleep(std::time::Duration::from_secs(3));
                continue;
            };

            loop {
                if RegNotifyChangeKeyValue(
                    hkey,
                    false,
                    REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET,
                    Some(event),
                    true,
                ) != ERROR_SUCCESS
                {
                    break;
                }
                if WaitForSingleObject(event, 0xFFFF_FFFF) != WAIT_OBJECT_0 {
                    break;
                }
                let _ = reg_tx.try_send(());
            }

            let _ = CloseHandle(event);
            let _ = RegCloseKey(hkey);
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    });

    // Folder watcher on %AppData%\...\User Pinned\TaskBar for shortcut additions/removals.
    std::thread::spawn(move || unsafe {
        use windows::Win32::Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
        use windows::Win32::Storage::FileSystem::{
            FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
            FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        };
        use windows::Win32::System::Threading::WaitForSingleObject;

        loop {
            let Some(dir) = user_pinned_taskbar_dir() else {
                std::thread::sleep(std::time::Duration::from_secs(5));
                continue;
            };
            let wide: Vec<u16> = dir.to_string_lossy().encode_utf16().chain(std::iter::once(0)).collect();
            let Ok(handle) = FindFirstChangeNotificationW(
                PCWSTR(wide.as_ptr()),
                false,
                FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE,
            ) else {
                std::thread::sleep(std::time::Duration::from_secs(5));
                continue;
            };
            if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
                std::thread::sleep(std::time::Duration::from_secs(5));
                continue;
            }

            loop {
                if WaitForSingleObject(handle, 0xFFFF_FFFF) != WAIT_OBJECT_0 {
                    break;
                }
                let _ = tx.try_send(());
                if FindNextChangeNotification(handle).is_err() {
                    break;
                }
            }

            let _ = FindCloseChangeNotification(handle);
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    });
}
