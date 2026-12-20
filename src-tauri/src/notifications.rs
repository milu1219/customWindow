use serde::Serialize;
use std::collections::HashSet;
use std::ffi::{c_char, c_void, CString};
use std::sync::{LazyLock, Mutex};
use windows::core::{s, w, PCWSTR};

const NOTIF_SETTINGS_SUBKEY: PCWSTR =
    w!("Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings");
const REG_TOASTS_ENABLED: PCWSTR = w!("NOC_GLOBAL_SETTING_TOASTS_ENABLED");
const REG_TOASTS_LOCK: PCWSTR = w!("NOC_GLOBAL_SETTING_ALLOW_TOASTS_ABOVE_LOCK");

static DISMISSED_IDS: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
static CLEARED_BEFORE_MS: LazyLock<Mutex<i64>> = LazyLock::new(|| Mutex::new(0));

#[derive(Clone, Serialize)]
pub struct WindowsNotificationItem {
    pub id: String,
    pub app_name: String,
    pub title: String,
    pub body: String,
    pub timestamp_ms: i64,
}

#[derive(Clone, Serialize)]
pub struct NotificationCenterState {
    pub dnd_enabled: bool,
    pub notifications: Vec<WindowsNotificationItem>,
}

fn is_dnd_enabled_registry() -> bool {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_DWORD,
        REG_VALUE_TYPE,
    };

    unsafe {
        let mut hkey = Default::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, NOTIF_SETTINGS_SUBKEY, Some(0), KEY_QUERY_VALUE, &mut hkey)
            .is_err()
        {
            return false;
        }
        let mut val_type = REG_VALUE_TYPE::default();
        let mut data = 1u32;
        let mut data_len = std::mem::size_of::<u32>() as u32;
        let status = RegQueryValueExW(
            hkey,
            REG_TOASTS_ENABLED,
            None,
            Some(&mut val_type),
            Some(&mut data as *mut u32 as *mut u8),
            Some(&mut data_len),
        );
        let _ = RegCloseKey(hkey);
        if status.is_ok() && val_type == REG_DWORD && data_len >= 4 {
            return data == 0;
        }
        false
    }
}

fn set_dnd_registry(dnd_enabled: bool) -> Result<(), String> {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_DWORD, REG_OPTION_NON_VOLATILE,
    };

    unsafe {
        let mut hkey = Default::default();
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            NOTIF_SETTINGS_SUBKEY,
            Some(0),
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            None,
            &mut hkey,
            None,
        )
        .ok()
        .map_err(|e| e.to_string())?;

        let toast_val: u32 = if dnd_enabled { 0 } else { 1 };
        let bytes = toast_val.to_le_bytes();
        let res1 = RegSetValueExW(hkey, REG_TOASTS_ENABLED, Some(0), REG_DWORD, Some(&bytes));
        let _ = RegSetValueExW(hkey, REG_TOASTS_LOCK, Some(0), REG_DWORD, Some(&bytes));
        let _ = RegCloseKey(hkey);
        res1.ok().map_err(|e| e.to_string())
    }
}

fn parse_toast_xml_texts(xml_str: &str) -> (String, String) {
    let Ok(doc) = roxmltree::Document::parse(xml_str) else {
        return (String::new(), String::new());
    };
    let mut texts: Vec<String> = Vec::new();
    for node in doc.descendants() {
        if node.is_element() && node.tag_name().name().eq_ignore_ascii_case("text") {
            if let Some(txt) = node.text() {
                let cleaned = txt.split_whitespace().collect::<Vec<_>>().join(" ");
                if !cleaned.is_empty() {
                    texts.push(cleaned);
                }
            }
        }
    }
    if texts.is_empty() {
        return (String::new(), String::new());
    }
    let title = texts[0].clone();
    let body = if texts.len() > 1 {
        texts[1..].join(" — ")
    } else {
        String::new()
    };
    (title, body)
}

