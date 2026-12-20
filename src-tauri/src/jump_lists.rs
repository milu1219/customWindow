use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;
use windows::core::{Interface, GUID, PCWSTR};
use windows::Win32::Foundation::{HWND, PROPERTYKEY};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, WIN32_FIND_DATAW,
};
use windows::Win32::System::Com::StructuredStorage::{
    IStorage, PropVariantClear, PropVariantToBoolean, PropVariantToStringAlloc, StgOpenStorage,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
    IPersistStream, IStream, CLSCTX_ALL, CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, STGM,
    STGM_READ, STGM_SHARE_DENY_NONE, STGM_SHARE_DENY_WRITE, STGM_SHARE_EXCLUSIVE, STGM_TRANSACTED,
    STREAM_SEEK_CUR,
};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    ApplicationActivationManager, ExtractIconExW, IApplicationActivationManager, IShellLinkW,
    SHCreateMemStream, SHGetFileInfoW, SHGetKnownFolderPath, SHGetNameFromIDList,
    SHLoadIndirectString, ShellLink, AO_NONE, FOLDERID_LocalAppData, FOLDERID_ProgramData,
    FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX64, FOLDERID_ProgramFilesX86,
    FOLDERID_RoamingAppData, FOLDERID_System, FOLDERID_SystemX86, FOLDERID_UserProgramFiles,
    FOLDERID_Windows, KNOWN_FOLDER_FLAG, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
    SHGFI_USEFILEATTRIBUTES, SIGDN_DESKTOPABSOLUTEPARSING, SIGDN_NORMALDISPLAY,
};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, HICON, SW_SHOWNORMAL};

use crate::commands::{exe_path_from_hwnd, is_aumid_path, pwa_launch_target};
use crate::utils::{expand_env_vars, get_window_app_user_model_id, icon_to_base64};

const CLSID_SHELL_LINK_BYTES: [u8; 16] = [
    0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
];
const CUSTOM_DEST_FOOTER: [u8; 4] = [0xAB, 0xFB, 0xBF, 0xBA];

const PKEY_TITLE: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID {
        data1: 0xF29F85E0,
        data2: 0x4FF9,
        data3: 0x1068,
        data4: [0xAB, 0x91, 0x08, 0x00, 0x2B, 0x27, 0xB3, 0xD9],
    },
    pid: 2,
};

const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID {
        data1: 0x9F4C2855,
        data2: 0x9F79,
        data3: 0x4B39,
        data4: [0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3],
    },
    pid: 5,
};

const PKEY_IS_DEST_LIST_SEPARATOR: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID {
        data1: 0x9F4C2855,
        data2: 0x9F79,
        data3: 0x4B39,
        data4: [0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3],
    },
    pid: 6,
};

const PKEY_ACTIVATION_CONTEXT: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID {
        data1: 0x9F4C2855,
        data2: 0x9F79,
        data3: 0x4B39,
        data4: [0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3],
    },
    pid: 20,
};

const MAX_RECENT_ITEMS: usize = 10;

