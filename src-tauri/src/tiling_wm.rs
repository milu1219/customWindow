use std::collections::HashSet;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicIsize, AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::AppHandle;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmGetColorizationColor, DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetMonitorInfoW, MonitorFromWindow,
    SelectObject, AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION,
    DIB_RGB_COLORS, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, GetClassNameW,
    GetForegroundWindow, GetMessageW, GetWindow, GetWindowLongW, GetWindowRect,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, IsZoomed, PostThreadMessageW,
    RegisterClassW, SetWindowPos, ShowWindow, TranslateMessage, UpdateLayeredWindow,
    EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_SHOW,
    EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART,
    EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MOVESIZESTART, GWL_EXSTYLE, GWL_STYLE, GW_HWNDPREV,
    GW_OWNER, HWND_TOP, HWND_TOPMOST, MSG, OBJID_WINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_RESTORE, ULW_ALPHA, WINEVENT_OUTOFCONTEXT,
    WINEVENT_SKIPOWNPROCESS, WM_APP, WM_QUIT, WNDCLASSW, WS_CAPTION, WS_EX_LAYERED, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_MAXIMIZEBOX, WS_POPUP, WS_THICKFRAME,
};

const WM_WM_RELOAD: u32 = WM_APP + 10;
const WM_WM_TILE_NOW: u32 = WM_APP + 11;
const WM_WM_UPDATE_GLOW: u32 = WM_APP + 12;

#[derive(Clone, Debug)]
struct WmConfig {
    enabled: bool,
    glow_enabled: bool,
    glow_thickness: f32,
    glow_intensity: f32,
    glow_color: [u8; 3],
    tiling_enabled: bool,
    inner_gap: i32,
    outer_margin: i32,
}

impl Default for WmConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            glow_enabled: true,
            glow_thickness: 2.0,
            glow_intensity: 0.65,
            glow_color: [59, 130, 246],
            tiling_enabled: false,
            inner_gap: 10,
            outer_margin: 10,
        }
    }
}

static CONFIG: Mutex<Option<WmConfig>> = Mutex::new(None);
static RUNNING: AtomicBool = AtomicBool::new(false);
static WORKER_TID: AtomicU32 = AtomicU32::new(0);
static IN_MOVESIZE: AtomicBool = AtomicBool::new(false);
static TILING_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static LAST_TILE_MS: AtomicI64 = AtomicI64::new(0);
static GLOW_HWND_RAW: AtomicIsize = AtomicIsize::new(0);
static LAST_GLOW_TARGET: AtomicIsize = AtomicIsize::new(0);
static LAST_GLOW_SIG: Mutex<Option<(RECT, u32, [u8; 3], f32, f32)>> = Mutex::new(None);
static LAST_LAYOUT_COUNT: AtomicU32 = AtomicU32::new(0);

fn parse_hex_rgb(raw: &str) -> Option<[u8; 3]> {
    let s = raw.trim().trim_start_matches('#');
    if s.len() == 6 {
        let r = u8::from_str_radix(&s[0..2], 16).ok()?;
        let g = u8::from_str_radix(&s[2..4], 16).ok()?;
        let b = u8::from_str_radix(&s[4..6], 16).ok()?;
        return Some([r, g, b]);
    }
    None
}

fn system_accent_rgb() -> [u8; 3] {
    unsafe {
        let mut color = 0u32;
        let mut opaque = windows::core::BOOL(0);
        if DwmGetColorizationColor(&mut color, &mut opaque).is_ok() {
            let r = ((color >> 16) & 0xff) as u8;
            let g = ((color >> 8) & 0xff) as u8;
            let b = (color & 0xff) as u8;
            return [r, g, b];
        }
    }
    [59, 130, 246]
}

