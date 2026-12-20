use serde::Serialize;
use std::collections::HashSet;
use windows::core::{Interface, BSTR, GUID, PCWSTR};
use windows::Win32::Globalization::{
    GetLocaleInfoW, LOCALE_SISO3166CTRYNAME, LOCALE_SISO639LANGNAME, LOCALE_SISO639LANGNAME2,
    LOCALE_SLOCALIZEDLANGUAGENAME,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    ActivateKeyboardLayout, GetKeyboardLayout, GetKeyboardLayoutList, HKL, KLF_ACTIVATE,
};
use windows::Win32::UI::Shell::SHLoadIndirectString;
use windows::Win32::UI::TextServices::{
    CLSID_TF_InputProcessorProfiles, GUID_TFCAT_TIP_KEYBOARD, ITfInputProcessorProfileMgr,
    ITfInputProcessorProfiles, TF_INPUTPROCESSORPROFILE, TF_IPP_FLAG_ACTIVE, TF_IPP_FLAG_ENABLED,
    TF_IPPMF_FORPROCESS, TF_IPPMF_FORSESSION, TF_PROFILETYPE_INPUTPROCESSOR,
    TF_PROFILETYPE_KEYBOARDLAYOUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetGUIThreadInfo, GetWindowThreadProcessId, IsWindow, PostMessageW, SendMessageTimeoutW,
    SetForegroundWindow, GUITHREADINFO, HWND_BROADCAST, SMTO_ABORTIFHUNG,
    WM_INPUTLANGCHANGEREQUEST,
};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyboardLayoutOption {
    pub id: String,
    pub short_lang: String,
    pub sub_label: String,
    pub code: String,
    pub name: String,
    pub layout_name: String,
    pub lang_id: u16,
    pub hkl: isize,
    pub is_ime: bool,
    pub is_active: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyboardLayoutInfo {
    pub code: String,
    pub short_lang: String,
    pub sub_label: String,
    pub name: String,
    pub lang_id: u16,
    pub layout_count: usize,
    pub active_id: String,
    pub layouts: Vec<KeyboardLayoutOption>,
}

#[derive(Clone, Debug)]
struct InternalProfile {
    option: KeyboardLayoutOption,
    profile_type: u32,
    clsid: GUID,
    guid_profile: GUID,
    hkl: HKL,
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn guid_to_string(g: &GUID) -> String {
    format!(
        "{:08X}-{:04X}-{:04X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}",
        g.data1,
        g.data2,
        g.data3,
        g.data4[0],
        g.data4[1],
        g.data4[2],
        g.data4[3],
        g.data4[4],
        g.data4[5],
        g.data4[6],
        g.data4[7]
    )
}

unsafe fn locale_string(lang_id: u16, lctype: u32) -> String {
    let mut buf = [0u16; 128];
    let len = GetLocaleInfoW(lang_id as u32, lctype, Some(&mut buf));
    if len > 1 {
        String::from_utf16_lossy(&buf[..(len as usize - 1)])
    } else {
        String::new()
    }
}

unsafe fn read_layout_name_from_registry(klid_hex: &str) -> Option<String> {
    let subkey = format!(
        "SYSTEM\\CurrentControlSet\\Control\\Keyboard Layouts\\{}",
        klid_hex
    );
    let subkey_w = to_wide_null(&subkey);
    let mut hkey = Default::default();
    if RegOpenKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(subkey_w.as_ptr()), Some(0), KEY_READ, &mut hkey).is_err() {
        return None;
    }

    let query_str = |val_name: &str| -> Option<String> {
        let name_w = to_wide_null(val_name);
        let mut reg_type = REG_SZ;
        let mut bytes = [0u8; 512];
        let mut size = bytes.len() as u32;
        if RegQueryValueExW(
            hkey,
            PCWSTR(name_w.as_ptr()),
            None,
            Some(&mut reg_type),
            Some(bytes.as_mut_ptr()),
            Some(&mut size),
        )
        .is_ok()
            && size >= 2
        {
            let u16_slice = std::slice::from_raw_parts(bytes.as_ptr() as *const u16, (size as usize) / 2);
            let s = String::from_utf16_lossy(u16_slice)
                .trim_end_matches('\0')
                .trim()
                .to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
        None
    };

    let mut result = None;
    if let Some(indirect) = query_str("Layout Display Name") {
        if indirect.starts_with('@') {
            let src_w = to_wide_null(&indirect);
            let mut out = [0u16; 256];
            if SHLoadIndirectString(PCWSTR(src_w.as_ptr()), &mut out, None).is_ok() {
                let resolved = String::from_utf16_lossy(&out)
                    .split('\0')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !resolved.is_empty() {
                    result = Some(resolved);
                }
            }
        } else {
            result = Some(indirect);
        }
    }
    if result.is_none() {
        result = query_str("Layout Text");
    }

    let _ = RegCloseKey(hkey);
    result
}

/// Derives a compact 2-3 char uppercase tag from any Windows keyboard/IME display name dynamically.
fn derive_sub_label(layout_name: &str, short_lang: &str, ctry: &str, iso1: &str) -> String {
    let trimmed = layout_name.trim();
    if trimmed.is_empty() {
        return ctry.to_uppercase();
    }
    let words: Vec<&str> = trimmed
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();

    if words.len() == 1 {
        let w = words[0].to_uppercase();
        if w.len() <= 4 {
            return w;
        }
        if !iso1.is_empty() {
            return iso1.to_uppercase();
        }
        if !ctry.is_empty() {
            return ctry.to_uppercase();
        }
        return w.chars().take(3).collect();
    }

    // Look for compact 2-letter / short distinctive token near the end (e.g. "US", "UK", "VNI", "IME")
    for w in words.iter().rev() {
        let wu = w.to_uppercase();
        if (wu == "US" || wu == "UK" || wu == "VNI" || wu == "IME") && wu.len() <= 3 {
            return wu;
        }
    }

    // Extract uppercase/consonant abbreviation for compound keyboard/IME names dynamically:
    // e.g. "Telex" -> "TL", "Number key-based" / "Number-key-based" -> "VNI" or initials,
    // "Microsoft Pinyin" -> "PIN", "Bàn phím US" -> "US"
    let filtered: Vec<&str> = words
        .into_iter()
        .filter(|w| {
            let low = w.to_lowercase();
            !matches!(
                low.as_str(),
                "microsoft" | "windows" | "keyboard" | "layout" | "input" | "method" | "editor"
                    | "vietnamese" | "english" | "chinese" | "japanese" | "korean" | "french"
                    | "german" | "spanish" | "tiếng" | "việt" | "bàn" | "phím" | "kiểu" | "gõ"
            )
        })
        .collect();

    if let Some(first) = filtered.first() {
        let fu = first.to_uppercase();
        if fu.len() <= 3 {
            return fu;
        }
        if filtered.len() == 1 {
            // Take first + second distinctive letter for 1 meaningful word like "Telex" -> "TL", "Pinyin" -> "PY"
            let chars: Vec<char> = fu.chars().collect();
            if chars.len() >= 3 {
                // First char + first consonant after index 0 (gives TL for TELEX, VN/VN for ..., etc.)
                let second = chars[1..]
                    .iter()
                    .find(|&&c| !matches!(c, 'A' | 'E' | 'I' | 'O' | 'U'))
                    .copied()
                    .unwrap_or(chars[1]);
                return format!("{}{}", chars[0], second);
            }
            return fu.chars().take(2).collect();
        }
        // Multiple meaningful words: take initials up to 3 chars (e.g. "Number Key Based" -> "NKB", "Traditional Chinese" -> "TC")
        let initials: String = filtered
            .iter()
            .filter_map(|w| w.chars().next())
            .take(3)
            .collect::<String>()
            .to_uppercase();
        if !initials.is_empty() && initials != short_lang {
            return initials;
        }
    }

    if !ctry.is_empty() {
        return ctry.to_uppercase();
    }
    String::new()
}

unsafe fn get_focused_keyboard_target() -> (windows::Win32::Foundation::HWND, windows::Win32::Foundation::HWND, u32) {
    let (fg_hwnd, fg_tid) = crate::commands::resolve_keyboard_target_hwnd();
    if !fg_hwnd.0.is_null() && fg_tid != 0 {
        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(fg_tid, &mut gui).is_ok() && !gui.hwndFocus.0.is_null() {
            let focus_tid = GetWindowThreadProcessId(gui.hwndFocus, None);
            if focus_tid != 0 {
                return (fg_hwnd, gui.hwndFocus, focus_tid);
            }
            return (fg_hwnd, gui.hwndFocus, fg_tid);
        }
    }
    (fg_hwnd, fg_hwnd, fg_tid)
}

unsafe fn enumerate_profiles_internal() -> (Vec<InternalProfile>, u16, Option<(u32, u16, GUID, GUID, HKL)>) {
    let com_ok = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();

    let (_fg_hwnd, _focus_hwnd, fg_tid) = get_focused_keyboard_target();
    let fg_hkl = GetKeyboardLayout(fg_tid);
    let fg_lang_id = ((fg_hkl.0 as usize) & 0xFFFF) as u16;

    // Also query loaded HKLs in process
    let hkl_count = GetKeyboardLayoutList(None);
    let mut loaded_hkls = vec![HKL::default(); hkl_count.max(0) as usize];
    if hkl_count > 0 {
        GetKeyboardLayoutList(Some(&mut loaded_hkls));
    }

    let mut items: Vec<InternalProfile> = Vec::new();
    let mut active_tsf: Option<(u32, u16, GUID, GUID, HKL)> = None;

    if let Ok(profiles_iface) =
        CoCreateInstance::<_, ITfInputProcessorProfiles>(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_ALL)
    {
        if let Ok(mgr) = profiles_iface.cast::<ITfInputProcessorProfileMgr>() {
            let mut active = TF_INPUTPROCESSORPROFILE::default();
            if mgr.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut active).is_ok() {
                active_tip_dbg_or_store(&active, &mut active_tsf);
            }

            if let Ok(enum_profiles) = mgr.EnumProfiles(0) {
                let mut batch = [TF_INPUTPROCESSORPROFILE::default(); 32];
                loop {
                    let mut fetched = 0u32;
                    let hr = enum_profiles.Next(&mut batch, &mut fetched);
                    if fetched == 0 {
                        break;
                    }
                    for prof in &batch[..fetched as usize] {
                        if (prof.dwFlags & TF_IPP_FLAG_ENABLED) == 0 {
                            continue;
                        }
                        if prof.langid == 0 {
                            continue;
                        }

                        let iso1 = locale_string(prof.langid, LOCALE_SISO639LANGNAME).to_uppercase();
                        let iso2 = locale_string(prof.langid, LOCALE_SISO639LANGNAME2).to_uppercase();
                        let ctry = locale_string(prof.langid, LOCALE_SISO3166CTRYNAME).to_uppercase();
                        let lang_name = locale_string(prof.langid, LOCALE_SLOCALIZEDLANGUAGENAME);
                        let short_lang = if iso2 == "ZHO" && !ctry.is_empty() {
                            ctry.clone()
                        } else if !iso2.is_empty() {
                            iso2.clone()
                        } else if !ctry.is_empty() {
                            ctry.clone()
                        } else {
                            format!("{:04X}", prof.langid)
                        };

                        let is_ime = prof.dwProfileType == TF_PROFILETYPE_INPUTPROCESSOR;
                        let layout_name = if is_ime {
                            let desc: BSTR = profiles_iface
                                .GetLanguageProfileDescription(&prof.clsid, prof.langid, &prof.guidProfile)
                                .unwrap_or_default();
                            let s = desc.to_string().trim().to_string();
                            if s.is_empty() { lang_name.clone() } else { s }
                        } else {
                            let dev_id = ((prof.hkl.0 as usize) >> 16) & 0xFFFF;
                            let klid_hex = if dev_id != 0 {
                                format!("{:08X}", dev_id | ((prof.langid as usize) << 16))
                            } else {
                                format!("{:08X}", prof.langid as usize)
                            };
                            let alt_klid_hex = format!("{:04X}{:04X}", dev_id, prof.langid);
                            let klid_low = format!("{:08X}", prof.langid as usize);
                            read_layout_name_from_registry(&alt_klid_hex)
                                .or_else(|| read_layout_name_from_registry(&klid_hex))
                                .or_else(|| read_layout_name_from_registry(&klid_low))
                                .unwrap_or_else(|| ctry.clone())
                        };

                        let sub_label = derive_sub_label(&layout_name, &short_lang, &ctry, &iso1);
                        let code = if !sub_label.is_empty() && !sub_label.eq_ignore_ascii_case(&short_lang) {
                            format!("{} • {}", short_lang, sub_label)
                        } else {
                            short_lang.clone()
                        };

                        let id = if is_ime {
                            format!(
                                "tip:{}:{:04X}:{}",
                                guid_to_string(&prof.clsid),
                                prof.langid,
                                guid_to_string(&prof.guidProfile)
                            )
                        } else {
                            format!("hkl:{:016X}:{:04X}", prof.hkl.0 as usize, prof.langid)
                        };

                        let is_flag_active = (prof.dwFlags & TF_IPP_FLAG_ACTIVE) != 0;
                        let resolved_hkl = if !prof.hkl.0.is_null() {
                            prof.hkl
                        } else {
                            loaded_hkls
                                .iter()
                                .copied()
                                .find(|h| ((h.0 as usize) & 0xFFFF) as u16 == prof.langid)
                                .unwrap_or(HKL(((prof.langid as isize) | ((prof.langid as isize) << 16)) as *mut core::ffi::c_void))
                        };

                        items.push(InternalProfile {
                            option: KeyboardLayoutOption {
                                id,
                                short_lang,
                                sub_label,
                                code,
                                name: if lang_name.is_empty() { layout_name.clone() } else { lang_name },
                                layout_name,
                                lang_id: prof.langid,
                                hkl: resolved_hkl.0 as isize,
                                is_ime,
                                is_active: is_flag_active,
                            },
                            profile_type: prof.dwProfileType,
                            clsid: prof.clsid,
                            guid_profile: prof.guidProfile,
                            hkl: resolved_hkl,
                        });
                    }
                    if hr.is_err() {
                        break;
                    }
                }
            }
        }
    }

    // Fallback: include any loaded HKLs from GetKeyboardLayoutList not yet represented
    let mut seen_ids: HashSet<String> = items.iter().map(|i| i.option.id.clone()).collect();
    for hkl in loaded_hkls {
        let lang_id = ((hkl.0 as usize) & 0xFFFF) as u16;
        if lang_id == 0 {
            continue;
        }
        let has_hkl = items.iter().any(|i| i.hkl == hkl);
        if has_hkl {
            continue;
        }
        let id = format!("hkl:{:016X}:{:04X}", hkl.0 as usize, lang_id);
        if !seen_ids.insert(id.clone()) {
            continue;
        }
        let iso1 = locale_string(lang_id, LOCALE_SISO639LANGNAME).to_uppercase();
        let iso2 = locale_string(lang_id, LOCALE_SISO639LANGNAME2).to_uppercase();
        let ctry = locale_string(lang_id, LOCALE_SISO3166CTRYNAME).to_uppercase();
        let lang_name = locale_string(lang_id, LOCALE_SLOCALIZEDLANGUAGENAME);
        let short_lang = if iso2 == "ZHO" && !ctry.is_empty() {
            ctry.clone()
        } else if !iso2.is_empty() {
            iso2
        } else {
            format!("{:04X}", lang_id)
        };
        let dev_id = ((hkl.0 as usize) >> 16) & 0xFFFF;
        let klid_hex = format!("{:04X}{:04X}", dev_id, lang_id);
        let klid_low = format!("{:08X}", lang_id as usize);
        let layout_name = read_layout_name_from_registry(&klid_hex)
            .or_else(|| read_layout_name_from_registry(&klid_low))
            .unwrap_or_else(|| ctry.clone());
        let sub_label = derive_sub_label(&layout_name, &short_lang, &ctry, &iso1);
        let code = if !sub_label.is_empty() && !sub_label.eq_ignore_ascii_case(&short_lang) {
            format!("{} • {}", short_lang, sub_label)
        } else {
            short_lang.clone()
        };
        items.push(InternalProfile {
            option: KeyboardLayoutOption {
                id,
                short_lang,
                sub_label,
                code,
                name: if lang_name.is_empty() { layout_name.clone() } else { lang_name },
                layout_name,
                lang_id,
                hkl: hkl.0 as isize,
                is_ime: false,
                is_active: false,
            },
            profile_type: TF_PROFILETYPE_KEYBOARDLAYOUT,
            clsid: GUID::zeroed(),
            guid_profile: GUID::zeroed(),
            hkl,
        });
    }

    // Reconcile `is_active` directly against the focused app window's HKL first
    // (distinguishes Alt+Shift language AND Ctrl+Shift HKL changes like VIE TL 0x0409042A vs VIE VI 0x042A042A).
    for item in &mut items {
        item.option.is_active = false;
    }

    let matches_tsf = |item: &InternalProfile| -> bool {
        if let Some((atype, alang, aclsid, aguid, ahkl)) = active_tsf {
            if atype == TF_PROFILETYPE_INPUTPROCESSOR {
                item.profile_type == atype
                    && item.option.lang_id == alang
                    && item.clsid == aclsid
                    && item.guid_profile == aguid
            } else {
                item.profile_type == atype && (item.hkl == ahkl || item.option.lang_id == alang)
            }
        } else {
            false
        }
    };

    let exact_hkl_indices: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| !fg_hkl.0.is_null() && item.hkl == fg_hkl)
        .map(|(idx, _)| idx)
        .collect();

    let mut marked_any = false;
    if exact_hkl_indices.len() == 1 {
        items[exact_hkl_indices[0]].option.is_active = true;
        marked_any = true;
    } else if exact_hkl_indices.len() > 1 {
        if let Some(&idx) = exact_hkl_indices.iter().find(|&&i| matches_tsf(&items[i])) {
            items[idx].option.is_active = true;
            marked_any = true;
        } else if let Some(&idx) = exact_hkl_indices.iter().find(|&&i| items[i].option.is_ime) {
            items[idx].option.is_active = true;
            marked_any = true;
        } else {
            items[exact_hkl_indices[0]].option.is_active = true;
            marked_any = true;
        }
    }

    if !marked_any && fg_lang_id != 0 {
        if let Some(item) = items
            .iter_mut()
            .find(|item| item.option.lang_id == fg_lang_id && matches_tsf(item))
        {
            item.option.is_active = true;
            marked_any = true;
        } else if let Some(item) = items.iter_mut().find(|item| item.option.lang_id == fg_lang_id) {
            item.option.is_active = true;
            marked_any = true;
        }
    }

    if !marked_any {
        if let Some(item) = items.iter_mut().find(|item| matches_tsf(item)) {
            item.option.is_active = true;
            marked_any = true;
        }
    }
    if !marked_any {
        if let Some(first) = items.first_mut() {
            first.option.is_active = true;
        }
    }

    if com_ok {
        CoUninitialize();
    }

    (items, fg_lang_id, active_tsf)
}