fn friendly_app_name(primary_id: &str) -> String {
    let raw = primary_id.trim();
    if raw.is_empty() {
        return "Hệ thống Windows".to_string();
    }

    // Handle paths / AUMIDs / Store packages cleanly
    if let Some((_, tail)) = raw.rsplit_once('\\') {
        let stem = tail.strip_suffix(".exe").unwrap_or(tail);
        if !stem.is_empty() {
            return stem.to_string();
        }
    }
    if let Some((pkg, _)) = raw.split_once('!') {
        let base = pkg.split('_').next().unwrap_or(pkg);
        if let Some(last) = base.split('.').next_back() {
            if !last.is_empty() {
                return last.to_string();
            }
        }
    }
    if raw.starts_with("com.squirrel.") {
        if let Some(last) = raw.split('.').next_back() {
            return last.to_string();
        }
    }
    if let Some(last) = raw.split('.').next_back() {
        if !last.is_empty() && !last.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
            return last.to_string();
        }
    }
    raw.to_string()
}

fn filetime_to_unix_ms(ft: i64) -> i64 {
    if ft <= 116_444_736_000_000_000 {
        return 0;
    }
    (ft - 116_444_736_000_000_000) / 10_000
}

fn is_filtered_out(id: &str, timestamp_ms: i64) -> bool {
    if let Ok(cleared) = CLEARED_BEFORE_MS.lock() {
        if *cleared > 0 && timestamp_ms > 0 && timestamp_ms <= *cleared {
            return true;
        }
    }
    if let Ok(dismissed) = DISMISSED_IDS.lock() {
        return dismissed.contains(id);
    }
    false
}