fn resolve_accent_rgb(app: &AppHandle) -> [u8; 3] {
    let accent_mode = crate::utils::get_setting_str(app, "nectar-theme-accent").unwrap_or_default();
    if accent_mode == "custom" {
        if let Some(hex) = crate::utils::get_setting_str(app, "nectar-theme-accent-color")
            .and_then(|s| parse_hex_rgb(&s))
        {
            return hex;
        }
    }
    if let Some(hex) = parse_hex_rgb(&accent_mode) {
        return hex;
    }
    if let Some(hex) = crate::utils::get_setting_str(app, "nectar-theme-accent-color")
        .and_then(|s| parse_hex_rgb(&s))
    {
        if accent_mode != "system" && accent_mode != "mono" && !accent_mode.is_empty() {
            return hex;
        }
    }
    system_accent_rgb()
}

fn read_config(app: &AppHandle) -> WmConfig {
    let get = |k: &str| crate::utils::get_setting_str(app, k);
    let enabled = get("nectar-wm-enabled").as_deref() == Some("true");
    let glow_enabled = get("nectar-wm-glow-enabled").as_deref() != Some("false");
    let glow_thickness = get("nectar-wm-glow-thickness")
        .and_then(|v| v.parse::<f32>().ok())
        .unwrap_or(2.0)
        .clamp(1.0, 4.0);
    let glow_intensity = (get("nectar-wm-glow-intensity")
        .and_then(|v| v.parse::<f32>().ok())
        .unwrap_or(65.0)
        .clamp(0.0, 100.0))
        / 100.0;
    let color_mode = get("nectar-wm-glow-color-mode").unwrap_or_else(|| "accent".to_string());
    let glow_color = if color_mode == "custom" {
        get("nectar-wm-glow-color")
            .and_then(|s| parse_hex_rgb(&s))
            .unwrap_or_else(|| resolve_accent_rgb(app))
    } else {
        resolve_accent_rgb(app)
    };
    let tiling_enabled = get("nectar-wm-tiling-enabled").as_deref() == Some("true");
    let inner_gap = get("nectar-wm-inner-gap")
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(10)
        .clamp(4, 24);
    let outer_margin = get("nectar-wm-outer-margin")
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(10)
        .clamp(4, 24);

    WmConfig {
        enabled,
        glow_enabled,
        glow_thickness,
        glow_intensity,
        glow_color,
        tiling_enabled,
        inner_gap,
        outer_margin,
    }
}

fn current_config() -> WmConfig {
    CONFIG
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_default()
}

pub fn init(app: AppHandle) {
    let cfg = read_config(&app);
    if let Ok(mut g) = CONFIG.lock() {
        *g = Some(cfg.clone());
    }
    if cfg.enabled {
        ensure_started();
    }
}

pub fn reload_config(app: &AppHandle) {
    let cfg = read_config(app);
    let was_enabled = current_config().enabled;
    if let Ok(mut g) = CONFIG.lock() {
        *g = Some(cfg.clone());
    }
    if !cfg.enabled {
        stop_worker();
        return;
    }
    if !was_enabled || !RUNNING.load(Ordering::Relaxed) {
        ensure_started();
    } else {
        let tid = WORKER_TID.load(Ordering::Relaxed);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_WM_RELOAD, WPARAM(0), LPARAM(0));
            }
        }
    }
}

pub fn tile_now(app: &AppHandle) {
    let cfg = read_config(app);
    if let Ok(mut g) = CONFIG.lock() {
        *g = Some(cfg.clone());
    }
    if !cfg.enabled {
        return;
    }
    if !RUNNING.load(Ordering::Relaxed) {
        ensure_started();
    }
    let tid = WORKER_TID.load(Ordering::Relaxed);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_WM_TILE_NOW, WPARAM(0), LPARAM(0));
        }
    } else {
        tile_all_monitors(&cfg);
    }
}

pub fn shutdown() {
    if let Ok(mut g) = CONFIG.lock() {
        if let Some(ref mut cfg) = *g {
            cfg.enabled = false;
        }
    }
    stop_worker();
}