#[derive(Serialize, Clone, Debug)]
pub struct JumpListItem {
    pub title: String,
    pub subtitle: Option<String>,
    pub target_path: String,
    pub arguments: Option<String>,
    pub working_dir: Option<String>,
    pub aumid: Option<String>,
    pub item_type: String,
    pub icon: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct JumpListGroup {
    pub title: String,
    pub kind: String,
    pub items: Vec<JumpListItem>,
}

#[derive(Serialize, Clone, Debug)]
pub struct JumpListResponse {
    pub groups: Vec<JumpListGroup>,
    pub is_end_task_allowed: bool,
}

#[derive(Clone, Debug)]
struct ParsedShellLink {
    title: Option<String>,
    target_path: String,
    idlist_parsing: Option<String>,
    idlist_display: Option<String>,
    arguments: String,
    working_dir: String,
    aumid: Option<String>,
    icon_location: Option<(String, i32)>,
    is_separator: bool,
}

#[derive(Clone, Debug)]
struct AutoDestEntry {
    entry_id: u64,
    last_time: i64,
    pin_status: i32,
    path: String,
}

enum CustomCategory {
    Custom {
        title: String,
        items: Vec<ParsedShellLink>,
    },
    Known {
        known_id: u32,
    },
    Tasks {
        items: Vec<ParsedShellLink>,
    },
}

struct ComGuard(bool);
impl ComGuard {
    unsafe fn enter() -> Self {
        Self(CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok())
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

/// Computes the 16-hex-character Windows Jump List AppID hash (CRC-64 over uppercase UTF-16LE).
pub fn app_id_hash(app_id: &str) -> String {
    const POLY: u64 = 0x92C6_4265_D321_39A4;
    let mut crc: u64 = 0xFFFF_FFFF_FFFF_FFFF;
    let upper = app_id.to_uppercase();
    for unit in upper.encode_utf16() {
        for byte in unit.to_le_bytes() {
            crc ^= byte as u64;
            for _ in 0..8 {
                if crc & 1 != 0 {
                    crc = (crc >> 1) ^ POLY;
                } else {
                    crc >>= 1;
                }
            }
        }
    }
    format!("{crc:016x}")
}

fn known_folder_replacements() -> Vec<(String, &'static str)> {
    let folders: &[(GUID, &str)] = &[
        (FOLDERID_SystemX86, "{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}"),
        (FOLDERID_System, "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}"),
        (FOLDERID_ProgramFilesX86, "{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}"),
        (FOLDERID_ProgramFilesX64, "{6D809377-6AF0-444B-8957-A3773F02200E}"),
        (FOLDERID_ProgramFiles, "{905E63B6-C1BF-494E-B29C-65B732D3D21A}"),
        (FOLDERID_Windows, "{F38BF404-1D43-42F2-9305-67DE0B28FC23}"),
        (FOLDERID_UserProgramFiles, "{5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}"),
        (FOLDERID_LocalAppData, "{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}"),
        (FOLDERID_RoamingAppData, "{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}"),
        (FOLDERID_ProgramData, "{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}"),
    ];

    let mut out = Vec::new();
    for (rfid, guid_str) in folders {
        unsafe {
            if let Ok(pwstr) = SHGetKnownFolderPath(rfid, KNOWN_FOLDER_FLAG(0), None) {
                let s = String::from_utf16_lossy(pwstr.as_wide())
                    .trim_end_matches('\\')
                    .to_string();
                CoTaskMemFree(Some(pwstr.0 as *const _));
                if !s.is_empty() {
                    out.push((s, *guid_str));
                }
            }
        }
    }
    // Sort longest paths first so nested folders (System32 inside Windows, UserProgramFiles inside LocalAppData) match first.
    out.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    out
}

fn known_folder_path_by_guid(guid_str: &str) -> Option<String> {
    let trimmed = guid_str.trim();
    let inner = trimmed.strip_prefix('{').and_then(|s| s.strip_suffix('}'))?;
    let parts: Vec<&str> = inner.split('-').collect();
    if parts.len() != 5 {
        return None;
    }
    let data1 = u32::from_str_radix(parts[0], 16).ok()?;
    let data2 = u16::from_str_radix(parts[1], 16).ok()?;
    let data3 = u16::from_str_radix(parts[2], 16).ok()?;
    let p3 = u16::from_str_radix(parts[3], 16).ok()?.to_be_bytes();
    let p4 = u64::from_str_radix(parts[4], 16).ok()?.to_be_bytes();
    let guid = GUID {
        data1,
        data2,
        data3,
        data4: [p3[0], p3[1], p4[2], p4[3], p4[4], p4[5], p4[6], p4[7]],
    };
    unsafe {
        let pwstr = SHGetKnownFolderPath(&guid, KNOWN_FOLDER_FLAG(0), None).ok()?;
        let path = String::from_utf16_lossy(pwstr.as_wide()).trim().to_string();
        CoTaskMemFree(Some(pwstr.0 as *const _));
        (!path.is_empty()).then_some(path)
    }
}

fn resolve_known_folder_uri(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("knownfolder:") {
        if let Some(resolved) = known_folder_path_by_guid(rest) {
            return resolved;
        }
    }
    trimmed.to_string()
}

fn resolve_indirect_string(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.starts_with('@') {
        return trimmed.to_string();
    }
    let src: Vec<u16> = trimmed.encode_utf16().chain(std::iter::once(0)).collect();
    let mut out = [0u16; 512];
    unsafe {
        if SHLoadIndirectString(PCWSTR(src.as_ptr()), &mut out, None).is_ok() {
            let s = String::from_utf16_lossy(&out)
                .trim_matches('\0')
                .trim()
                .to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    trimmed.to_string()
}

unsafe fn read_prop_string(store: &IPropertyStore, key: &PROPERTYKEY) -> Option<String> {
    let mut prop = store.GetValue(key).ok()?;
    let res = PropVariantToStringAlloc(&prop)
        .ok()
        .map(|pwstr| {
            let s = String::from_utf16_lossy(pwstr.as_wide())
                .trim_matches('\0')
                .trim()
                .to_string();
            CoTaskMemFree(Some(pwstr.0 as *const _));
            s
        })
        .filter(|s| !s.is_empty());
    let _ = PropVariantClear(&mut prop);
    res
}

unsafe fn read_prop_bool(store: &IPropertyStore, key: &PROPERTYKEY) -> bool {
    let Ok(mut prop) = store.GetValue(key) else {
        return false;
    };
    let val = PropVariantToBoolean(&prop).map(|b| b.as_bool()).unwrap_or(false);
    let _ = PropVariantClear(&mut prop);
    val
}

unsafe fn read_shell_link_fields(shell_link: &IShellLinkW) -> ParsedShellLink {
    let mut path_buf = [0u16; 1024];
    let mut fd = WIN32_FIND_DATAW::default();
    let _ = shell_link.GetPath(&mut path_buf, &mut fd, 0);
    let raw_target = String::from_utf16_lossy(&path_buf)
        .trim_matches('\0')
        .trim()
        .to_string();
    let target_path = if raw_target.is_empty() {
        String::new()
    } else {
        expand_env_vars(&raw_target)
    };

    let mut arg_buf = [0u16; 2048];
    let _ = shell_link.GetArguments(&mut arg_buf);
    let mut arguments = String::from_utf16_lossy(&arg_buf)
        .trim_matches('\0')
        .trim()
        .to_string();

    let mut dir_buf = [0u16; 1024];
    let _ = shell_link.GetWorkingDirectory(&mut dir_buf);
    let raw_dir = String::from_utf16_lossy(&dir_buf)
        .trim_matches('\0')
        .trim()
        .to_string();
    let working_dir = if raw_dir.is_empty() {
        String::new()
    } else {
        expand_env_vars(&raw_dir)
    };

    let mut desc_buf = [0u16; 512];
    let _ = shell_link.GetDescription(&mut desc_buf);
    let desc = String::from_utf16_lossy(&desc_buf)
        .trim_matches('\0')
        .trim()
        .to_string();

    let (idlist_parsing, idlist_display) = match shell_link.GetIDList() {
        Ok(pidl) if !pidl.is_null() => {
            let parsing = SHGetNameFromIDList(pidl, SIGDN_DESKTOPABSOLUTEPARSING)
                .ok()
                .map(|p| {
                    let s = String::from_utf16_lossy(p.as_wide()).trim().to_string();
                    CoTaskMemFree(Some(p.0 as *const _));
                    s
                })
                .filter(|s| !s.is_empty());
            let display = SHGetNameFromIDList(pidl, SIGDN_NORMALDISPLAY)
                .ok()
                .map(|p| {
                    let s = String::from_utf16_lossy(p.as_wide()).trim().to_string();
                    CoTaskMemFree(Some(p.0 as *const _));
                    s
                })
                .filter(|s| !s.is_empty());
            CoTaskMemFree(Some(pidl as *const _));
            (parsing, display)
        }
        _ => (None, None),
    };

    let mut icon_buf = [0u16; 1024];
    let mut icon_idx = 0i32;
    let icon_location = if shell_link.GetIconLocation(&mut icon_buf, &mut icon_idx).is_ok() {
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

    let mut title = None;
    let mut aumid = None;
    let mut is_separator = false;

    if let Ok(store) = shell_link.cast::<IPropertyStore>() {
        is_separator = read_prop_bool(&store, &PKEY_IS_DEST_LIST_SEPARATOR);
        aumid = read_prop_string(&store, &PKEY_APP_USER_MODEL_ID);
        if let Some(raw_title) = read_prop_string(&store, &PKEY_TITLE) {
            let resolved = resolve_indirect_string(&raw_title);
            if !resolved.is_empty() {
                title = Some(resolved);
            }
        }
        if arguments.is_empty() {
            if let Some(act_ctx) = read_prop_string(&store, &PKEY_ACTIVATION_CONTEXT) {
                arguments = act_ctx;
            }
        }
    }

    if title.is_none() && !desc.is_empty() {
        let resolved = resolve_indirect_string(&desc);
        if !resolved.is_empty() {
            title = Some(resolved);
        }
    }

    ParsedShellLink {
        title,
        target_path,
        idlist_parsing,
        idlist_display,
        arguments,
        working_dir,
        aumid,
        icon_location,
        is_separator,
    }
}

unsafe fn parse_shell_link_stream(stream: &IStream) -> Option<ParsedShellLink> {
    let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_ALL).ok()?;
    let persist: IPersistStream = shell_link.cast().ok()?;
    persist.Load(stream).ok()?;
    Some(read_shell_link_fields(&shell_link))
}

unsafe fn parse_shell_link_slice(bytes: &[u8]) -> Option<(ParsedShellLink, usize)> {
    let stream: IStream = SHCreateMemStream(Some(bytes))?;
    let parsed = parse_shell_link_stream(&stream)?;
    let mut consumed = 0u64;
    let _ = stream.Seek(0, STREAM_SEEK_CUR, Some(&mut consumed));
    let consumed = consumed as usize;
    if consumed == 0 || consumed > bytes.len() {
        return None;
    }
    Some((parsed, consumed))
}

unsafe fn inspect_lnk_file_with_aumid(lnk_path: &str) -> Option<ParsedShellLink> {
    let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_ALL).ok()?;
    let persist: IPersistFile = shell_link.cast().ok()?;
    let wide: Vec<u16> = lnk_path.encode_utf16().chain(std::iter::once(0)).collect();
    persist.Load(PCWSTR(wide.as_ptr()), STGM(0)).ok()?;
    Some(read_shell_link_fields(&shell_link))
}

fn read_u16_le(bytes: &[u8], pos: &mut usize) -> Option<u16> {
    let slice = bytes.get(*pos..*pos + 2)?;
    *pos += 2;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], pos: &mut usize) -> Option<u32> {
    let slice = bytes.get(*pos..*pos + 4)?;
    *pos += 4;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn parse_custom_destinations_file(path: &Path) -> Option<Vec<CustomCategory>> {
    let bytes = std::fs::read(path).ok()?;
    parse_custom_destinations_bytes(&bytes)
}

fn parse_custom_destinations_bytes(bytes: &[u8]) -> Option<Vec<CustomCategory>> {
    if bytes.len() < 12 {
        return None;
    }
    let mut pos = 0usize;
    let version = read_u32_le(bytes, &mut pos)?;
    let category_count = read_u32_le(bytes, &mut pos)?;
    let _reserved = read_u32_le(bytes, &mut pos)?;

    if version > 4 || category_count > 32 {
        return None;
    }

    let mut categories = Vec::new();
    for _ in 0..category_count {
        if pos + 4 > bytes.len() {
            break;
        }
        let cat_type = read_u32_le(bytes, &mut pos)?;
        match cat_type {
            0 => {
                let char_len = read_u16_le(bytes, &mut pos)? as usize;
                let byte_len = char_len.checked_mul(2)?;
                let title_bytes = bytes.get(pos..pos + byte_len)?;
                pos += byte_len;
                let units: Vec<u16> = title_bytes
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect();
                let raw_title = String::from_utf16_lossy(&units)
                    .trim_matches('\0')
                    .trim()
                    .to_string();
                let title = resolve_indirect_string(&raw_title);
                let item_count = read_u32_le(bytes, &mut pos)? as usize;
                let items = read_custom_dest_items(bytes, &mut pos, item_count)?;
                if bytes.get(pos..pos + 4) == Some(&CUSTOM_DEST_FOOTER) {
                    pos += 4;
                }
                categories.push(CustomCategory::Custom { title, items });
            }
            1 => {
                let known_id = read_u32_le(bytes, &mut pos)?;
                if bytes.get(pos..pos + 4) == Some(&CUSTOM_DEST_FOOTER) {
                    pos += 4;
                }
                categories.push(CustomCategory::Known { known_id });
            }
            2 => {
                let item_count = read_u32_le(bytes, &mut pos)? as usize;
                let items = read_custom_dest_items(bytes, &mut pos, item_count)?;
                if bytes.get(pos..pos + 4) == Some(&CUSTOM_DEST_FOOTER) {
                    pos += 4;
                }
                categories.push(CustomCategory::Tasks { items });
            }
            _ => break,
        }
    }
    Some(categories)
}

fn read_custom_dest_items(
    bytes: &[u8],
    pos: &mut usize,
    count: usize,
) -> Option<Vec<ParsedShellLink>> {
    if count > 256 {
        return None;
    }
    let mut items = Vec::with_capacity(count);
    for _ in 0..count {
        if bytes.get(*pos..*pos + 16) != Some(&CLSID_SHELL_LINK_BYTES) {
            return None;
        }
        *pos += 16;
        let remaining = bytes.get(*pos..)?;
        let (parsed, consumed) = unsafe { parse_shell_link_slice(remaining) }?;
        *pos += consumed;
        items.push(parsed);
    }
    Some(items)
}

fn parse_dest_list_stream(bytes: &[u8]) -> Vec<AutoDestEntry> {
    if bytes.len() < 32 {
        return Vec::new();
    }
    let version = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let entry_count = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if entry_count == 0 || entry_count > 1000 {
        return Vec::new();
    }

    let len_offset = if version >= 3 { 0x80usize } else { 0x70usize };
    let trailing = if version >= 3 { 4usize } else { 0usize };
    let mut pos = 32usize;
    let mut entries = Vec::with_capacity(entry_count);

    for _ in 0..entry_count {
        if pos + len_offset + 2 > bytes.len() {
            break;
        }
        let entry_id = u64::from_le_bytes([
            bytes[pos + 0x58],
            bytes[pos + 0x59],
            bytes[pos + 0x5A],
            bytes[pos + 0x5B],
            bytes[pos + 0x5C],
            bytes[pos + 0x5D],
            bytes[pos + 0x5E],
            bytes[pos + 0x5F],
        ]);
        let last_time = i64::from_le_bytes([
            bytes[pos + 0x64],
            bytes[pos + 0x65],
            bytes[pos + 0x66],
            bytes[pos + 0x67],
            bytes[pos + 0x68],
            bytes[pos + 0x69],
            bytes[pos + 0x6A],
            bytes[pos + 0x6B],
        ]);
        let pin_status = i32::from_le_bytes([
            bytes[pos + 0x6C],
            bytes[pos + 0x6D],
            bytes[pos + 0x6E],
            bytes[pos + 0x6F],
        ]);
        let char_len = u16::from_le_bytes([bytes[pos + len_offset], bytes[pos + len_offset + 1]]) as usize;
        let str_start = pos + len_offset + 2;
        let str_bytes = char_len.saturating_mul(2);
        let Some(path_slice) = bytes.get(str_start..str_start + str_bytes) else {
            break;
        };
        let units: Vec<u16> = path_slice
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let path = String::from_utf16_lossy(&units)
            .trim_matches('\0')
            .trim()
            .to_string();

        pos = str_start + str_bytes + trailing;
        if !path.is_empty() {
            entries.push(AutoDestEntry {
                entry_id,
                last_time,
                pin_status,
                path,
            });
        }
    }

    entries
}

unsafe fn read_all_from_istream(stream: &IStream) -> Option<Vec<u8>> {
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG};
    let mut stat = STATSTG::default();
    stream.Stat(&mut stat, STATFLAG_NONAME).ok()?;
    let size = usize::try_from(stat.cbSize).ok()?;
    if size == 0 || size > 4 * 1024 * 1024 {
        return None;
    }
    let mut buf = vec![0u8; size];
    let mut total = 0usize;
    while total < size {
        let mut read = 0u32;
        let hr = stream.Read(
            buf[total..].as_mut_ptr() as *mut _,
            (size - total) as u32,
            Some(&mut read),
        );
        if hr.is_err() || read == 0 {
            break;
        }
        total += read as usize;
    }
    buf.truncate(total);
    (!buf.is_empty()).then_some(buf)
}

unsafe fn open_storage_readonly(path: &Path) -> Option<IStorage> {
    let wide: Vec<u16> = path
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    for mode in [
        STGM_READ | STGM_SHARE_DENY_WRITE,
        STGM_READ | STGM_SHARE_EXCLUSIVE,
        STGM_READ | STGM_TRANSACTED | STGM_SHARE_DENY_NONE,
    ] {
        if let Ok(storage) = StgOpenStorage(PCWSTR(wide.as_ptr()), None, mode, None, 0) {
            return Some(storage);
        }
    }
    None
}

fn parse_automatic_destinations_file(path: &Path) -> (Vec<(AutoDestEntry, ParsedShellLink)>, Vec<(AutoDestEntry, ParsedShellLink)>) {
    let mut pinned = Vec::new();
    let mut recent = Vec::new();
    unsafe {
        let Some(storage) = open_storage_readonly(path) else {
            return (pinned, recent);
        };
        let dl_name: Vec<u16> = "DestList\0".encode_utf16().collect();
        let Ok(dl_stream) = storage.OpenStream(PCWSTR(dl_name.as_ptr()), None, STGM_READ | STGM_SHARE_EXCLUSIVE, 0)
        else {
            return (pinned, recent);
        };
        let Some(dl_bytes) = read_all_from_istream(&dl_stream) else {
            return (pinned, recent);
        };
        let mut entries = parse_dest_list_stream(&dl_bytes);

        let mut pinned_entries: Vec<AutoDestEntry> = entries
            .iter()
            .filter(|e| e.pin_status >= 0)
            .cloned()
            .collect();
        pinned_entries.sort_by_key(|e| e.pin_status);

        entries.retain(|e| e.pin_status < 0);
        entries.sort_by(|a, b| b.last_time.cmp(&a.last_time));

        let load_stream = |entry: &AutoDestEntry| -> Option<ParsedShellLink> {
            let stream_name: Vec<u16> = format!("{:x}\0", entry.entry_id).encode_utf16().collect();
            let stm = storage
                .OpenStream(PCWSTR(stream_name.as_ptr()), None, STGM_READ | STGM_SHARE_EXCLUSIVE, 0)
                .ok()?;
            parse_shell_link_stream(&stm)
        };

        for entry in pinned_entries.into_iter().take(MAX_RECENT_ITEMS) {
            if let Some(lnk) = load_stream(&entry) {
                pinned.push((entry, lnk));
            }
        }
        for entry in entries.into_iter().take(MAX_RECENT_ITEMS * 2) {
            if recent.len() >= MAX_RECENT_ITEMS {
                break;
            }
            // Skip internal Electron/editor deep-link conversation entries when looking at automatic recent files
            if entry.path.starts_with("vscode://google.google-antigravity/") {
                continue;
            }
            if let Some(lnk) = load_stream(&entry) {
                recent.push((entry, lnk));
            }
        }
    }
    (pinned, recent)
}

fn extract_icon_location_base64(icon_path: &str, icon_idx: i32) -> Option<String> {
    let trimmed = icon_path.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("ms-appx:")
        || trimmed.starts_with("ms-resource:")
        || !Path::new(trimmed).exists()
    {
        return None;
    }
    let wide: Vec<u16> = trimmed.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let mut large = HICON::default();
        let count = ExtractIconExW(PCWSTR(wide.as_ptr()), icon_idx, Some(&mut large), None, 1);
        if count > 0 && !large.is_invalid() {
            let b64 = icon_to_base64(large);
            let _ = DestroyIcon(large);
            return b64;
        }
    }
    None
}

fn extract_shell_type_icon(path: &str, is_folder: bool) -> Option<String> {
    let dummy_or_path = if is_folder {
        if Path::new(path).is_dir() {
            path
        } else {
            "C:\\Windows"
        }
    } else {
        path
    };
    let use_attr = !Path::new(dummy_or_path).exists();
    let query = if use_attr && !is_folder {
        Path::new(path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|ext| format!("item.{ext}"))
            .unwrap_or_else(|| "item.bin".to_string())
    } else {
        dummy_or_path.to_string()
    };
    let attrs = if is_folder {
        FILE_ATTRIBUTE_DIRECTORY
    } else {
        FILE_ATTRIBUTE_NORMAL
    };
    let flags = SHGFI_ICON
        | SHGFI_LARGEICON
        | if use_attr {
            SHGFI_USEFILEATTRIBUTES
        } else {
            Default::default()
        };
    let wide: Vec<u16> = query.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let mut shfi = SHFILEINFOW::default();
        let res = SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            attrs,
            Some(&mut shfi),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        );
        if res != 0 && !shfi.hIcon.is_invalid() {
            let b64 = icon_to_base64(shfi.hIcon);
            let _ = DestroyIcon(shfi.hIcon);
            return b64;
        }
    }
    None
}