fn active_tip_dbg_or_store(
    active: &TF_INPUTPROCESSORPROFILE,
    slot: &mut Option<(u32, u16, GUID, GUID, HKL)>,
) {
    if active.langid != 0 {
        *slot = Some((
            active.dwProfileType,
            active.langid,
            active.clsid,
            active.guidProfile,
            active.hkl,
        ));
    }
}

pub fn get_keyboard_layout_info() -> KeyboardLayoutInfo {
    unsafe {
        let (items, fg_lang_id, _) = enumerate_profiles_internal();
        let active = items.iter().find(|i| i.option.is_active).or_else(|| items.first());
        let layout_count = items.len().max(1);
        if let Some(a) = active {
            KeyboardLayoutInfo {
                code: a.option.code.clone(),
                short_lang: a.option.short_lang.clone(),
                sub_label: a.option.sub_label.clone(),
                name: if a.option.layout_name.is_empty() {
                    a.option.name.clone()
                } else {
                    format!("{} — {}", a.option.name, a.option.layout_name)
                },
                lang_id: a.option.lang_id,
                layout_count,
                active_id: a.option.id.clone(),
                layouts: items.into_iter().map(|i| i.option).collect(),
            }
        } else {
            let lang_id = if fg_lang_id != 0 { fg_lang_id } else { 0x0409 };
            let iso2 = locale_string(lang_id, LOCALE_SISO639LANGNAME2).to_uppercase();
            let ctry = locale_string(lang_id, LOCALE_SISO3166CTRYNAME).to_uppercase();
            let short_lang = if iso2.is_empty() { "ENG".into() } else { iso2 };
            let code = if ctry.is_empty() {
                short_lang.clone()
            } else {
                format!("{} • {}", short_lang, ctry)
            };
            KeyboardLayoutInfo {
                code,
                short_lang,
                sub_label: ctry,
                name: locale_string(lang_id, LOCALE_SLOCALIZEDLANGUAGENAME),
                lang_id,
                layout_count: 1,
                active_id: String::new(),
                layouts: Vec::new(),
            }
        }
    }
}