fn ensure_started() {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| unsafe { wm_thread_main() });
}

fn stop_worker() {
    let tid = WORKER_TID.load(Ordering::Relaxed);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

unsafe fn wm_thread_main() {
    let tid = GetCurrentThreadId();
    WORKER_TID.store(tid, Ordering::SeqCst);

    let glow_hwnd = create_glow_window();
    if let Some(h) = glow_hwnd {
        GLOW_HWND_RAW.store(h.0 as isize, Ordering::SeqCst);
    }

    let hooks: Vec<HWINEVENTHOOK> = vec![
        SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            None,
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        ),
        SetWinEventHook(
            EVENT_SYSTEM_MOVESIZESTART,
            EVENT_SYSTEM_MOVESIZEEND,
            None,
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        ),
        SetWinEventHook(
            EVENT_SYSTEM_MINIMIZESTART,
            EVENT_SYSTEM_MINIMIZEEND,
            None,
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        ),
        SetWinEventHook(
            EVENT_OBJECT_SHOW,
            EVENT_OBJECT_HIDE,
            None,
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        ),
        SetWinEventHook(
            EVENT_OBJECT_LOCATIONCHANGE,
            EVENT_OBJECT_LOCATIONCHANGE,
            None,
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        ),
    ];

    let cfg = current_config();
    if cfg.tiling_enabled {
        tile_all_monitors(&cfg);
    }
    if cfg.glow_enabled {
        update_glow_overlay(GetForegroundWindow(), &cfg, true);
    }

    let mut msg = MSG::default();
    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
        match msg.message {
            WM_WM_RELOAD => {
                let c = current_config();
                if !c.enabled {
                    break;
                }
                if !c.glow_enabled {
                    hide_glow_overlay();
                } else {
                    update_glow_overlay(GetForegroundWindow(), &c, true);
                }
                if c.tiling_enabled {
                    tile_all_monitors(&c);
                }
            }
            WM_WM_TILE_NOW => {
                let c = current_config();
                if c.enabled && c.tiling_enabled {
                    tile_all_monitors(&c);
                    if c.glow_enabled {
                        update_glow_overlay(GetForegroundWindow(), &c, true);
                    }
                }
            }
            WM_WM_UPDATE_GLOW => {
                let c = current_config();
                if c.enabled && c.glow_enabled {
                    update_glow_overlay(GetForegroundWindow(), &c, false);
                }
            }
            _ => {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    for hook in hooks {
        if !hook.is_invalid() {
            let _ = UnhookWinEvent(hook);
        }
    }
    let raw = GLOW_HWND_RAW.swap(0, Ordering::SeqCst);
    if raw != 0 {
        let _ = DestroyWindow(HWND(raw as *mut c_void));
    }
    LAST_GLOW_TARGET.store(0, Ordering::Relaxed);
    if let Ok(mut g) = LAST_GLOW_SIG.lock() {
        *g = None;
    }
    WORKER_TID.store(0, Ordering::SeqCst);
    RUNNING.store(false, Ordering::SeqCst);
}

unsafe extern "system" fn win_event_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    _id_child: i32,
    _thread: u32,
    _time: u32,
) {
    if crate::state::SHUTTING_DOWN.load(Ordering::Relaxed) {
        return;
    }
    let cfg = current_config();
    if !cfg.enabled {
        return;
    }
    if id_object != OBJID_WINDOW.0 || hwnd.is_invalid() {
        return;
    }

    match event {
        EVENT_SYSTEM_MOVESIZESTART => {
            IN_MOVESIZE.store(true, Ordering::Relaxed);
            if cfg.glow_enabled {
                update_glow_overlay(hwnd, &cfg, false);
            }
        }
        EVENT_SYSTEM_MOVESIZEEND => {
            IN_MOVESIZE.store(false, Ordering::Relaxed);
            if cfg.glow_enabled {
                update_glow_overlay(GetForegroundWindow(), &cfg, true);
            }
        }
        EVENT_SYSTEM_FOREGROUND => {
            if cfg.glow_enabled {
                update_glow_overlay(hwnd, &cfg, true);
            }
        }
        EVENT_OBJECT_LOCATIONCHANGE => {
            if cfg.glow_enabled {
                let target = HWND(LAST_GLOW_TARGET.load(Ordering::Relaxed) as *mut c_void);
                let fg = GetForegroundWindow();
                if hwnd == fg || hwnd == target {
                    update_glow_overlay(fg, &cfg, false);
                }
            }
        }
        EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND => {
            if cfg.tiling_enabled && !IN_MOVESIZE.load(Ordering::Relaxed) && !TILING_IN_PROGRESS.load(Ordering::Relaxed) {
                tile_all_monitors(&cfg);
            }
            if cfg.glow_enabled {
                update_glow_overlay(GetForegroundWindow(), &cfg, true);
            }
        }
        EVENT_OBJECT_SHOW | EVENT_OBJECT_HIDE | EVENT_OBJECT_DESTROY => {
            if cfg.tiling_enabled
                && !IN_MOVESIZE.load(Ordering::Relaxed)
                && !TILING_IN_PROGRESS.load(Ordering::Relaxed)
            {
                let t = now_ms();
                if t - LAST_TILE_MS.load(Ordering::Relaxed) >= 180 {
                    LAST_TILE_MS.store(t, Ordering::Relaxed);
                    tile_all_monitors(&cfg);
                    if cfg.glow_enabled {
                        update_glow_overlay(GetForegroundWindow(), &cfg, true);
                    }
                }
            }
        }
        _ => {}
    }
}

unsafe extern "system" fn glow_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

unsafe fn create_glow_window() -> Option<HWND> {
    let class_name = w!("NectarActiveGlowOverlay");
    let hinst = GetModuleHandleW(None).unwrap_or_default();
    let wc = WNDCLASSW {
        lpfnWndProc: Some(glow_wnd_proc),
        hInstance: hinst.into(),
        lpszClassName: class_name,
        ..Default::default()
    };
    RegisterClassW(&wc);

    let ex_style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
    let hwnd = CreateWindowExW(
        ex_style,
        class_name,
        PCWSTR::null(),
        WS_POPUP,
        0,
        0,
        1,
        1,
        None,
        None,
        Some(hinst.into()),
        None,
    )
    .ok()?;
    Some(hwnd)
}

unsafe fn hide_glow_overlay() {
    let raw = GLOW_HWND_RAW.load(Ordering::Relaxed);
    if raw != 0 {
        let glow_hwnd = HWND(raw as *mut c_void);
        let _ = ShowWindow(glow_hwnd, SW_HIDE);
        LAST_GLOW_TARGET.store(0, Ordering::Relaxed);
    }
}

unsafe fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut _ as *mut _, 4).is_ok()
        && cloaked != 0
}