fn is_folder_candidate(category_title: &str, target_path: &str, args: &str) -> bool {
    let cat_low = category_title.to_lowercase();
    if cat_low.contains("folder") || cat_low.contains("workspace") || cat_low.contains("project") {
        return true;
    }
    let resolved = resolve_known_folder_uri(target_path);
    if !resolved.is_empty() && Path::new(&resolved).is_dir() {
        return true;
    }
    if target_path.to_lowercase().starts_with("knownfolder:") {
        return true;
    }
    let _ = args;
    false
}

fn infer_display_title(raw: &ParsedShellLink, fallback_path: &str) -> String {
    if let Some(ref t) = raw.title {
        if !t.is_empty() {
            return t.clone();
        }
    }
    if let Some(ref d) = raw.idlist_display {
        if !d.is_empty() {
            return d.clone();
        }
    }
    let candidate = if !fallback_path.is_empty() {
        fallback_path
    } else if !raw.target_path.is_empty() {
        raw.target_path.as_str()
    } else if let Some(ref p) = raw.idlist_parsing {
        p.as_str()
    } else {
        ""
    };
    let resolved = resolve_known_folder_uri(candidate);
    if let Some(name) = Path::new(&resolved).file_name().and_then(|n| n.to_str()) {
        if !name.is_empty() {
            return name.to_string();
        }
    }
    if !resolved.is_empty() {
        resolved
    } else {
        "Item".to_string()
    }
}