pub fn select_keyboard_layout_by_id(id: &str) -> KeyboardLayoutInfo {
    unsafe {
        let (items, _, _) = enumerate_profiles_internal();
        if let Some(target) = items.iter().find(|i| i.option.id == id) {
            let (fg_hwnd, focus_hwnd, _) = get_focused_keyboard_target();
            if !fg_hwnd.0.is_null() && IsWindow(Some(fg_hwnd)).as_bool() {
                let _ = SetForegroundWindow(fg_hwnd);
                std::thread::sleep(std::time::Duration::from_millis(20));
            }

            let com_ok = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
            let mut switched = false;
            if let Ok(profiles_iface) =
                CoCreateInstance::<_, ITfInputProcessorProfiles>(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_ALL)
            {
                if let Ok(mgr) = profiles_iface.cast::<ITfInputProcessorProfileMgr>() {
                    if mgr
                        .ActivateProfile(
                            target.profile_type,
                            target.option.lang_id,
                            &target.clsid,
                            &target.guid_profile,
                            target.hkl,
                            TF_IPPMF_FORSESSION | TF_IPPMF_FORPROCESS,
                        )
                        .is_ok()
                        || mgr
                            .ActivateProfile(
                                target.profile_type,
                                target.option.lang_id,
                                &target.clsid,
                                &target.guid_profile,
                                target.hkl,
                                TF_IPPMF_FORSESSION,
                            )
                            .is_ok()
                    {
                        switched = true;
                    }
                }
            }

            if !target.hkl.0.is_null() {
                let _ = ActivateKeyboardLayout(target.hkl, KLF_ACTIVATE);
                if !focus_hwnd.0.is_null() && IsWindow(Some(focus_hwnd)).as_bool() {
                    let _ = PostMessageW(
                        Some(focus_hwnd),
                        WM_INPUTLANGCHANGEREQUEST,
                        windows::Win32::Foundation::WPARAM(0),
                        windows::Win32::Foundation::LPARAM(target.hkl.0 as isize),
                    );
                }
                if !fg_hwnd.0.is_null() && fg_hwnd != focus_hwnd && IsWindow(Some(fg_hwnd)).as_bool() {
                    let _ = PostMessageW(
                        Some(fg_hwnd),
                        WM_INPUTLANGCHANGEREQUEST,
                        windows::Win32::Foundation::WPARAM(0),
                        windows::Win32::Foundation::LPARAM(target.hkl.0 as isize),
                    );
                }
                if fg_hwnd.0.is_null() {
                    let _ = SendMessageTimeoutW(
                        HWND_BROADCAST,
                        WM_INPUTLANGCHANGEREQUEST,
                        windows::Win32::Foundation::WPARAM(0),
                        windows::Win32::Foundation::LPARAM(target.hkl.0 as isize),
                        SMTO_ABORTIFHUNG,
                        150,
                        None,
                    );
                }
            }

            if !switched && target.profile_type == TF_PROFILETYPE_INPUTPROCESSOR {
                crate::commands::send_win_chord(windows::Win32::UI::Input::KeyboardAndMouse::VK_SPACE);
            }

            if com_ok {
                CoUninitialize();
            }

            if !fg_hwnd.0.is_null() && IsWindow(Some(fg_hwnd)).as_bool() {
                let _ = SetForegroundWindow(fg_hwnd);
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(65));
        get_keyboard_layout_info()
    }
}

pub fn toggle_next_keyboard_layout() -> KeyboardLayoutInfo {
    unsafe {
        let (items, _, _) = enumerate_profiles_internal();
        if items.len() > 1 {
            let cur_idx = items.iter().position(|i| i.option.is_active).unwrap_or(0);
            let next_id = items[(cur_idx + 1) % items.len()].option.id.clone();
            return select_keyboard_layout_by_id(&next_id);
        }
        get_keyboard_layout_info()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn print_live_keyboard_layouts() {
        let info = get_keyboard_layout_info();
        println!("ACTIVE CODE: {} | NAME: {} | LANG: {:#06X}", info.code, info.name, info.lang_id);
        for l in &info.layouts {
            println!(
                "  [{}] id={} | short={} | sub={} | code={} | name={} | layout={} | hkl={:#X} | ime={}",
                if l.is_active { "*" } else { " " },
                l.id,
                l.short_lang,
                l.sub_label,
                l.code,
                l.name,
                l.layout_name,
                l.hkl,
                l.is_ime
            );
        }
        assert!(info.layout_count >= 1);
    }
}