unsafe fn extended_frame_rect(hwnd: HWND) -> Option<RECT> {
    let mut r = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        &mut r as *mut _ as *mut _,
        std::mem::size_of::<RECT>() as u32,
    )
    .is_ok()
    {
        return Some(r);
    }
    GetWindowRect(hwnd, &mut r).ok().map(|_| r)
}

unsafe fn window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 96];
    let len = GetClassNameW(hwnd, &mut buf).max(0) as usize;
    String::from_utf16_lossy(&buf[..len])
}

unsafe fn is_eligible_for_glow(hwnd: HWND, own_pid: u32) -> bool {
    if hwnd.is_invalid() || !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return false;
    }
    if hwnd.0 as isize == GLOW_HWND_RAW.load(Ordering::Relaxed) {
        return false;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == own_pid {
        // Skip Nectar notch/status bar/dock/overlay windows
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if ex & (WS_EX_TOPMOST.0 | WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) != 0 {
            return false;
        }
    }
    if is_cloaked(hwnd) {
        return false;
    }
    let cls = window_class_name(hwnd);
    if matches!(
        cls.as_str(),
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "Windows.UI.Core.CoreWindow"
            | "MultitaskingViewFrame"
            | "XamlExplorerHostWindow"
    ) {
        return false;
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if ex & (WS_EX_TOOLWINDOW.0 | WS_EX_TRANSPARENT.0) != 0 {
        return false;
    }
    let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
    if (style & WS_POPUP.0) != 0 && (style & WS_CAPTION.0) == 0 {
        return false;
    }
    if let Some(r) = extended_frame_rect(hwnd) {
        if r.right - r.left < 80 || r.bottom - r.top < 80 {
            return false;
        }
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let mon = mi.rcMonitor;
            if r.left <= mon.left && r.top <= mon.top && r.right >= mon.right && r.bottom >= mon.bottom {
                // Fullscreen exclusive/borderless media: hide glow border
                return false;
            }
        }
        return true;
    }
    false
}