fn icon_for_jump_item(
    raw: &ParsedShellLink,
    resolved_target: &str,
    item_type: &str,
    cache: &mut HashMap<String, Option<String>>,
) -> Option<String> {
    if let Some((ref ipath, idx)) = raw.icon_location {
        let key = format!("loc:{}:{}", ipath.to_lowercase(), idx);
        if let Some(cached) = cache.get(&key) {
            if cached.is_some() {
                return cached.clone();
            }
        } else {
            let icon = extract_icon_location_base64(ipath, idx);
            cache.insert(key, icon.clone());
            if icon.is_some() {
                return icon;
            }
        }
    }

    if item_type == "folder" {
        if let Some(cached) = cache.get("folder:default") {
            return cached.clone();
        }
        let icon = extract_shell_type_icon(resolved_target, true);
        cache.insert("folder:default".to_string(), icon.clone());
        return icon;
    }

    if item_type == "file" && !resolved_target.is_empty() {
        let ext_key = Path::new(resolved_target)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!("ext:{}", e.to_lowercase()))
            .unwrap_or_else(|| format!("path:{}", resolved_target.to_lowercase()));
        if !ext_key.ends_with(".exe") && !ext_key.ends_with(".lnk") && !ext_key.ends_with(".ico") {
            if let Some(cached) = cache.get(&ext_key) {
                return cached.clone();
            }
        }
        let icon = extract_shell_type_icon(resolved_target, false);
        cache.insert(ext_key, icon.clone());
        return icon;
    }

    None
}