fn try_read_via_winrt() -> Option<Vec<WindowsNotificationItem>> {
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    use windows::UI::Notifications::{KnownNotificationBindings, NotificationKinds};

    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(
            None,
            windows::Win32::System::Com::COINIT_MULTITHREADED,
        );
    }

    let listener = UserNotificationListener::Current().ok()?;
    let access = listener.RequestAccessAsync().ok()?.get().ok()?;
    if access != UserNotificationListenerAccessStatus::Allowed {
        return None;
    }

    let list = listener
        .GetNotificationsAsync(NotificationKinds::Toast)
        .ok()?
        .get()
        .ok()?;
    let toast_template = KnownNotificationBindings::ToastGeneric().ok()?;

    let mut out = Vec::new();
    let count = list.Size().unwrap_or(0);
    for i in 0..count {
        let Ok(n) = list.GetAt(i) else { continue };
        let id_num = n.Id().unwrap_or(0);
        let id = format!("winrt:{id_num}");
        let creation_ft = n
            .CreationTime()
            .map(|dt| dt.UniversalTime)
            .unwrap_or(0);
        let timestamp_ms = filetime_to_unix_ms(creation_ft);
        if is_filtered_out(&id, timestamp_ms) {
            continue;
        }

        let app_name = n
            .AppInfo()
            .and_then(|ai| ai.DisplayInfo())
            .and_then(|di| di.DisplayName())
            .map(|s| s.to_string())
            .unwrap_or_else(|_| "Windows".to_string());

        let mut texts: Vec<String> = Vec::new();
        if let Ok(notif) = n.Notification() {
            if let Ok(visual) = notif.Visual() {
                if let Ok(binding) = visual.GetBinding(&toast_template) {
                    if let Ok(elems) = binding.GetTextElements() {
                        for idx in 0..elems.Size().unwrap_or(0) {
                            if let Ok(el) = elems.GetAt(idx) {
                                if let Ok(text) = el.Text() {
                                    let s = text.to_string().trim().to_string();
                                    if !s.is_empty() {
                                        texts.push(s);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if texts.is_empty() {
            continue;
        }
        let title = texts[0].clone();
        let body = if texts.len() > 1 {
            texts[1..].join(" — ")
        } else {
            String::new()
        };

        out.push(WindowsNotificationItem {
            id,
            app_name,
            title,
            body,
            timestamp_ms,
        });
    }

    out.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
    Some(out)
}

#[allow(non_camel_case_types)]
type FnOpenV2 = unsafe extern "C" fn(*const c_char, *mut *mut c_void, i32, *const c_char) -> i32;
#[allow(non_camel_case_types)]
type FnPrepareV2 =
    unsafe extern "C" fn(*mut c_void, *const c_char, i32, *mut *mut c_void, *mut *const c_char) -> i32;
#[allow(non_camel_case_types)]
type FnStep = unsafe extern "C" fn(*mut c_void) -> i32;
#[allow(non_camel_case_types)]
type FnColumnInt64 = unsafe extern "C" fn(*mut c_void, i32) -> i64;
#[allow(non_camel_case_types)]
type FnColumnText = unsafe extern "C" fn(*mut c_void, i32) -> *const u8;
#[allow(non_camel_case_types)]
type FnColumnBytes = unsafe extern "C" fn(*mut c_void, i32) -> i32;
#[allow(non_camel_case_types)]
type FnFinalize = unsafe extern "C" fn(*mut c_void) -> i32;
#[allow(non_camel_case_types)]
type FnClose = unsafe extern "C" fn(*mut c_void) -> i32;

fn query_wpndatabase_file(db_path: &std::path::Path) -> Option<Vec<WindowsNotificationItem>> {
    use windows::Win32::Foundation::FreeLibrary;
    use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    const SQLITE_OK: i32 = 0;
    const SQLITE_ROW: i32 = 100;
    const SQLITE_OPEN_READONLY: i32 = 0x0000_0001;

    let path_str = db_path.to_str()?;
    let c_path = CString::new(path_str).ok()?;
    let c_sql = CString::new(
        "SELECT n.Id, n.ArrivalTime, n.Payload, COALESCE(h.PrimaryId, '') \
         FROM Notification n \
         LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId \
         WHERE LOWER(COALESCE(n.Type, 'toast')) = 'toast' \
         ORDER BY n.ArrivalTime DESC \
         LIMIT 40",
    )
    .ok()?;

    unsafe {
        let hmod = LoadLibraryW(w!("winsqlite3.dll")).ok()?;
        let open_v2: FnOpenV2 = std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_open_v2"))?);
        let prepare_v2: FnPrepareV2 =
            std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_prepare_v2"))?);
        let step: FnStep = std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_step"))?);
        let col_i64: FnColumnInt64 =
            std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_column_int64"))?);
        let col_text: FnColumnText =
            std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_column_text"))?);
        let col_bytes: FnColumnBytes =
            std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_column_bytes"))?);
        let finalize: FnFinalize =
            std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_finalize"))?);
        let close: FnClose = std::mem::transmute(GetProcAddress(hmod, s!("sqlite3_close"))?);

        let mut db: *mut c_void = std::ptr::null_mut();
        if open_v2(c_path.as_ptr(), &mut db, SQLITE_OPEN_READONLY, std::ptr::null()) != SQLITE_OK
            || db.is_null()
        {
            if !db.is_null() {
                close(db);
            }
            let _ = FreeLibrary(hmod);
            return None;
        }

        let mut stmt: *mut c_void = std::ptr::null_mut();
        if prepare_v2(db, c_sql.as_ptr(), -1, &mut stmt, std::ptr::null_mut()) != SQLITE_OK
            || stmt.is_null()
        {
            close(db);
            let _ = FreeLibrary(hmod);
            return None;
        }

        let mut items = Vec::new();
        while step(stmt) == SQLITE_ROW {
            let row_id = col_i64(stmt, 0);
            let arrival_ft = col_i64(stmt, 1);
            let timestamp_ms = filetime_to_unix_ms(arrival_ft);
            let id = format!("db:{row_id}");
            if is_filtered_out(&id, timestamp_ms) {
                continue;
            }

            let payload_ptr = col_text(stmt, 2);
            let payload_len = col_bytes(stmt, 2);
            if payload_ptr.is_null() || payload_len <= 0 {
                continue;
            }
            let xml_slice = std::slice::from_raw_parts(payload_ptr, payload_len as usize);
            let xml_str = String::from_utf8_lossy(xml_slice);
            let (title, body) = parse_toast_xml_texts(&xml_str);
            if title.is_empty() && body.is_empty() {
                continue;
            }

            let handler_ptr = col_text(stmt, 3);
            let handler_len = col_bytes(stmt, 3);
            let primary_id = if !handler_ptr.is_null() && handler_len > 0 {
                String::from_utf8_lossy(std::slice::from_raw_parts(handler_ptr, handler_len as usize))
                    .to_string()
            } else {
                String::new()
            };

            items.push(WindowsNotificationItem {
                id,
                app_name: friendly_app_name(&primary_id),
                title: if title.is_empty() {
                    friendly_app_name(&primary_id)
                } else {
                    title
                },
                body,
                timestamp_ms,
            });
        }

        finalize(stmt);
        close(db);
        let _ = FreeLibrary(hmod);
        Some(items)
    }
}

fn read_via_wpndatabase() -> Vec<WindowsNotificationItem> {
    let Ok(local_app_data) = std::env::var("LOCALAPPDATA") else {
        return Vec::new();
    };
    let db_path = std::path::PathBuf::from(local_app_data)
        .join("Microsoft")
        .join("Windows")
        .join("Notifications")
        .join("wpndatabase.db");
    if !db_path.exists() {
        return Vec::new();
    }
    if let Some(items) = query_wpndatabase_file(&db_path) {
        return items;
    }

    // Fallback: copy db (+ WAL/SHM if present) into %TEMP% to read safely without lock conflict.
    let snap_dir = std::env::temp_dir().join("nectar_wpn_ro");
    let _ = std::fs::create_dir_all(&snap_dir);
    let snap_db = snap_dir.join("wpndatabase.db");
    let _ = std::fs::copy(&db_path, &snap_db);
    for suffix in ["-wal", "-shm"] {
        let src = std::path::PathBuf::from(format!("{}{}", db_path.display(), suffix));
        let dst = std::path::PathBuf::from(format!("{}{}", snap_db.display(), suffix));
        if src.exists() {
            let _ = std::fs::copy(&src, &dst);
        } else {
            let _ = std::fs::remove_file(&dst);
        }
    }
    query_wpndatabase_file(&snap_db).unwrap_or_default()
}

fn read_notifications_on_demand() -> NotificationCenterState {
    let dnd_enabled = is_dnd_enabled_registry();
    let notifications = try_read_via_winrt().unwrap_or_else(read_via_wpndatabase);
    NotificationCenterState {
        dnd_enabled,
        notifications,
    }
}

#[tauri::command]
pub async fn get_notifications_state() -> Result<NotificationCenterState, String> {
    tauri::async_runtime::spawn_blocking(read_notifications_on_demand)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_windows_dnd(enabled: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        set_dnd_registry(enabled)?;
        Ok(is_dnd_enabled_registry())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn dismiss_windows_notification(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut dismissed) = DISMISSED_IDS.lock() {
            dismissed.insert(id.clone());
        }
        if let Some(raw_num) = id.strip_prefix("winrt:").and_then(|s| s.parse::<u32>().ok()) {
            use windows::UI::Notifications::Management::{
                UserNotificationListener, UserNotificationListenerAccessStatus,
            };
            unsafe {
                let _ = windows::Win32::System::Com::CoInitializeEx(
                    None,
                    windows::Win32::System::Com::COINIT_MULTITHREADED,
                );
            }
            if let Ok(listener) = UserNotificationListener::Current() {
                if let Ok(op) = listener.RequestAccessAsync() {
                    if op.get().ok() == Some(UserNotificationListenerAccessStatus::Allowed) {
                        let _ = listener.RemoveNotification(raw_num);
                    }
                }
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_windows_notifications() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if let Ok(mut cleared) = CLEARED_BEFORE_MS.lock() {
            *cleared = now_ms;
        }
        use windows::UI::Notifications::Management::{
            UserNotificationListener, UserNotificationListenerAccessStatus,
        };
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(
                None,
                windows::Win32::System::Com::COINIT_MULTITHREADED,
            );
        }
        if let Ok(listener) = UserNotificationListener::Current() {
            if let Ok(op) = listener.RequestAccessAsync() {
                if op.get().ok() == Some(UserNotificationListenerAccessStatus::Allowed) {
                    let _ = listener.ClearNotifications();
                }
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}