unsafe fn update_glow_overlay(fg: HWND, cfg: &WmConfig, force_redraw: bool) {
    let raw = GLOW_HWND_RAW.load(Ordering::Relaxed);
    if raw == 0 || !cfg.glow_enabled || !cfg.enabled {
        return;
    }
    let glow_hwnd = HWND(raw as *mut c_void);
    let own_pid = std::process::id();

    if !is_eligible_for_glow(fg, own_pid) {
        hide_glow_overlay();
        return;
    }

    let Some(bounds) = extended_frame_rect(fg) else {
        hide_glow_overlay();
        return;
    };

    let dpi = GetDpiForWindow(fg);
    let scale = if dpi > 0 { dpi as f32 / 96.0 } else { 1.0 };
    let pad = (12.0 * scale).round() as i32;
    let total_w = (bounds.right - bounds.left) + pad * 2;
    let total_h = (bounds.bottom - bounds.top) + pad * 2;
    if total_w <= pad * 2 || total_h <= pad * 2 {
        hide_glow_overlay();
        return;
    }

    let sig = (
        bounds,
        dpi,
        cfg.glow_color,
        cfg.glow_thickness,
        cfg.glow_intensity,
    );
    let same_bitmap = if !force_redraw {
        LAST_GLOW_SIG
            .lock()
            .ok()
            .is_some_and(|g| g.as_ref().is_some_and(|prev| {
                (prev.0.right - prev.0.left) == (bounds.right - bounds.left)
                    && (prev.0.bottom - prev.0.top) == (bounds.bottom - bounds.top)
                    && prev.1 == dpi
                    && prev.2 == cfg.glow_color
                    && (prev.3 - cfg.glow_thickness).abs() < 0.01
                    && (prev.4 - cfg.glow_intensity).abs() < 0.01
            }))
    } else {
        false
    };

    if !same_bitmap {
        render_glow_dib(glow_hwnd, total_w, total_h, pad as f32, scale, cfg, bounds.left - pad, bounds.top - pad);
        if let Ok(mut g) = LAST_GLOW_SIG.lock() {
            *g = Some(sig);
        }
    } else {
        let _ = SetWindowPos(
            glow_hwnd,
            None,
            bounds.left - pad,
            bounds.top - pad,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }

    // Keep glow right above the target window (or at top of normal z-order), never above Nectar topmost bars
    let fg_ex = GetWindowLongW(fg, GWL_EXSTYLE) as u32;
    let insert_after = if (fg_ex & WS_EX_TOPMOST.0) != 0 {
        HWND_TOPMOST
    } else {
        let prev = GetWindow(fg, GW_HWNDPREV).unwrap_or_default();
        if !prev.is_invalid() && prev != glow_hwnd {
            prev
        } else {
            HWND_TOP
        }
    };
    let _ = SetWindowPos(
        glow_hwnd,
        Some(insert_after),
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
    );
    LAST_GLOW_TARGET.store(fg.0 as isize, Ordering::Relaxed);
}

#[inline]
fn signed_dist_rounded_rect(px: f32, py: f32, left: f32, top: f32, right: f32, bottom: f32, r: f32) -> f32 {
    let cx = (left + right) * 0.5;
    let cy = (top + bottom) * 0.5;
    let hx = ((right - left) * 0.5 - r).max(0.0);
    let hy = ((bottom - top) * 0.5 - r).max(0.0);
    let dx = (px - cx).abs() - hx;
    let dy = (py - cy).abs() - hy;
    let ox = dx.max(0.0);
    let oy = dy.max(0.0);
    (ox * ox + oy * oy).sqrt() + dx.max(dy).min(0.0) - r
}

unsafe fn render_glow_dib(
    glow_hwnd: HWND,
    width: i32,
    height: i32,
    pad: f32,
    scale: f32,
    cfg: &WmConfig,
    x: i32,
    y: i32,
) {
    let hdc_screen = CreateCompatibleDC(None);
    if hdc_screen.is_invalid() {
        return;
    }

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bits: *mut c_void = std::ptr::null_mut();
    let Ok(hbmp) = CreateDIBSection(Some(hdc_screen), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else {
        let _ = DeleteDC(hdc_screen);
        return;
    };
    if bits.is_null() {
        let _ = DeleteObject(hbmp.into());
        let _ = DeleteDC(hdc_screen);
        return;
    }

    let old_bmp = SelectObject(hdc_screen, hbmp.into());
    let pixels = std::slice::from_raw_parts_mut(bits as *mut u32, (width * height) as usize);

    let [cr, cg, cb] = cfg.glow_color;
    let thick = cfg.glow_thickness * scale;
    let glow_radius = (3.0 + cfg.glow_intensity * 9.0) * scale;
    let glow_alpha_peak = cfg.glow_intensity * 0.78;
    let corner_r = 9.0 * scale;

    let left = pad;
    let top = pad;
    let right = width as f32 - pad;
    let bottom = height as f32 - pad;
    let inner_limit = -0.5f32;
    let pad_i = (pad.ceil() as i32 + 2).min(width / 2).min(height / 2);

    pixels.fill(0);

    // Only shade pixels near the frame band (outer padding + thin inner edge) to stay ultra fast
    for py_i in 0..height {
        let in_y_band = py_i < pad_i || py_i >= height - pad_i;
        let row_off = (py_i * width) as usize;
        let py = py_i as f32 + 0.5;
        for px_i in 0..width {
            if !in_y_band && px_i >= pad_i && px_i < width - pad_i {
                continue;
            }
            let px = px_i as f32 + 0.5;
            let sd = signed_dist_rounded_rect(px, py, left, top, right, bottom, corner_r);
            if sd < inner_limit || sd > thick + glow_radius {
                continue;
            }
            let border_cov = if sd >= 0.0 && sd <= thick {
                1.0 - (sd - (thick - 0.8)).max(0.0).min(1.0) * 0.35
            } else if sd < 0.0 {
                (1.0 + sd).clamp(0.0, 1.0)
            } else {
                0.0
            };

            let outer_d = (sd - thick * 0.5).max(0.0);
            let bloom = if glow_radius > 0.5 && cfg.glow_intensity > 0.01 {
                let norm = (outer_d / glow_radius).clamp(0.0, 1.0);
                let falloff = 1.0 - norm;
                falloff * falloff * glow_alpha_peak
            } else {
                0.0
            };

            let alpha = (border_cov * 0.96).max(bloom).clamp(0.0, 1.0);
            if alpha <= 0.002 {
                continue;
            }
            // Slightly brighter core on crisp border line
            let boost = if border_cov > 0.5 { 1.08 } else { 1.0 };
            let r_u8 = ((cr as f32 * boost).min(255.0) * alpha).round() as u32;
            let g_u8 = ((cg as f32 * boost).min(255.0) * alpha).round() as u32;
            let b_u8 = ((cb as f32 * boost).min(255.0) * alpha).round() as u32;
            let a_u8 = (alpha * 255.0).round() as u32;
            pixels[row_off + px_i as usize] = (a_u8 << 24) | (r_u8 << 16) | (g_u8 << 8) | b_u8;
        }
    }

    let pt_dst = POINT { x, y };
    let size = SIZE { cx: width, cy: height };
    let pt_src = POINT { x: 0, y: 0 };
    let blend = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: 255,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };

    let _ = UpdateLayeredWindow(
        glow_hwnd,
        None,
        Some(&pt_dst),
        Some(&size),
        Some(hdc_screen),
        Some(&pt_src),
        COLORREF(0),
        Some(&blend),
        ULW_ALPHA,
    );

    SelectObject(hdc_screen, old_bmp);
    let _ = DeleteObject(hbmp.into());
    let _ = DeleteDC(hdc_screen);
}

struct TileCandidate {
    hwnd: HWND,
    monitor_key: isize,
    work_rect: RECT,
    dpi: u32,
}

unsafe fn is_tileable_window(hwnd: HWND, own_pid: u32) -> bool {
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return false;
    }
    if hwnd.0 as isize == GLOW_HWND_RAW.load(Ordering::Relaxed) {
        return false;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == own_pid {
        return false;
    }
    if is_cloaked(hwnd) {
        return false;
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0 | WS_EX_TRANSPARENT.0 | WS_EX_TOPMOST.0) != 0 {
        return false;
    }
    if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
        if !owner.is_invalid() {
            return false;
        }
    }
    let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
    // Must be resizable or maximizable app window with caption, never borderless popup dialogs
    if (style & WS_CAPTION.0) == 0 {
        return false;
    }
    if (style & WS_THICKFRAME.0) == 0 && (style & WS_MAXIMIZEBOX.0) == 0 {
        return false;
    }
    if (style & WS_POPUP.0) != 0 && (style & WS_THICKFRAME.0) == 0 {
        return false;
    }
    let cls = window_class_name(hwnd);
    if matches!(
        cls.as_str(),
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "Windows.UI.Core.CoreWindow"
            | "MultitaskingViewFrame"
            | "XamlExplorerHostWindow"
            | "#32770"
    ) {
        return false;
    }
    if let Some(ext) = extended_frame_rect(hwnd) {
        if ext.right - ext.left < 160 || ext.bottom - ext.top < 120 {
            return false;
        }
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let mon = mi.rcMonitor;
            // Leave fullscreen games / videos untouched
            if ext.left <= mon.left && ext.top <= mon.top && ext.right >= mon.right && ext.bottom >= mon.bottom {
                return false;
            }
            return true;
        }
    }
    false
}