fn build_jump_item(
    raw: ParsedShellLink,
    category_title: &str,
    is_task: bool,
    fallback_path: &str,
    icon_cache: &mut HashMap<String, Option<String>>,
) -> JumpListItem {
    let raw_target = if !raw.target_path.is_empty() {
        raw.target_path.clone()
    } else if !fallback_path.is_empty() {
        fallback_path.to_string()
    } else {
        raw.idlist_parsing.clone().unwrap_or_default()
    };
    let resolved_target = resolve_known_folder_uri(&raw_target);
    let item_type = if is_task {
        "task".to_string()
    } else if is_folder_candidate(category_title, &raw_target, &raw.arguments) {
        "folder".to_string()
    } else {
        "file".to_string()
    };
    let title = infer_display_title(&raw, fallback_path);
    let subtitle = if !fallback_path.is_empty() && !fallback_path.starts_with("knownfolder:") {
        Some(fallback_path.to_string())
    } else if !resolved_target.is_empty() && resolved_target != title {
        Some(resolved_target.clone())
    } else {
        None
    };
    let icon = icon_for_jump_item(&raw, &resolved_target, &item_type, icon_cache);
    JumpListItem {
        title,
        subtitle,
        target_path: raw_target,
        arguments: (!raw.arguments.is_empty()).then_some(raw.arguments),
        working_dir: (!raw.working_dir.is_empty()).then_some(raw.working_dir),
        aumid: raw.aumid,
        item_type,
        icon,
    }
}