struct EnumTileCtx {
    own_pid: u32,
    items: Vec<TileCandidate>,
}

unsafe extern "system" fn enum_tile_proc(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumTileCtx);
    if is_tileable_window(hwnd, ctx.own_pid) {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let dpi = GetDpiForWindow(hwnd);
            ctx.items.push(TileCandidate {
                hwnd,
                monitor_key: hmon.0 as isize,
                work_rect: mi.rcWork,
                dpi: if dpi > 0 { dpi } else { 96 },
            });
        }
    }
    true.into()
}

unsafe fn set_extended_window_rect(hwnd: HWND, target: RECT) {
    if IsZoomed(hwnd).as_bool() {
        let _ = ShowWindow(hwnd, SW_RESTORE);
    }
    let mut win_rect = RECT::default();
    if GetWindowRect(hwnd, &mut win_rect).is_err() {
        return;
    }
    let ext = extended_frame_rect(hwnd).unwrap_or(win_rect);

    if (ext.left - target.left).abs() <= 2
        && (ext.top - target.top).abs() <= 2
        && (ext.right - target.right).abs() <= 2
        && (ext.bottom - target.bottom).abs() <= 2
    {
        return;
    }

    let pad_left = (ext.left - win_rect.left).clamp(0, 24);
    let pad_top = (ext.top - win_rect.top).clamp(0, 24);
    let pad_right = (win_rect.right - ext.right).clamp(0, 24);
    let pad_bottom = (win_rect.bottom - ext.bottom).clamp(0, 24);

    let x = target.left - pad_left;
    let y = target.top - pad_top;
    let w = (target.right - target.left) + pad_left + pad_right;
    let h = (target.bottom - target.top) + pad_top + pad_bottom;

    let _ = SetWindowPos(
        hwnd,
        None,
        x,
        y,
        w.max(160),
        h.max(120),
        SWP_NOZORDER | SWP_NOACTIVATE,
    );
}

fn tile_all_monitors(cfg: &WmConfig) {
    if !cfg.enabled || !cfg.tiling_enabled {
        return;
    }
    if TILING_IN_PROGRESS.swap(true, Ordering::SeqCst) {
        return;
    }

    unsafe {
        let mut ctx = EnumTileCtx {
            own_pid: std::process::id(),
            items: Vec::new(),
        };
        let _ = EnumWindows(Some(enum_tile_proc), LPARAM(&mut ctx as *mut _ as isize));

        LAST_LAYOUT_COUNT.store(ctx.items.len() as u32, Ordering::Relaxed);

        let mut seen_monitors = HashSet::new();
        let monitor_keys: Vec<isize> = ctx
            .items
            .iter()
            .filter_map(|c| seen_monitors.insert(c.monitor_key).then_some(c.monitor_key))
            .collect();

        for mkey in monitor_keys {
            let group: Vec<&TileCandidate> = ctx.items.iter().filter(|c| c.monitor_key == mkey).collect();
            let count = group.len();
            if count == 0 {
                continue;
            }
            let work = group[0].work_rect;
            let scale = group[0].dpi as f32 / 96.0;
            let inner = ((cfg.inner_gap as f32) * scale).round() as i32;
            let outer = ((cfg.outer_margin as f32) * scale).round() as i32;

            let x0 = work.left + outer;
            let y0 = work.top + outer;
            let total_w = (work.right - work.left - outer * 2).max(200);
            let total_h = (work.bottom - work.top - outer * 2).max(150);

            if count == 1 {
                let target = RECT {
                    left: x0,
                    top: y0,
                    right: x0 + total_w,
                    bottom: y0 + total_h,
                };
                set_extended_window_rect(group[0].hwnd, target);
            } else {
                let master_w = ((total_w - inner) * 55 / 100).max(160);
                let stack_w = (total_w - inner - master_w).max(160);
                let stack_x = x0 + master_w + inner;

                let master_rect = RECT {
                    left: x0,
                    top: y0,
                    right: x0 + master_w,
                    bottom: y0 + total_h,
                };
                set_extended_window_rect(group[0].hwnd, master_rect);

                let stack_n = (count - 1) as i32;
                let total_stack_gaps = inner * (stack_n - 1);
                let cell_h = ((total_h - total_stack_gaps) / stack_n).max(100);

                for (idx, item) in group.iter().skip(1).enumerate() {
                    let top = y0 + (idx as i32) * (cell_h + inner);
                    let bottom = if idx as i32 == stack_n - 1 {
                        y0 + total_h
                    } else {
                        top + cell_h
                    };
                    let target = RECT {
                        left: stack_x,
                        top,
                        right: stack_x + stack_w,
                        bottom,
                    };
                    set_extended_window_rect(item.hwnd, target);
                }
            }
        }
    }

    TILING_IN_PROGRESS.store(false, Ordering::SeqCst);
}