fn push_known_folder_hashes(path: &str, hashes: &mut Vec<String>, seen: &mut HashSet<String>) {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return;
    }
    let normalized = trimmed.replace('/', "\\");
    let low = normalized.to_lowercase();
    for (prefix, guid) in known_folder_replacements() {
        let p_low = prefix.to_lowercase();
        if low == p_low || low.starts_with(&format!("{p_low}\\")) {
            let suffix = &normalized[prefix.len()..];
            let kf_form = format!("{guid}{suffix}");
            let h = app_id_hash(&kf_form);
            if seen.insert(h.clone()) {
                hashes.push(h);
            }
        }
    }
    let h = app_id_hash(&normalized);
    if seen.insert(h.clone()) {
        hashes.push(h);
    }
}

fn push_app_id_hash(id: &str, hashes: &mut Vec<String>, seen: &mut HashSet<String>) {
    let clean = id.trim().trim_start_matches("shell:AppsFolder\\");
    if clean.is_empty() {
        return;
    }
    let h = app_id_hash(clean);
    if seen.insert(h.clone()) {
        hashes.push(h);
    }
}

fn collect_candidate_hashes(
    app_path: &str,
    app_name: Option<&str>,
    executable: Option<&str>,
    aumid: Option<&str>,
    args: Option<&str>,
    hwnd: Option<isize>,
    all_hwnds: Option<&[isize]>,
) -> (Vec<String>, Option<String>, Option<String>) {
    let mut hashes = Vec::new();
    let mut seen = HashSet::new();

    if let Some(id) = aumid {
        push_app_id_hash(id, &mut hashes, &mut seen);
    }
    if is_aumid_path(app_path) {
        push_app_id_hash(app_path, &mut hashes, &mut seen);
    }
    if let Some(h) = hwnd {
        if let Some(id) = get_window_app_user_model_id(HWND(h as *mut _)) {
            push_app_id_hash(&id, &mut hashes, &mut seen);
        }
    }
    if let Some(hwnds) = all_hwnds {
        for &h in hwnds.iter().take(4) {
            if let Some(id) = get_window_app_user_model_id(HWND(h as *mut _)) {
                push_app_id_hash(&id, &mut hashes, &mut seen);
            }
        }
    }

    let mut resolved_exe: Option<String> = None;
    let mut inspect_lnk = |lnk: &str| {
        if let Some(parsed) = unsafe { inspect_lnk_file_with_aumid(lnk) } {
            if let Some(ref id) = parsed.aumid {
                push_app_id_hash(id, &mut hashes, &mut seen);
            }
            if !parsed.target_path.is_empty() && Path::new(&parsed.target_path).exists() {
                resolved_exe.get_or_insert_with(|| parsed.target_path.clone());
                push_known_folder_hashes(&parsed.target_path, &mut hashes, &mut seen);
            }
        }
    };

    if app_path.to_lowercase().ends_with(".lnk") && Path::new(app_path).exists() {
        inspect_lnk(app_path);
    }
    if let Some(pwa_lnk) = pwa_launch_target(app_path, app_name) {
        inspect_lnk(&pwa_lnk);
    }

    if let Some(exe) = executable.filter(|s| !s.trim().is_empty()) {
        resolved_exe.get_or_insert_with(|| exe.to_string());
        push_known_folder_hashes(exe, &mut hashes, &mut seen);
    }
    if !is_aumid_path(app_path) && !app_path.to_lowercase().ends_with(".lnk") && Path::new(app_path).exists() {
        resolved_exe.get_or_insert_with(|| app_path.to_string());
        push_known_folder_hashes(app_path, &mut hashes, &mut seen);
    }
    if let Some(h) = hwnd {
        if let Some(live_exe) = exe_path_from_hwnd(h) {
            resolved_exe.get_or_insert_with(|| live_exe.clone());
            push_known_folder_hashes(&live_exe, &mut hashes, &mut seen);
        }
    }

    let exe_file_lower = resolved_exe
        .as_deref()
        .or(executable)
        .and_then(|p| Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    let has_profile_arg = args
        .unwrap_or("")
        .to_lowercase()
        .contains("--profile-directory=");

    match exe_file_lower.as_str() {
        "explorer.exe" => push_app_id_hash("Microsoft.Windows.Explorer", &mut hashes, &mut seen),
        "code.exe" => push_app_id_hash("Microsoft.VisualStudioCode", &mut hashes, &mut seen),
        "winword.exe" => push_app_id_hash("Microsoft.Office.WINWORD.EXE.15", &mut hashes, &mut seen),
        "powerpnt.exe" => push_app_id_hash("Microsoft.Office.POWERPNT.EXE.15", &mut hashes, &mut seen),
        "excel.exe" => push_app_id_hash("Microsoft.Office.EXCEL.EXE.15", &mut hashes, &mut seen),
        "onenote.exe" => push_app_id_hash("Microsoft.Office.ONENOTE.EXE.15", &mut hashes, &mut seen),
        "chrome.exe" if !has_profile_arg => push_app_id_hash("Chrome", &mut hashes, &mut seen),
        "msedge.exe" if !has_profile_arg => push_app_id_hash("MSEdge", &mut hashes, &mut seen),
        "brave.exe" if !has_profile_arg => push_app_id_hash("Brave", &mut hashes, &mut seen),
        _ => {}
    }

    let profile_arg = args.and_then(|raw| {
        raw.split_whitespace()
            .find(|tok| tok.to_lowercase().starts_with("--profile-directory="))
            .map(|s| s.trim_matches('"').to_lowercase())
    });

    (hashes, resolved_exe, profile_arg)
}

fn scan_custom_dest_fallback(
    custom_dir: &Path,
    resolved_exe: Option<&str>,
    aumid: Option<&str>,
    profile_arg: Option<&str>,
) -> Option<String> {
    let entries = std::fs::read_dir(custom_dir).ok()?;
    let exe_low = resolved_exe.map(|s| s.replace('/', "\\").to_lowercase());
    let exe_name_low = resolved_exe
        .and_then(|p| Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .map(|s| s.to_lowercase());
    let aumid_low = aumid
        .map(|s| s.trim().trim_start_matches("shell:AppsFolder\\").to_lowercase());

    let mut best: Option<(i32, String)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(hash) = fname.strip_suffix(".customDestinations-ms") else {
            continue;
        };
        let Some(cats) = parse_custom_destinations_file(&path) else {
            continue;
        };

        let mut score = 0i32;
        for cat in &cats {
            let items = match cat {
                CustomCategory::Custom { items, .. } | CustomCategory::Tasks { items } => items,
                CustomCategory::Known { .. } => continue,
            };
            for item in items {
                if let (Some(ref target_aumid), Some(ref item_aumid)) = (&aumid_low, &item.aumid) {
                    if item_aumid.to_lowercase() == *target_aumid {
                        score = score.max(100);
                    }
                }
                if let Some(ref target_exe) = exe_low {
                    let t_low = item.target_path.replace('/', "\\").to_lowercase();
                    if !t_low.is_empty() && t_low == *target_exe {
                        score = score.max(80);
                    } else if let Some(ref ename) = exe_name_low {
                        if Path::new(&t_low)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.to_lowercase() == *ename)
                        {
                            score = score.max(40);
                        }
                    }
                }
                if let Some(ref prof) = profile_arg {
                    let args_low = item.arguments.to_lowercase();
                    if args_low.contains(prof) {
                        score += 50;
                    } else if args_low.contains("--profile-directory=") {
                        score -= 60;
                    }
                }
            }
        }
        if score > 0 && best.as_ref().is_none_or(|(b, _)| score > *b) {
            best = Some((score, hash.to_string()));
        }
    }
    best.map(|(_, hash)| hash)
}

fn read_jump_list_sync(
    app_path: &str,
    app_name: Option<&str>,
    executable: Option<&str>,
    aumid: Option<&str>,
    args: Option<&str>,
    hwnd: Option<isize>,
    all_hwnds: Option<&[isize]>,
) -> JumpListResponse {
    let _com = unsafe { ComGuard::enter() };

    let appdata = std::env::var("APPDATA").unwrap_or_default();
    let recent_dir = Path::new(&appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Recent");
    let custom_dir = recent_dir.join("CustomDestinations");
    let auto_dir = recent_dir.join("AutomaticDestinations");

    let (candidate_hashes, resolved_exe, profile_arg) =
        collect_candidate_hashes(app_path, app_name, executable, aumid, args, hwnd, all_hwnds);

    let mut matched_hash = None;
    for h in &candidate_hashes {
        let c_file = custom_dir.join(format!("{h}.customDestinations-ms"));
        let a_file = auto_dir.join(format!("{h}.automaticDestinations-ms"));
        if c_file.exists() || a_file.exists() {
            // If profile arg specified, make sure CustomDestinations profile matches
            if let (Some(ref prof), true) = (&profile_arg, c_file.exists()) {
                if let Some(cats) = parse_custom_destinations_file(&c_file) {
                    let matches_prof = cats.iter().any(|c| match c {
                        CustomCategory::Custom { items, .. } | CustomCategory::Tasks { items } => {
                            items.iter().any(|i| i.arguments.to_lowercase().contains(prof.as_str()))
                        }
                        _ => false,
                    });
                    if !matches_prof {
                        continue;
                    }
                }
            }
            matched_hash = Some(h.clone());
            break;
        }
    }

    if matched_hash.is_none() {
        matched_hash = scan_custom_dest_fallback(
            &custom_dir,
            resolved_exe.as_deref().or(executable),
            aumid,
            profile_arg.as_deref(),
        );
    }

    let mut custom_groups: Vec<JumpListGroup> = Vec::new();
    let mut task_groups: Vec<JumpListGroup> = Vec::new();
    let mut recent_groups: Vec<JumpListGroup> = Vec::new();
    let mut icon_cache: HashMap<String, Option<String>> = HashMap::new();

    if let Some(hash) = matched_hash {
        let custom_file = custom_dir.join(format!("{hash}.customDestinations-ms"));
        let auto_file = auto_dir.join(format!("{hash}.automaticDestinations-ms"));

        let auto_data = if auto_file.exists() {
            Some(parse_automatic_destinations_file(&auto_file))
        } else {
            None
        };

        let mut want_known_auto = !custom_file.exists();
        if let Some(cats) = parse_custom_destinations_file(&custom_file) {
            for cat in cats {
                match cat {
                    CustomCategory::Custom { title, items } => {
                        let built: Vec<JumpListItem> = items
                            .into_iter()
                            .filter(|i| !i.is_separator)
                            .take(MAX_RECENT_ITEMS)
                            .map(|raw| build_jump_item(raw, &title, false, "", &mut icon_cache))
                            .collect();
                        if !built.is_empty() {
                            custom_groups.push(JumpListGroup {
                                title,
                                kind: "custom".to_string(),
                                items: built,
                            });
                        }
                    }
                    CustomCategory::Known { known_id } => {
                        if known_id == 1 || known_id == 2 {
                            want_known_auto = true;
                        }
                    }
                    CustomCategory::Tasks { items } => {
                        let built: Vec<JumpListItem> = items
                            .into_iter()
                            .filter(|i| !i.is_separator)
                            .take(MAX_RECENT_ITEMS)
                            .map(|raw| build_jump_item(raw, "Tasks", true, "", &mut icon_cache))
                            .collect();
                        if !built.is_empty() {
                            task_groups.push(JumpListGroup {
                                title: "Tasks".to_string(),
                                kind: "tasks".to_string(),
                                items: built,
                            });
                        }
                    }
                }
            }
        }

        if want_known_auto {
            if let Some((pinned, recent)) = auto_data {
                if !pinned.is_empty() {
                    let items: Vec<JumpListItem> = pinned
                        .into_iter()
                        .take(MAX_RECENT_ITEMS)
                        .map(|(entry, raw)| {
                            build_jump_item(raw, "Pinned", false, &entry.path, &mut icon_cache)
                        })
                        .collect();
                    if !items.is_empty() {
                        recent_groups.push(JumpListGroup {
                            title: "Pinned".to_string(),
                            kind: "pinned".to_string(),
                            items,
                        });
                    }
                }
                if !recent.is_empty() {
                    let items: Vec<JumpListItem> = recent
                        .into_iter()
                        .take(MAX_RECENT_ITEMS)
                        .map(|(entry, raw)| {
                            build_jump_item(raw, "Recent", false, &entry.path, &mut icon_cache)
                        })
                        .collect();
                    if !items.is_empty() {
                        recent_groups.push(JumpListGroup {
                            title: "Recent".to_string(),
                            kind: "recent".to_string(),
                            items,
                        });
                    }
                }
            }
        }
    }

    // Standard Windows 11 Jump List top-to-bottom order:
    // 1. Custom categories (e.g. Recent Folders / Recent projects)
    // 2. Pinned & Recent (from AutomaticDestinations)
    // 3. Tasks
    let mut groups = Vec::new();
    groups.extend(custom_groups);
    groups.extend(recent_groups);
    groups.extend(task_groups);

    let exe_file_lower = resolved_exe
        .as_deref()
        .or(executable)
        .and_then(|p| Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let is_end_task_allowed = exe_file_lower != "explorer.exe" && exe_file_lower != "nectar.exe";

    JumpListResponse {
        groups,
        is_end_task_allowed,
    }
}

#[tauri::command]
pub async fn get_app_jump_list(
    app_path: String,
    app_name: Option<String>,
    executable: Option<String>,
    aumid: Option<String>,
    args: Option<String>,
    hwnd: Option<isize>,
    all_hwnds: Option<Vec<isize>>,
) -> JumpListResponse {
    tauri::async_runtime::spawn_blocking(move || {
        read_jump_list_sync(
            &app_path,
            app_name.as_deref(),
            executable.as_deref(),
            aumid.as_deref(),
            args.as_deref(),
            hwnd,
            all_hwnds.as_deref(),
        )
    })
    .await
    .unwrap_or(JumpListResponse {
        groups: Vec::new(),
        is_end_task_allowed: true,
    })
}

#[tauri::command]
pub async fn launch_jump_list_item(
    target_path: String,
    arguments: Option<String>,
    working_dir: Option<String>,
    aumid: Option<String>,
) {
    tauri::async_runtime::spawn_blocking(move || unsafe {
        use windows::Win32::UI::Shell::ShellExecuteW;

        let _com = ComGuard::enter();
        let target = resolve_known_folder_uri(&target_path);

        if let Some(ref app_id) = aumid {
            let clean_id = app_id.trim().trim_start_matches("shell:AppsFolder\\");
            if !clean_id.is_empty() && (target.is_empty() || is_aumid_path(&target)) {
                if let Ok(mgr) = CoCreateInstance::<_, IApplicationActivationManager>(
                    &ApplicationActivationManager,
                    None,
                    CLSCTX_LOCAL_SERVER,
                ) {
                    let id_w: Vec<u16> = clean_id.encode_utf16().chain(std::iter::once(0)).collect();
                    let args_w: Option<Vec<u16>> = arguments
                        .as_deref()
                        .filter(|a| !a.trim().is_empty())
                        .map(|a| a.encode_utf16().chain(std::iter::once(0)).collect());
                    if mgr
                        .ActivateApplication(
                            PCWSTR(id_w.as_ptr()),
                            args_w.as_ref().map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr())),
                            AO_NONE,
                        )
                        .is_ok()
                    {
                        return;
                    }
                }
            }
        }

        if target.is_empty() {
            return;
        }

        let eff_target = if is_aumid_path(&target) && !target.to_lowercase().starts_with("shell:") {
            format!("shell:AppsFolder\\{}", target.trim())
        } else {
            target
        };

        let verb_w: Vec<u16> = "open\0".encode_utf16().collect();
        let target_w: Vec<u16> = eff_target.encode_utf16().chain(std::iter::once(0)).collect();
        let args_w: Option<Vec<u16>> = arguments
            .as_deref()
            .filter(|a| !a.trim().is_empty())
            .map(|a| a.encode_utf16().chain(std::iter::once(0)).collect());
        let dir_w: Option<Vec<u16>> = working_dir
            .as_deref()
            .filter(|d| !d.trim().is_empty() && Path::new(d).is_dir())
            .map(|d| d.encode_utf16().chain(std::iter::once(0)).collect());

        let _ = ShellExecuteW(
            None,
            PCWSTR(verb_w.as_ptr()),
            PCWSTR(target_w.as_ptr()),
            args_w.as_ref().map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr())),
            dir_w.as_ref().map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr())),
            SW_SHOWNORMAL,
        );
    })
    .await
    .unwrap_or_default();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_id_crc64_matches_windows() {
        assert_eq!(app_id_hash("OpenAI.Codex_2p2nqsd0c76g0!App"), "3c6e5c18e9f546e6");
        assert_eq!(app_id_hash("Microsoft.VisualStudioCode"), "1ced32d74a95c7bc");
        assert_eq!(app_id_hash("Microsoft.Windows.Explorer"), "f01b4d95cf55d32a");
        assert_eq!(app_id_hash("Microsoft.Office.WINWORD.EXE.15"), "fb3b0dbfee58fac8");
        assert_eq!(app_id_hash("Chrome"), "5d696d521de238c3");
        assert_eq!(app_id_hash("MSEdge"), "ccba5a5986c77e43");
    }

    #[test]
    fn parses_real_jump_lists_if_present() {
        let appdata = match std::env::var("APPDATA") {
            Ok(v) => v,
            Err(_) => return,
        };
        let recent = Path::new(&appdata).join("Microsoft").join("Windows").join("Recent");
        let vscode_custom = recent.join("CustomDestinations").join("1ced32d74a95c7bc.customDestinations-ms");
        if vscode_custom.exists() {
            let _com = unsafe { ComGuard::enter() };
            let cats = parse_custom_destinations_file(&vscode_custom).expect("should parse VS Code custom destinations");
            assert!(!cats.is_empty());
        }
        let explorer_auto = recent.join("AutomaticDestinations").join("f01b4d95cf55d32a.automaticDestinations-ms");
        if explorer_auto.exists() {
            let _com = unsafe { ComGuard::enter() };
            let (pinned, recent_items) = parse_automatic_destinations_file(&explorer_auto);
            assert!(!pinned.is_empty() || !recent_items.is_empty());
        }
    }
}
