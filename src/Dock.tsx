import { useState, useEffect, useLayoutEffect, useMemo, useRef, memo } from 'react';
import { motion, AnimatePresence, Reorder } from 'framer-motion';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import './Dock.css';
import './surfaces.css';
import { SurfaceShape } from "./components/SurfaceShape";
import { initTheme } from './theme';
import { useSettingsSync } from './hooks/useSettingsSync';
import { useT } from './i18n';
import { setVisibleInterval } from "./hooks/visibleInterval";

interface AppInfo {
  name: string;
  path: string;
  icon: string | null;
  is_running: boolean;
  is_pinned?: boolean;
  hwnd?: number;
  executable?: string;
  all_hwnds?: [number, string][];
  args?: string;
  aumid?: string;
  is_focused?: boolean;
}

interface JumpListItem {
  title: string;
  subtitle?: string | null;
  target_path: string;
  arguments?: string | null;
  working_dir?: string | null;
  aumid?: string | null;
  item_type: 'folder' | 'file' | 'task' | string;
  icon?: string | null;
}

interface JumpListGroup {
  title: string;
  kind: string;
  items: JumpListItem[];
}

interface JumpListResponse {
  groups: JumpListGroup[];
  is_end_task_allowed: boolean;
}

// Browser hosts (Edge/Chrome/Brave/ApplicationFrameHost) run every PWA/UWP window, so the
// active list splits distinct PWAs/UWPs while keeping plain browser windows grouped together.
const HOST_PROCESSES = ['msedge.exe', 'chrome.exe', 'brave.exe', 'applicationframehost.exe'];
export function isBrowserHost(path: string) {
  const p = path.toLowerCase();
  return HOST_PROCESSES.some(host => p.includes(host));
}

const stripAppsFolder = (p: string) =>
  p.trim().toLowerCase().replace(/\\/g, '/').replace(/^shell:appsfolder\//, '');

const pwaAppIdOf = (args?: string, aumid?: string): string | null => {
  if (args) {
    const m = args.match(/--app-id=([^\s"']+)/i);
    if (m?.[1]) return m[1].toLowerCase();
  }
  if (aumid) {
    const low = aumid.toLowerCase();
    const crxIdx = low.indexOf('_crx_');
    if (crxIdx !== -1) return low.slice(crxIdx + 5).split('.')[0];
  }
  return null;
};

// Stable identity for a dock item.
export function appIdentity(p: string, executable?: string, name?: string, aumid?: string, args?: string) {
  if (!p) return "";
  const normalized = stripAppsFolder(p);
  const pwaId = pwaAppIdOf(args, aumid);
  if (pwaId) return `pwa:${pwaId}`;
  // Shell application ids (AUMIDs) and bare names are unique on their own.
  if (!normalized.includes('/')) return normalized;
  if (name && normalized.includes('applicationframehost.exe')) {
    return `${normalized}:${name.toLowerCase()}`;
  }
  if (executable) return `${normalized}:${executable.toLowerCase()}`;
  return normalized;
}

const itemKey = (app: AppInfo) => appIdentity(app.path, app.executable, app.name, app.aumid, app.args);

// Fuzzy identity: a running window and its installed or pinned entry can have different
// paths (exe, .lnk, AUMID), so exact keys miss.
export function isSameApp(a: AppInfo, b: AppInfo): boolean {
  if (!a.path || !b.path) return false;
  const normA = stripAppsFolder(a.path);
  const normB = stripAppsFolder(b.path);
  if (normA === normB) {
    const aPwa = pwaAppIdOf(a.args, a.aumid);
    const bPwa = pwaAppIdOf(b.args, b.aumid);
    if (aPwa || bPwa) return aPwa === bPwa;
    return true;
  }

  const aAumid = a.aumid ? stripAppsFolder(a.aumid) : '';
  const bAumid = b.aumid ? stripAppsFolder(b.aumid) : '';
  const aDistinct = aAumid.includes('!') || aAumid.includes('_crx_') || !!pwaAppIdOf(a.args, a.aumid);
  const bDistinct = bAumid.includes('!') || bAumid.includes('_crx_') || !!pwaAppIdOf(b.args, b.aumid);
  if (aDistinct || bDistinct) {
    if (aAumid && bAumid) return aAumid === bAumid;
    const aPwa = pwaAppIdOf(a.args, a.aumid);
    const bPwa = pwaAppIdOf(b.args, b.aumid);
    if (aPwa || bPwa) return !!aPwa && aPwa === bPwa;
    if ((normA.includes('!') && normB.includes('!')) || aAumid || bAumid) {
      return (aAumid || normA) === (bAumid || normB);
    }
    return false;
  }

  if (itemKey(a) === itemKey(b)) return true;

  // UWP Frame host entries without an AUMID match by identity/name only.
  if (normA.includes('applicationframehost.exe') || normB.includes('applicationframehost.exe')) {
    return false;
  }

  const aId = isIdentifier(a.path);
  const bId = isIdentifier(b.path);
  // Two opaque shell ids match only exactly (checked above).
  if (aId && bId) return false;
  if (aId !== bId) {
    // One side is an AUMID, the other a file path. AUMIDs contain the product name, so match
    // on overlapping display names plus the exe stem inside the id.
    const fileSide = aId ? b : a;
    const idLower = stripAppsFolder((aId ? a : b).path);
    const na = a.name.toLowerCase();
    const nb = b.name.toLowerCase();
    if (na !== nb && !na.includes(nb) && !nb.includes(na)) return false;
    const stem = (fileSide.executable?.toLowerCase() || fileOf(fileSide.path)).replace(
      /\.(exe|lnk)$/,
      ""
    );
    return stem.length >= 3 && idLower.includes(stem);
  }
  const normExe = (s: string) => (s.endsWith(".exe") ? s : `${s}.exe`);
  const aExe = a.executable?.toLowerCase() || fileOf(a.path);
  const bExe = b.executable?.toLowerCase() || fileOf(b.path);
  if (!aExe || !bExe) return false;
  return normExe(aExe) === normExe(bExe);
}

const fileOf = (p: string) =>
  (p.split("/").pop()?.split("\\").pop()?.toLowerCase() || "").replace(/\.lnk$/, "");

// AUMIDs identify one app. Two PWAs in the same browser must never match on the shared exe name.
const isIdentifier = (p: string) => {
  const s = stripAppsFolder(p);
  return !s.includes('/') && !s.includes('\\');
};

const isNectarWindow = (app: { name: string; path: string }) =>
  app.path.toLowerCase().includes('nectar.exe') || app.name.toLowerCase() === 'nectar';

const solidIconCache = new Map<string, boolean>();

function hasOpaqueCorners(img: HTMLImageElement): boolean {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, 16, 16);
    const data = ctx.getImageData(0, 0, 16, 16).data;
    return [[0, 0], [15, 0], [0, 15], [15, 15]].every(([x, y]) => data[(y * 16 + x) * 4 + 3] > 235);
  } catch {
    return false;
  }
}

function DockAppIcon({ src, alt, nectar }: { src: string | undefined; alt: string; nectar: boolean }) {
  const [solid, setSolid] = useState(() => (src ? solidIconCache.get(src) ?? false : false));
  return (
    <img
      src={src}
      alt={alt}
      className={nectar ? 'nectar-icon-img' : solid ? 'solid-icon' : ''}
      draggable={false}
      onLoad={(e) => {
        if (nectar || !src) return;
        if (!solidIconCache.has(src)) solidIconCache.set(src, hasOpaqueCorners(e.currentTarget));
        setSolid(solidIconCache.get(src) ?? false);
      }}
    />
  );
}

// Start button icon: a public asset, or the data URI of an uploaded icon ("custom:" prefix).
function resolveStartIcon(startIcon: string): string {
  if (startIcon === "windows") return "/windows.svg";
  if (startIcon.startsWith("custom:")) return startIcon.slice("custom:".length);
  return "/nectar.png";
}

// Stable module-level constants so object references never change between renders,
// preventing Framer Motion from re-triggering animations on every re-render.
const ITEM_ENTRY_TRANSITION = {
  opacity: { duration: 0.15, delay: 0.15 },
  scale: { type: 'spring' as const, stiffness: 400, damping: 25, delay: 0.15 }
};
const DOCK_SPRING = { type: "spring", stiffness: 250, damping: 28, mass: 0.8 } as const;
const ITEM_INITIAL = { opacity: 0, scale: 0 };
const ITEM_ANIMATE = { opacity: 1, scale: 1 };
const ITEM_EXIT = { opacity: 0, scale: 0 };
// Without an explicit transition framer-motion's default spring makes the hover lift bounce.
const ICON_SPRING = { type: "spring", stiffness: 500, damping: 38 } as const;
const ICON_VARIANTS = {
  idle: { y: 0, scale: 1, transition: ICON_SPRING },
  hover: { y: -5, scale: 1.1, transition: ICON_SPRING },
  drag: { y: -10, scale: 1.1, opacity: 0.8, transition: ICON_SPRING },
  tap: { scale: 0.95, transition: ICON_SPRING }
};

function WindowDots({ count, focused }: { count: number; focused?: boolean }) {
  return (
    <div className={`window-dots${count > 1 ? " multi" : ""}${focused ? " focused" : ""}`}>
      <div className="active-indicator" />
    </div>
  );
}

const tourDockAction = () => { emit('tour-dock-action').catch(() => {}); };

const Dock = memo(function Dock() {
  const t = useT();
  useEffect(() => {
    return initTheme({ backdrop: true });
  }, []);

  const [pinnedApps, setPinnedApps] = useState<AppInfo[]>([]);
  const [activeApps, setActiveApps] = useState<AppInfo[]>([]);
  const iconsRef = useRef<Record<string, string>>({});
  const [, setIconsTick] = useState(0); 
  const [dockMode, setDockMode] = useState(() => {
    const raw = localStorage.getItem("nectar-dock-mode") || "smart";
    if (raw === "auto-hide") return "smart";
    return raw;
  });
  const [hideDelay, setHideDelay] = useState(() => Number(localStorage.getItem("nectar-dock-hide-delay")) || 800);
  const [dockIconOnly, setDockIconOnly] = useState(() => localStorage.getItem("nectar-dock-icon-only") === "true");
  const [dockAdaptive, setDockAdaptive] = useState(() => localStorage.getItem("nectar-dock-adaptive") === "true");
  const [startIcon, setStartIcon] = useState(() => localStorage.getItem("nectar-start-icon") || "default");
  const [isMaximized, setIsMaximized] = useState(false);
  const [dockMixedReorder, setDockMixedReorder] = useState(() => localStorage.getItem("nectar-dock-mixed-reorder") === "true");
  const [mixedOrder, setMixedOrder] = useState<string[]>([]);
  const [isDockHovered, setIsDockHovered] = useState(false);
  const [isEdgeHovered, setIsEdgeHovered] = useState(false);
  const [isOverlapped, setIsOverlapped] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isShellSurfaceFocused, setIsShellSurfaceFocused] = useState(false);
  const [showAddPopup, setShowAddPopup] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number, y: number, app: AppInfo | null } | null>(null);
  const [contextMenuHeight, setContextMenuHeight] = useState(0);
  const [contextMenuWidth, setContextMenuWidth] = useState(0);
  const [activeSubmenu, setActiveSubmenu] = useState<string | null>(null);
  const [activeOrder, setActiveOrder] = useState<string[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [hoveredApp, setHoveredApp] = useState<string | null>(null);
  const [pressedApp, setPressedApp] = useState<string | null>(null);
  const [isReady, setIsReady] = useState(false);
  const [isImpacted, setIsImpacted] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [startupAnimating, setStartupAnimating] = useState(false);
  const [customIcons, setCustomIcons] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<string | null>(null);
  const iconPickerTargetRef = useRef<string | null>(null);
  const toastTimerRef = useRef<any>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const [popupBottom, setPopupBottom] = useState(56);
  const [scale, setScale] = useState(() => parseFloat(localStorage.getItem("nectar-scale") || "1.0"));
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const pinnedItemsRef = useRef<AppInfo[]>([]);
  const handleAppClickRef = useRef<(app: AppInfo) => void>(() => {});

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);



  // Measure the dock pill when the popup opens. The card tucks ~14px behind it,
  // so the seam stays fused even if the measurement is slightly off.
  useEffect(() => {
    if (showAddPopup) {
      const h = dockRef.current?.getBoundingClientRect().height ?? 0;
      if (h > 0) setPopupBottom(h / (scale || 1) - 14);
    }
  }, [showAddPopup, scale]);

  const isCurrentlyHovered = isDockHovered || isEdgeHovered;
  const [interactionState, setInteractionState] = useState<'active' | 'grace' | 'none'>('none');
  const [jumpList, setJumpList] = useState<JumpListResponse | null>(null);
  const jumpListSeqRef = useRef(0);
  const isAnyInteraction = isCurrentlyHovered || !!contextMenu || showAddPopup;

  useEffect(() => {
    if (isAnyInteraction) {
      setInteractionState('active');
    } else if (interactionState !== 'none') {
      setInteractionState('grace');
      const timer = setTimeout(() => setInteractionState('none'), hideDelay);
      return () => clearTimeout(timer);
    }
  }, [isAnyInteraction, hideDelay]);

  const isHidden = ((dockMode === 'smart' || dockMode === 'peek') && (isFullscreen || isShellSurfaceFocused)) ||
    (!startupAnimating && (
      (dockMode === 'smart' && isOverlapped && interactionState === 'none') ||
      (dockMode === 'peek' && interactionState === 'none')
    ));

  // Adaptive mode (fixed dock): stretch to a full-width taskbar while a window is maximized.
  const isAdaptive = dockAdaptive && dockMode === 'fixed' && isMaximized && isExpanded && !isHidden;
  // Nearly full width, 24px margin per side. Width is pre-scale, so (viewport - 48*scale) / scale.
  const adaptiveWidth = (viewportWidth - 48 * scale) / scale;

  useEffect(() => {
    let cleared = false;

    const checkVisibility = async (): Promise<boolean> => {
      try {
        const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        const visible = await getCurrentWebviewWindow().isVisible();
        if (visible) {
          setStartupAnimating(true);
          setIsReady(true);
          setTimeout(() => setIsImpacted(true), 280);
          setTimeout(() => setIsExpanded(true), 350);
          setTimeout(() => setStartupAnimating(false), 1500);
          return true;
        }
      } catch (_) {}
      return false;
    };

    // Keep polling until visible — no time cap, since the dock can be
    let attempts = 0;
    const interval = setInterval(async () => {
      if (cleared) return;
      attempts++;
      if (attempts > 25 && attempts % 5 !== 0) return;
      if (await checkVisibility()) {
        clearInterval(interval);
        cleared = true;
      }
    }, 200);

    // Also attempt immediately
    checkVisibility().then(ok => { if (ok) { clearInterval(interval); cleared = true; } });

    return () => { clearInterval(interval); cleared = true; };
  }, []);

  useEffect(() => {
    let lastSent = "";
    const updateRect = () => {
      if (dockRef.current) {
        const rect = dockRef.current.getBoundingClientRect();
        const next = {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
        const key = `${next.x},${next.y},${next.width},${next.height}`;
        if (key === lastSent) return;
        lastSent = key;
        invoke('update_dock_rect', { rect: next }).catch(() => { lastSent = ""; });
      }
    };

    updateRect();
    window.addEventListener('resize', updateRect);
    const observer = new ResizeObserver(updateRect);
    if (dockRef.current) observer.observe(dockRef.current);

    const poll = setVisibleInterval(updateRect, 500);

    return () => {
      window.removeEventListener('resize', updateRect);
      observer.disconnect();
      clearInterval(poll);
    };
  }, [isHidden, scale]);

  const refreshDockMode = () => {
    invoke<string>('get_dock_mode_for_window').then(setDockMode).catch(() => {});
  };

  useEffect(() => {
    const init = async () => {
      const settings: any = await invoke('load_settings').catch(() => ({}));
      const getVal = (key: string, fallback: string | null = null) => {
        const val = settings[key];
        if (val !== undefined && val !== null) return String(val);
        const local = localStorage.getItem(key);
        if (local !== null) return local;
        return fallback;
      };

      refreshDockMode();

      setHideDelay(Number(getVal("nectar-dock-hide-delay", "800")) || 800);

      const iconOnly = getVal("nectar-dock-icon-only", "false");
      setDockIconOnly(iconOnly === "true");

      const adaptive = getVal("nectar-dock-adaptive", "false");
      setDockAdaptive(adaptive === "true");

      const startIconVal = getVal("nectar-start-icon", "default") || "default";
      setStartIcon(startIconVal);

      const mixedReorder = getVal("nectar-dock-mixed-reorder", "false");
      setDockMixedReorder(mixedReorder === "true");

      const scaleVal = getVal("nectar-scale");
      if (scaleVal !== null) setScale(parseFloat(scaleVal));

      const pinned = await invoke<AppInfo[]>('load_pinned_apps');
      setPinnedApps(pinned.map(a => ({ ...a, is_pinned: true })));
      pinned.forEach(app => fetchIcon(app.path, app.name, undefined, 0, app.args));


      // Load custom icons
      try {
        const icons = await invoke<Record<string, string>>('get_custom_icons');
        setCustomIcons(icons);
      } catch (_) {}
    };
    init();

    // Sent to one dock by label, a global listen() would get them for every dock.
    const thisWindow = getCurrentWebviewWindow();

    const unlistenOverlap = thisWindow.listen<boolean>("dock-overlap", (event) => {
      setIsOverlapped(event.payload);
    });

    const unlistenEdgeHover = thisWindow.listen<boolean>("dock-edge-hover", (event) => {
      setIsEdgeHovered(event.payload);
    });

    const unlistenFullscreen = thisWindow.listen<boolean>("dock-fullscreen", (event) => {
      setIsFullscreen(event.payload);
      if (event.payload) {
        setIsEdgeHovered(false);
        setIsDockHovered(false);
      }
    });

    const unlistenShellSurface = thisWindow.listen<boolean>("dock-shell-surface", (event) => {
      setIsShellSurfaceFocused(event.payload);
      if (event.payload) {
        setIsEdgeHovered(false);
        setIsDockHovered(false);
      }
    });

    const unlistenMonitors = listen("monitors-changed", refreshDockMode);

    const unlistenMaximized = thisWindow.listen<boolean>("dock-maximized", (event) => {
      setIsMaximized(event.payload);
    });

    const unlistenPinnedChanged = listen<AppInfo[]>("pinned-apps-changed", (event) => {
      if (Array.isArray(event.payload)) {
        setPinnedApps(event.payload.map(a => ({ ...a, is_pinned: true })));
        event.payload.forEach(app => fetchIcon(app.path, app.name, undefined, 0, app.args));
      }
    });

    return () => {
      unlistenMaximized.then(f => f());
      unlistenPinnedChanged.then(f => f());
      unlistenOverlap.then(f => f());
      unlistenEdgeHover.then(f => f());
      unlistenFullscreen.then(f => f());
      unlistenShellSurface.then(f => f());
      unlistenMonitors.then(f => f());
    };
  }, []);

  useSettingsSync(
    {
      "nectar-dock-mode": refreshDockMode,
      "nectar-dock-mode-by-monitor": refreshDockMode,
      "nectar-dock-monitor-mode": refreshDockMode,
      "nectar-dock-monitor-id": refreshDockMode,
      "nectar-dock-hide-delay": (v) => setHideDelay(Number(v) || 800),
      "nectar-dock-icon-only": setDockIconOnly,
      "nectar-dock-adaptive": setDockAdaptive,
      "nectar-start-icon": setStartIcon,
      "nectar-dock-mixed-reorder": setDockMixedReorder,
      "nectar-scale": setScale,
    }
  );

  useEffect(() => {
    let pollSeq = 0;

    const poll = async () => {
      if (isDragging) return;
      const seq = ++pollSeq;
      const running = await invoke<AppInfo[]>('get_active_windows');
      // Drop out-of-order responses, an old poll must not bring back closed apps.
      if (seq !== pollSeq) return;
      setActiveApps(prev => {
        const same = prev.length === running.length && prev.every((p, i) => {
          const r = running[i];
          return p.path === r.path && p.name === r.name && p.hwnd === r.hwnd && p.is_running === r.is_running && p.is_focused === r.is_focused && (p.all_hwnds?.length ?? 0) === (r.all_hwnds?.length ?? 0);
        });
        return same ? prev : running;
      });

      setActiveOrder(prev => {
        const newPaths = running.map(r => appIdentity(r.path, r.executable, r.name, r.aumid, r.args));
        const existingPaths = prev.filter(p => newPaths.includes(p));
        const addedPaths = newPaths.filter(p => !prev.includes(p));
        return [...existingPaths, ...addedPaths];
      });

      running.forEach(app => fetchIcon(app.path, app.name, app.hwnd, 0, app.args));
    };

    poll();

    const unlistenWindowChange = listen("windows-changed", () => {
      poll();
    });

    const unlistenSettingsReset = listen("settings-reset", () => {
      localStorage.clear();
      window.location.reload();
    });

    const unlistenIconCache = listen("icon-cache-cleared", () => {
      window.location.reload();
    });

    // Safety net: even if a window event is missed, converge on the real state
    const interval = setVisibleInterval(poll, 10000);

    return () => {
      clearInterval(interval);
      unlistenWindowChange.then(f => f());
      unlistenSettingsReset.then(f => f());
      unlistenIconCache.then(f => f());
    };
  }, [isDragging]);

  const fetchIcon = async (path: string, name?: string, hwnd?: number, retryCount = 0, args?: string) => {
    const isHost = isBrowserHost(path);
    const cleanArgs = args?.trim();
    const cacheKey = cleanArgs
      ? `${path}|${cleanArgs.toLowerCase()}`
      : (isHost && name ? `${path}:${name.toLowerCase()}` : (hwnd ? `${path}-${hwnd}` : path));
    
    if (iconsRef.current[cacheKey]) return;
    try {
      const icon = await invoke<string | null>('get_app_icon', {
        path,
        name: name || null,
        hwnd: hwnd || null,
        args: cleanArgs || null,
      });
      if (icon) {
        iconsRef.current[cacheKey] = icon;
        if (!isHost && !cleanArgs) iconsRef.current[path] = icon;
        setIconsTick(t => t + 1);
      } else if (retryCount < 3 && !hwnd) {
        setTimeout(() => fetchIcon(path, name, undefined, retryCount + 1, args), 3000 * (retryCount + 1));
      }
    } catch (e) {
      console.error(`Failed to fetch icon for ${path}:`, e);
      if (retryCount < 3 && !hwnd) {
        setTimeout(() => fetchIcon(path, name, undefined, retryCount + 1, args), 3000 * (retryCount + 1));
      }
    }
  };

  const handleClearIconCache = async () => {
    try {
      await invoke('clear_icon_cache');
      iconsRef.current = {};
      setIconsTick(t => t + 1);
      pinnedApps.forEach(app => fetchIcon(app.path));
    } catch (e) {
      console.error("Failed to clear icon cache:", e);
    }
  };

  const handleIconFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = iconPickerTargetRef.current;
    if (!file || !target) return;

    const reader = new FileReader();
    reader.onload = async () => {
      const dataUri = reader.result as string;
      try {
        const newIcon = await invoke<string>('set_custom_icon', {
          cacheKey: target,
          iconData: dataUri
        });
        setCustomIcons(prev => ({ ...prev, [target]: newIcon }));
      } catch (err) {
        const msg = typeof err === 'string' ? err : t('dockmenu.iconError');
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        setToast(msg);
        toastTimerRef.current = setTimeout(() => setToast(null), 4000);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleAppClick = async (app: AppInfo) => {
    try {
      if (app.path === 'start') {
        await invoke('open_app', { appName: 'start' });
      } else if (app.all_hwnds && app.all_hwnds.length > 1) {
        // Several windows: bring the most recent forward, then cycle.
        await invoke('focus_app_windows', { hwnds: app.all_hwnds.map(([hwnd]) => hwnd) });
      } else if (app.hwnd) {
        await invoke('focus_window', { hwnd: app.hwnd });
      } else {
        await invoke('open_app', { appName: app.path, args: app.args ?? null });
      }
    } catch (e) {
      console.error(`Failed to interact with ${app.name}:`, e);
    }
  };

  const handleNewInstance = async (app: AppInfo) => {
    if (!app || app.path === 'start') return;
    try {
      await invoke('launch_new_instance', { appPath: app.path, appName: app.name, args: app.args ?? null });
    } catch (e) {
      console.error(`Failed to launch a new instance of ${app.name}:`, e);
    }
  };

  // Middle-click opens a new instance like the taskbar. The mousedown preventDefault
  // stops the autoscroll cursor.
  const handleMiddleClick = (e: React.MouseEvent, app: AppInfo) => {
    if (e.button !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    tourDockAction();
    handleNewInstance(app);
  };

  const togglePin = async (app: AppInfo) => {
    let newPinned;
    if (app.is_pinned) {
      newPinned = pinnedApps.filter(a => itemKey(a) !== itemKey(app));
    } else {
      // Same app pinned under another entry shape (running window vs shortcut) must not duplicate.
      if (pinnedApps.some(a => isSameApp(a, app))) return;
      newPinned = [...pinnedApps, { ...app, is_pinned: true, is_running: false, hwnd: undefined }];
      fetchIcon(app.path, app.name); 
    }
    setPinnedApps(newPinned);
    await invoke('save_pinned_apps', { apps: newPinned });
    closeMenu();
  };

  const menuRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);



  const resolveAppIcon = (app: AppInfo): string | null => {
    if (isNectarWindow(app)) return "/nectar.png";
    const isHost = isBrowserHost(app.path);
    const cleanArgs = app.args?.trim();
    const cacheKey = cleanArgs
      ? `${app.path}|${cleanArgs.toLowerCase()}`
      : (isHost ? `${app.path}:${app.name.toLowerCase()}` : (app.hwnd ? `${app.path}-${app.hwnd}` : app.path));
    const allowPathFallback = !cleanArgs && (!isHost || !app.is_running);
    return customIcons[cacheKey] || (allowPathFallback && customIcons[app.path]) || iconsRef.current[cacheKey] || (allowPathFallback && iconsRef.current[app.path]) || app.icon;
  };

  const handleContextMenu = (e: React.MouseEvent, app: AppInfo | null) => {
    e.stopPropagation();
    e.preventDefault();
    tourDockAction();
    setHoveredApp(null);
    setContextMenuHeight(0);
    setContextMenuWidth(0);

    const dockRect = dockRef.current?.getBoundingClientRect();
    const target = (e.currentTarget as HTMLElement).getBoundingClientRect();

    if (app && app.path !== 'start' && app.path !== 'nectar-settings') {
      const seq = ++jumpListSeqRef.current;
      setJumpList(null);
      setActiveSubmenu(null);
      setContextMenu({
        x: target.left + target.width / 2,
        y: dockRect ? dockRect.top : e.clientY,
        app,
      });
      invoke<JumpListResponse>('get_app_jump_list', {
        appPath: app.path,
        appName: app.name,
        executable: app.executable ?? null,
        aumid: app.aumid ?? null,
        args: app.args ?? null,
        hwnd: app.hwnd ?? null,
        allHwnds: app.all_hwnds?.map(([h]) => h) ?? null,
      })
        .then((res) => {
          if (jumpListSeqRef.current === seq) {
            setJumpList(res);
          }
        })
        .catch(() => {
          if (jumpListSeqRef.current === seq) {
            setJumpList({ groups: [], is_end_task_allowed: true });
          }
        });
      return;
    }

    jumpListSeqRef.current++;
    setJumpList(null);
    setActiveSubmenu(null);
    setContextMenu({
      x: dockRect ? dockRect.left + dockRect.width / 2 : e.clientX,
      y: dockRect ? dockRect.top : e.clientY,
      app: null,
    });
  };

  const closeMenu = () => {
    jumpListSeqRef.current++;
    setContextMenu(null);
    setJumpList(null);
    setActiveSubmenu(null);
    invoke('set_menu_open', { open: false, rect: null }).catch(() => {});
  };

  const closePopup = () => {
    setShowAddPopup(false);
    invoke('set_menu_open', { open: false, rect: null }).catch(() => {});
  };

  useEffect(() => {
    if (!contextMenu) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        closeMenu();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [contextMenu]);

  useLayoutEffect(() => {
    if (contextMenu && menuRef.current) {
      const measured = menuRef.current.offsetHeight;
      if (measured > 0 && measured !== contextMenuHeight) {
        setContextMenuHeight(measured);
      }
      const measuredWidth = menuRef.current.getBoundingClientRect().width;
      if (measuredWidth > 0 && Math.abs(measuredWidth - contextMenuWidth) > 0.5) {
        setContextMenuWidth(measuredWidth);
      }
    } else if (!contextMenu && (contextMenuHeight !== 0 || contextMenuWidth !== 0)) {
      setContextMenuHeight(0);
      setContextMenuWidth(0);
    }
  }, [contextMenu, jumpList, contextMenuHeight, contextMenuWidth]);

  useEffect(() => {
    let open = false;
    let rect = null;

    if (contextMenu && menuRef.current) {
      const r = menuRef.current.getBoundingClientRect();
      rect = { 
        x: Math.round(r.x), 
        y: Math.round(r.y), 
        width: Math.round(r.width + (activeSubmenu ? 160 : 0)), 
        height: Math.round(r.height) 
      };
      open = true;
    } else if (showAddPopup && popupRef.current) {
      const r = popupRef.current.getBoundingClientRect();
      rect = { 
        x: Math.round(r.x), 
        y: Math.round(r.y), 
        width: Math.round(r.width), 
        height: Math.round(r.height) 
      };
      open = true;
    }

    invoke('set_menu_open', { open, rect }).catch(() => {});

  }, [contextMenu, jumpList, showAddPopup, pinnedApps, activeApps, activeSubmenu, scale]);

  const dockItems = useMemo(() => {
    const matchedRunningKeys = new Set<string>();

    const mergeMatchedRunning = (p: AppInfo) => {
      const matches = activeApps.filter(a => isSameApp(p, a));
      if (matches.length === 0) {
        return { is_running: false, hwnd: undefined, all_hwnds: undefined, is_focused: false };
      }

      const mergedHwnds: [number, string][] = [];
      const seenHwnds = new Set<number>();
      let focused = false;

      for (const m of matches) {
        matchedRunningKeys.add(appIdentity(m.path, m.executable, m.name, m.aumid, m.args));
        if (m.is_focused) focused = true;
        const list = m.all_hwnds?.length ? m.all_hwnds : (m.hwnd ? [[m.hwnd, m.name] as [number, string]] : []);
        for (const pair of list) {
          if (!seenHwnds.has(pair[0])) {
            seenHwnds.add(pair[0]);
            mergedHwnds.push(pair);
          }
        }
      }

      return {
        is_running: true,
        hwnd: matches[0].hwnd,
        all_hwnds: mergedHwnds.length > 0 ? mergedHwnds : matches[0].all_hwnds,
        is_focused: focused,
      };
    };

    const pinned: AppInfo[] = [
      { name: 'Start', path: 'start', icon: null, is_running: false, is_pinned: true, hwnd: undefined, all_hwnds: undefined, executable: undefined },
      ...pinnedApps.map(p => ({ ...p, ...mergeMatchedRunning(p) }))
    ];

    const seenUnpinnedIds = new Set<string>();
    const unpinned = activeOrder
      .map(id => activeApps.find(a => appIdentity(a.path, a.executable, a.name, a.aumid, a.args) === id))
      .filter((a): a is AppInfo => {
        if (!a) return false;
        const id = appIdentity(a.path, a.executable, a.name, a.aumid, a.args);
        if (seenUnpinnedIds.has(id) || matchedRunningKeys.has(id)) return false;
        if (pinnedApps.some(p => isSameApp(p, a))) return false;
        seenUnpinnedIds.add(id);
        return true;
      });

    return [...pinned, ...unpinned];
  }, [pinnedApps, activeApps, activeOrder]);

  const startItem = useMemo(() => dockItems.find(i => i.path === 'start') as AppInfo, [dockItems]);
  const pinnedItems = useMemo(() => dockItems.filter(i => i.path !== 'start' && i.is_pinned), [dockItems]);
  const unpinnedItems = useMemo(() => dockItems.filter(i => !i.is_pinned), [dockItems]);

  // Latest state for the Win+Number listener, which subscribes only once.
  useEffect(() => {
    pinnedItemsRef.current = pinnedItems;
    handleAppClickRef.current = handleAppClick;
  });

  useEffect(() => {
    // Backend claims Win+1-9 while the taskbar is hidden and tells us the slot, same as clicking that icon.
    const unlisten = getCurrentWebviewWindow().listen<number>("dock-win-number", (event) => {
      const app = pinnedItemsRef.current[event.payload];
      if (app) handleAppClickRef.current(app);
    });
    return () => { unlisten.then(f => f()); };
  }, []);

  const combinableItems = useMemo(() => dockItems.filter(i => i.path !== 'start'), [dockItems]);
  const mixedItems = useMemo(() => {
    if (!dockMixedReorder) return combinableItems;
    const known = combinableItems.filter(i => mixedOrder.includes(itemKey(i)));
    const unknown = combinableItems.filter(i => !mixedOrder.includes(itemKey(i)));
    known.sort((a, b) => mixedOrder.indexOf(itemKey(a)) - mixedOrder.indexOf(itemKey(b)));
    return [...known, ...unknown];
  }, [combinableItems, dockMixedReorder, mixedOrder]);

  // Keyed by identity, not path: web apps in one browser share an exe path.
  const handleReorder = (newKeys: string[]) => {
    const oldKeys = pinnedApps.map(itemKey);
    if (JSON.stringify(newKeys) !== JSON.stringify(oldKeys)) {
      const reordered = newKeys
        .map(key => pinnedApps.find(p => itemKey(p) === key))
        .filter((p): p is AppInfo => !!p);
      setPinnedApps(reordered);
    }
  };

  const handleDragEnd = () => {
    tourDockAction();
    setIsDragging(false);
    setPressedApp(null);
    invoke('save_pinned_apps', { apps: pinnedApps }).catch(console.error);
  };

  const handleUnpinnedReorder = (newPaths: string[]) => {
    setActiveOrder(newPaths);
  };

  const handleUnpinnedDragEnd = () => {
    setIsDragging(false);
    setPressedApp(null);
  };

  const handleMixedReorder = (newKeys: string[]) => {
    setMixedOrder(newKeys);
    const pinnedKeys = new Set(pinnedApps.map(itemKey));
    const newPinnedOrder = newKeys.filter(k => pinnedKeys.has(k));
    const oldPinnedOrder = pinnedApps.map(itemKey);
    if (JSON.stringify(newPinnedOrder) !== JSON.stringify(oldPinnedOrder)) {
      const reordered = newPinnedOrder
        .map(key => pinnedApps.find(p => itemKey(p) === key))
        .filter((p): p is AppInfo => !!p);
      setPinnedApps(reordered);
    }
  };

  const handleMixedDragEnd = (app: AppInfo) => {
    setIsDragging(false);
    setPressedApp(null);
    if (app.is_pinned) {
      invoke('save_pinned_apps', { apps: pinnedApps }).catch(console.error);
    }
  };

  useEffect(() => {
    // Only report true dock-window hover, not the edge-hover from Rust,
    // to avoid a feedback loop that keeps the dock open.
    invoke('set_dock_hovered', { hovered: isDockHovered }).catch(() => {});
  }, [isDockHovered]);

  useEffect(() => {
    invoke('set_dock_dragging', { dragging: isDragging }).catch(() => {});
  }, [isDragging]);

  useEffect(() => {
    const handleBlur = () => {
      closeMenu();
      closePopup();
    };
    window.addEventListener('blur', handleBlur);
    return () => window.removeEventListener('blur', handleBlur);
  }, []);

  const dockItemsRef = useRef(dockItems);
  dockItemsRef.current = dockItems;

  useEffect(() => {
    let key: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      key = null;
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    const over = (x: number, y: number) => {
      const ratio = window.devicePixelRatio || 1;
      const el = document.elementFromPoint(x / ratio, y / ratio)?.closest('[data-app-key]');
      const next = el?.getAttribute('data-app-key') ?? null;
      if (next === key) return;
      clear();
      if (!next) return;
      key = next;
      tourDockAction();
      timer = setTimeout(() => {
        const app = dockItemsRef.current.find((a) => itemKey(a) === next);
        const hwnd = app?.hwnd ?? app?.all_hwnds?.[0]?.[0];
        if (app?.is_running && hwnd) invoke('bring_window_forward', { hwnd }).catch(() => {});
      }, 650);
    };
    const unlistenDrop = getCurrentWebviewWindow().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === 'over') over(payload.position.x, payload.position.y);
      else clear();
    });
    const unlistenOver = listen<{ x: number; y: number }>('dock-file-drag', (event) => over(event.payload.x, event.payload.y));
    const unlistenEnd = listen('dock-file-drag-end', clear);
    invoke('setup_shelf_drop').catch(() => {});
    return () => {
      clear();
      unlistenDrop.then((f) => f());
      unlistenOver.then((f) => f());
      unlistenEnd.then((f) => f());
    };
  }, []);

  return (
    <div className={`dock-container ${isDragging ? 'dragging' : ''}`} onClick={closeMenu}>
      <div style={{ width: '100%', height: '100%', display: 'flex', justifyContent: 'center', alignItems: 'flex-end' }}>
        <motion.div
          ref={dockRef}
          layout={!startupAnimating}
          className={`dock ${isExpanded && !isHidden ? 'dock-expanded' : ''} ${isImpacted && !isExpanded && !isHidden ? 'dock-impacted' : ''} ${dockIconOnly ? 'dock-icon-only' : ''} ${isAdaptive ? 'dock-adaptive' : ''}`}
          onMouseEnter={() => setIsDockHovered(true)}
          onMouseLeave={() => { setIsDockHovered(false); setHoveredApp(null); setPressedApp(null); }}
        initial={{ y: -800, opacity: 1, width: 34, height: 34, borderTopLeftRadius: 16, borderTopRightRadius: 16, borderBottomLeftRadius: 16, borderBottomRightRadius: 16 }}
        animate={{
          y: !isReady ? -800 : (isHidden ? 100 : 0),
          width: isExpanded && !isHidden ? (isAdaptive ? adaptiveWidth : 'auto') : 34,
          height: isExpanded && !isHidden ? 'auto' : 34,
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          borderBottomLeftRadius: (isImpacted || isExpanded) && !isHidden ? 0 : 16,
          borderBottomRightRadius: (isImpacted || isExpanded) && !isHidden ? 0 : 16,
          opacity: 1,
          scale: scale,
        }}
        transition={{
          y: { type: "spring", stiffness: 400, damping: 35, mass: 0.8 },
          // Critically damped so the dock grows and settles without wobbling
          width: DOCK_SPRING,
          height: DOCK_SPRING,
          layout: isDragging ? { duration: 0 } : { type: "spring", stiffness: 300, damping: 35 },
          borderTopLeftRadius: DOCK_SPRING,
          borderTopRightRadius: DOCK_SPRING,
          borderBottomLeftRadius: DOCK_SPRING,
          borderBottomRightRadius: DOCK_SPRING,
          opacity: { type: "tween", duration: 0.2 },
          scale: { duration: 0 },
        }}
        style={{ originX: 0.5, originY: 1, minWidth: 34 }}
        onContextMenu={(e) => handleContextMenu(e, null)}
      >
        <SurfaceShape
          edge="bottom"
          flare={0}
          radius={16}
          edgeRadius={(isImpacted || isExpanded) && !isHidden ? 0 : 16}
        />
        <AnimatePresence>
          {isExpanded && (
            <motion.div
              key="dock-content"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="dock-reorder-container"
            >
              {startItem && (
                <motion.div
                  initial={{ opacity: 0, scale: 0 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ opacity: { duration: 0.15, delay: 0.15 }, scale: { type: "spring", stiffness: 400, damping: 25, delay: 0.15 } }}
                  className="dock-icon-wrapper"
                  onContextMenu={(e) => handleContextMenu(e, startItem)}
                  onMouseEnter={() => setHoveredApp(itemKey(startItem))}
                  onMouseLeave={() => { setHoveredApp(null); setPressedApp(null); }}
                >
                  {hoveredApp === itemKey(startItem) && (
                    <div className="tooltip">{t("dockmenu.start")}</div>
                  )}
                  <motion.div 
                    className="dock-icon"
                    variants={ICON_VARIANTS}
                    animate={pressedApp === itemKey(startItem) ? "tap" : (hoveredApp === itemKey(startItem) ? "hover" : "idle")}
                    onPointerDown={() => setPressedApp(itemKey(startItem))}
                    onPointerUp={() => setPressedApp(null)}
                    onPointerCancel={() => setPressedApp(null)}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleAppClick(startItem);
                    }}
                  >
                    <img src={resolveStartIcon(startIcon)} alt="Start" className={startIcon === "default" ? "nectar-icon-img" : "nectar-icon-img start-img"} style={startIcon.startsWith("custom:") ? { borderRadius: "8px" } : undefined} draggable={false} />
                  </motion.div>
                </motion.div>
              )}

              {!dockMixedReorder ? (
              <>
              <Reorder.Group
                as="div"
                axis="x"
                values={pinnedItems.map(itemKey)}
                onReorder={handleReorder}
                className="dock-reorder-group"
              >
                {pinnedItems.map((app) => (
                  <Reorder.Item
                    as="div"
                    key={itemKey(app)}
                    value={itemKey(app)}
                    style={{ position: 'relative' }}
                    onDragStart={() => { setIsDragging(true); setHoveredApp(null); setPressedApp(null); }}
                    onDragEnd={handleDragEnd}
                    onContextMenu={(e) => handleContextMenu(e, app)}
                    onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                    onAuxClick={(e) => handleMiddleClick(e, app)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!isDragging) handleAppClick(app);
                    }}
                  >
                    <motion.div
                      className="dock-icon-wrapper"
                      data-app-key={itemKey(app)}
                      initial={ITEM_INITIAL}
                      animate={ITEM_ANIMATE}
                      exit={ITEM_EXIT}
                      transition={ITEM_ENTRY_TRANSITION}
                      onMouseEnter={() => setHoveredApp(itemKey(app))}
                      onMouseLeave={() => { setHoveredApp(null); setPressedApp(null); }}
                    >
                {hoveredApp === itemKey(app) && (
                  <div className="tooltip">{app.name}</div>
                )}
                <motion.div 
                  className="dock-icon"
                  variants={ICON_VARIANTS}
                  animate={pressedApp === itemKey(app) ? "tap" : (isDragging && !app.is_pinned ? "idle" : (hoveredApp === itemKey(app) && !isDragging ? "hover" : "idle"))}
                  whileDrag="drag"
                  onPointerDown={() => setPressedApp(itemKey(app))}
                  onPointerUp={() => setPressedApp(null)}
                  onPointerCancel={() => setPressedApp(null)}
                >
                  {(() => {
                    const isHost = isBrowserHost(app.path);
                    const cleanArgs = app.args?.trim();
                    const cacheKey = cleanArgs
                      ? `${app.path}|${cleanArgs.toLowerCase()}`
                      : (isHost ? `${app.path}:${app.name.toLowerCase()}` : (app.hwnd ? `${app.path}-${app.hwnd}` : app.path));
                    // Running host items and arg-qualified pins skip shared path fallback so their distinct icons never leak.
                    const allowPathFallback = !cleanArgs && (!isHost || !app.is_running);
                    const icon = customIcons[cacheKey] || (allowPathFallback && customIcons[app.path]) || iconsRef.current[cacheKey] || (allowPathFallback && iconsRef.current[app.path]) || app.icon;
                    
                    const isNectarOrSettings = isNectarWindow(app);
                    
                    return (icon || isNectarOrSettings) ? (
                      <DockAppIcon src={isNectarOrSettings ? "/nectar.png" : (icon ?? undefined)} alt={app.name} nectar={isNectarOrSettings} />
                    ) : (
                      <div className="fallback-icon">{app.name[0]}</div>
                    );
                  })()}
                </motion.div>
                  {app.is_running && <WindowDots count={app.all_hwnds?.length ?? 1} focused={!!app.is_focused} />}
                    </motion.div>
                  </Reorder.Item>
                ))}
              </Reorder.Group>

              {pinnedItems.length > 0 && unpinnedItems.length > 0 && (
                <div className="dock-group-divider" />
              )}

              <Reorder.Group
                as="div"
                axis="x"
                values={unpinnedItems.map(itemKey)}
                onReorder={handleUnpinnedReorder}
                className="dock-reorder-group"
              >
                {unpinnedItems.map((app) => (
                  <Reorder.Item
                    as="div"
                    key={itemKey(app)}
                    value={itemKey(app)}
                    style={{ position: 'relative' }}
                    onDragStart={() => { setIsDragging(true); setHoveredApp(null); setPressedApp(null); }}
                    onDragEnd={handleUnpinnedDragEnd}
                    onContextMenu={(e) => handleContextMenu(e, app)}
                    onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                    onAuxClick={(e) => handleMiddleClick(e, app)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!isDragging) handleAppClick(app);
                    }}
                  >
                    <motion.div
                      className="dock-icon-wrapper"
                      data-app-key={itemKey(app)}
                      initial={{ opacity: 0, scale: 0 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0, transition: { duration: 0.12 } }}
                      transition={ITEM_ENTRY_TRANSITION}
                      onMouseEnter={() => setHoveredApp(itemKey(app))}
                      onMouseLeave={() => { setHoveredApp(null); setPressedApp(null); }}
                    >
                      {hoveredApp === itemKey(app) && (
                        <div className="tooltip">{app.name}</div>
                      )}
                      <motion.div
                        className="dock-icon"
                        variants={ICON_VARIANTS}
                        animate={pressedApp === itemKey(app) ? "tap" : (isDragging && app.is_pinned ? "idle" : (hoveredApp === itemKey(app) && !isDragging ? "hover" : "idle"))}
                        whileDrag="drag"
                        onPointerDown={() => setPressedApp(itemKey(app))}
                        onPointerUp={() => setPressedApp(null)}
                        onPointerCancel={() => setPressedApp(null)}
                      >
                        {(() => {
                          const icon = resolveAppIcon(app);
                          const isNectarOrSettings = isNectarWindow(app);
                          return icon ? (
                            <DockAppIcon src={icon} alt={app.name} nectar={isNectarOrSettings} />
                          ) : (
                            <div className="fallback-icon">{app.name[0]}</div>
                          );
                        })()}
                      </motion.div>
                      {app.is_running && <WindowDots count={app.all_hwnds?.length ?? 1} focused={!!app.is_focused} />}
                    </motion.div>
                  </Reorder.Item>
                ))}
              </Reorder.Group>
              </>
              ) : (
              <Reorder.Group
                as="div"
                axis="x"
                values={mixedItems.map(itemKey)}
                onReorder={handleMixedReorder}
                className="dock-reorder-group"
              >
                {mixedItems.map((app) => (
                  <Reorder.Item
                    as="div"
                    key={itemKey(app)}
                    value={itemKey(app)}
                    style={{ position: 'relative' }}
                    onDragStart={() => { setIsDragging(true); setHoveredApp(null); setPressedApp(null); }}
                    onDragEnd={() => handleMixedDragEnd(app)}
                    onContextMenu={(e) => handleContextMenu(e, app)}
                    onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                    onAuxClick={(e) => handleMiddleClick(e, app)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!isDragging) handleAppClick(app);
                    }}
                  >
                    <motion.div
                      className="dock-icon-wrapper"
                      data-app-key={itemKey(app)}
                      initial={ITEM_INITIAL}
                      animate={ITEM_ANIMATE}
                      exit={ITEM_EXIT}
                      transition={ITEM_ENTRY_TRANSITION}
                      onMouseEnter={() => setHoveredApp(itemKey(app))}
                      onMouseLeave={() => { setHoveredApp(null); setPressedApp(null); }}
                    >
                      {hoveredApp === itemKey(app) && (
                        <div className="tooltip">{app.name}</div>
                      )}
                      <motion.div
                        className="dock-icon"
                        variants={ICON_VARIANTS}
                        animate={pressedApp === itemKey(app) ? "tap" : (hoveredApp === itemKey(app) && !isDragging ? "hover" : "idle")}
                        whileDrag="drag"
                        onPointerDown={() => setPressedApp(itemKey(app))}
                        onPointerUp={() => setPressedApp(null)}
                        onPointerCancel={() => setPressedApp(null)}
                      >
                        {(() => {
                          const icon = resolveAppIcon(app);
                          const isNectarOrSettings = isNectarWindow(app);
                          return icon ? (
                            <DockAppIcon src={icon} alt={app.name} nectar={isNectarOrSettings} />
                          ) : (
                            <div className="fallback-icon">{app.name[0]}</div>
                          );
                        })()}
                      </motion.div>
                      {app.is_running && <WindowDots count={app.all_hwnds?.length ?? 1} focused={!!app.is_focused} />}
                    </motion.div>
                  </Reorder.Item>
                ))}
              </Reorder.Group>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>

      {contextMenu && (
        <div
          style={{
            position: 'fixed',
            left: Math.min(
              Math.max(8, contextMenu.x - (contextMenuWidth || (contextMenu.app ? 256 : 160) * scale) / 2),
              Math.max(8, window.innerWidth - (contextMenuWidth || (contextMenu.app ? 256 : 160) * scale) - 8),
            ),
            top: Math.max(8, contextMenu.y - 10 - (contextMenuHeight || (contextMenu.app ? 180 : 140) * scale)),
            zIndex: 9999,
          }}
        >
        {contextMenu.app ? (
          <div
            ref={menuRef}
            className="context-menu jump-list-menu"
            style={{
              position: 'static',
              zoom: scale,
              maxHeight: `${Math.max(220, Math.floor((contextMenu.y - 18) / (scale || 1)))}px`,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {jumpList && jumpList.groups.length > 0 && (
              <>
                <div className="jump-list-groups">
                  {jumpList.groups.map((group, gIdx) => (
                    <div key={`${group.kind}-${group.title}-${gIdx}`} className="jump-list-group">
                      {group.title && <div className="jump-list-group-header">{group.title}</div>}
                      {group.items.map((item, iIdx) => (
                        <div
                          key={`${gIdx}-${iIdx}-${item.title}`}
                          className="menu-item jump-list-item"
                          title={item.subtitle || item.target_path || item.title}
                          onClick={() => {
                            invoke('launch_jump_list_item', {
                              targetPath: item.target_path,
                              arguments: item.arguments ?? null,
                              workingDir: item.working_dir ?? null,
                              aumid: item.aumid ?? null,
                            }).catch(() => {});
                            closeMenu();
                          }}
                        >
                          <span className="jump-list-item-icon">
                            {item.item_type === 'folder' ? (
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                                <path d="M2 6.5C2 5.12 3.12 4 4.5 4H9.17C9.7 4 10.21 4.21 10.59 4.59L12 6H19.5C20.88 6 22 7.12 22 8.5V18.5C22 19.88 20.88 21 19.5 21H4.5C3.12 21 2 19.88 2 18.5V6.5Z" fill="#E5A91F" />
                                <path d="M2 8.5C2 7.67 2.67 7 3.5 7H20.5C21.33 7 22 7.67 22 8.5V18.5C22 19.88 20.88 21 19.5 21H4.5C3.12 21 2 19.88 2 18.5V8.5Z" fill="#F7C242" />
                              </svg>
                            ) : item.icon ? (
                              <img src={item.icon} alt="" draggable={false} />
                            ) : item.item_type === 'task' ? (
                              (() => {
                                const fallbackIcon = resolveAppIcon(contextMenu.app!);
                                return fallbackIcon ? (
                                  <img src={fallbackIcon} alt="" draggable={false} />
                                ) : (
                                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="3" y="4" width="18" height="16" rx="2" />
                                    <path d="M3 9h18" />
                                  </svg>
                                );
                              })()
                            ) : (
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                                <polyline points="14 2 14 8 20 8" />
                              </svg>
                            )}
                          </span>
                          <span className="jump-list-item-label">{item.title}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
                <div className="menu-divider" />
              </>
            )}

            <div className="jump-list-footer">
              <div
                className="menu-item jump-list-item"
                onClick={() => {
                  handleNewInstance(contextMenu.app!);
                  closeMenu();
                }}
              >
                <span className="jump-list-item-icon">
                  {(() => {
                    const iconSrc = resolveAppIcon(contextMenu.app!);
                    return iconSrc ? (
                      <img src={iconSrc} alt="" draggable={false} />
                    ) : (
                      <span className="jump-list-app-initial">{contextMenu.app!.name[0]}</span>
                    );
                  })()}
                </span>
                <span className="jump-list-item-label">{contextMenu.app.name}</span>
              </div>

              <div
                className="menu-item jump-list-item"
                onClick={() => togglePin(contextMenu.app!)}
              >
                <span className="jump-list-item-icon jump-list-action-glyph">
                  {contextMenu.app.is_pinned ? (
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 17v5" />
                      <path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" />
                      <path d="m2 2 20 20" />
                      <path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" />
                    </svg>
                  ) : (
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 17v5" />
                      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                    </svg>
                  )}
                </span>
                <span className="jump-list-item-label">
                  {contextMenu.app.is_pinned ? 'Unpin from taskbar' : 'Pin to taskbar'}
                </span>
              </div>

              {contextMenu.app.is_running && (jumpList?.is_end_task_allowed ?? true) && (
                <div
                  className="menu-item jump-list-item"
                  onClick={() => {
                    invoke('end_task', {
                      hwnd: contextMenu.app!.hwnd ?? 0,
                      allHwnds: contextMenu.app!.all_hwnds?.map(([h]) => h) ?? null,
                    }).catch(() => {});
                    closeMenu();
                  }}
                >
                  <span className="jump-list-item-icon jump-list-action-glyph">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="18" height="18" rx="3" />
                      <path d="m9 9 6 6" />
                      <path d="m15 9-6 6" />
                    </svg>
                  </span>
                  <span className="jump-list-item-label">End task</span>
                </div>
              )}

              {contextMenu.app.is_running && (
                <div
                  className="menu-item jump-list-item"
                  onClick={() => {
                    invoke('close_app_windows', {
                      hwnd: contextMenu.app!.hwnd ?? null,
                      allHwnds: contextMenu.app!.all_hwnds?.map(([h]) => h) ?? null,
                    }).catch(() => {});
                    closeMenu();
                  }}
                >
                  <span className="jump-list-item-icon jump-list-action-glyph">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </span>
                  <span className="jump-list-item-label">
                    {(contextMenu.app.all_hwnds?.length ?? 0) > 1 ? 'Close all windows' : 'Close window'}
                  </span>
                </div>
              )}
            </div>
          </div>
        ) : (
        <div
          ref={menuRef}
          className="context-menu"
          style={{
            position: 'static',
            zoom: scale
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="menu-item" onClick={() => {
            invoke('open_settings_window')
              .then(() => setTimeout(() => emit('settings-navigate', 'dock'), 120))
              .catch(() => {});
            closeMenu();
          }}>
            Cài đặt Dock
          </div>
          <div className="menu-item" onClick={() => { setShowAddPopup(true); closeMenu(); }}>
            {t("dockmenu.addApp")}
          </div>
          <div 
            className="menu-item has-submenu"
            onMouseEnter={() => setActiveSubmenu('nectar')}
            onMouseLeave={() => setActiveSubmenu(null)}
          >
            {t("dockmenu.options")}
            <span className="submenu-arrow">▶</span>
            <div className="submenu">
              <div className="menu-item" onClick={() => { invoke('open_calendar_window'); closeMenu(); }}>{t("dockmenu.openCalendar")}</div>
              <div className="menu-item" onClick={() => { invoke('open_settings_window'); closeMenu(); }}>{t("dockmenu.openSettings")}</div>
              <div className="menu-item" onClick={() => { invoke('open_app', { appName: 'taskmgr' }); closeMenu(); }}>{t("dockmenu.taskManager")}</div>
              <div className="menu-item" onClick={() => invoke('restart_nectar')}>{t("general.restart")}</div>
              <div className="menu-item" onClick={() => { handleClearIconCache(); closeMenu(); }}>{t("dockmenu.clearIconCache")}</div>
              <div className="menu-divider" />
              <div className="menu-item quit" onClick={() => invoke('quit_nectar')}>{t("general.quit")}</div>
            </div>
          </div>
        </div>
        )}
        </div>
      )}

      <input
        id="icon-file-input"
        type="file"
        accept=".png,.ico,.jpg,.jpeg,.svg,.bmp"
        style={{ display: 'none' }}
        onChange={handleIconFileSelect}
      />

      <AnimatePresence>
        {showAddPopup && (
          <AddAppPopup 
            containerRef={popupRef}
            onClose={closePopup} 
            onAdd={(app: AppInfo) => { togglePin(app); closePopup(); }}
            scale={scale}
            runningApps={activeApps}
            pinned={pinnedApps}
            bottom={popupBottom}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {toast && (
          <motion.div
            className="dock-toast"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            transition={{ duration: 0.2 }}
            style={{ zoom: scale }}
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

function AddAppPopup({
  onClose,
  onAdd,
  containerRef,
  scale,
  runningApps,
  pinned,
  bottom
}: {
  onClose: () => void;
  onAdd: (app: AppInfo) => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
  scale: number;
  runningApps: AppInfo[];
  pinned: AppInfo[];
  bottom: number;
}) {
  const t = useT();
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [listIcons, setListIcons] = useState<Record<string, string>>({});
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 150);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    invoke('set_window_keyboard_focus', { enabled: true })
      .catch(() => {})
      .finally(() => inputRef.current?.focus());
    return () => {
      invoke('set_window_keyboard_focus', { enabled: false }).catch(() => {});
    };
  }, []);

  // Reset selection when search changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [debouncedSearch]);

  // Running apps that aren't pinned: already in memory, so the default view is instant.
  // Matching is fuzzy, a pinned .lnk and its running .exe are the same app.
  const runningSuggestions = useMemo(
    () => runningApps.filter((a) => a.path !== "start" && !pinned.some((p) => isSameApp(p, a))),
    [runningApps, pinned]
  );

  const sections = useMemo(() => {
    const s = debouncedSearch.trim().toLowerCase();
    // No query: running apps, then everything installed, minus what's pinned.
    // The backend already drops helper entries.
    if (!s) {
      const runningIds = new Set(runningSuggestions.map((a) => itemKey(a)));
      const rest = apps
        .filter(
          (a) =>
            a.path !== "start" &&
            !pinned.some((p) => isSameApp(p, a)) &&
            !runningIds.has(itemKey(a))
        )
        .slice(0, 60);
      const out: { title: string | null; items: AppInfo[] }[] = [];
      if (runningSuggestions.length > 0)
        out.push({ title: t("dockmenu.running"), items: runningSuggestions });
      if (rest.length > 0) out.push({ title: t("dockmenu.allApps"), items: rest });
      return out;
    }
    const starts: AppInfo[] = [];
    const contains: AppInfo[] = [];
    for (const a of apps) {
      // Search covers pinned apps too.
      if (a.path === "start") continue;
      const n = a.name.toLowerCase();
      if (n.startsWith(s)) starts.push(a);
      else if (n.includes(s)) contains.push(a);
    }
    const byName = (x: AppInfo, y: AppInfo) => x.name.localeCompare(y.name);
    starts.sort(byName);
    contains.sort(byName);
    return [{ title: null, items: [...starts, ...contains].slice(0, 50) }];
  }, [apps, debouncedSearch, pinned, runningSuggestions]);

  // Flat selectable list; section headers are not selectable.
  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const flatIndex = useMemo(() => new Map(flat.map((a, i) => [a, i])), [flat]);

  // Keep selection in range as results narrow.
  useEffect(() => {
    setSelectedIndex((i) => Math.min(i, Math.max(0, flat.length - 1)));
  }, [flat.length]);

  // Scroll on keyboard nav only, doing it on mount yanks the list.
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    if (!listRef.current) return;
    const row = listRef.current.querySelector(
      `[data-idx="${selectedIndex}"]`
    ) as HTMLElement | null;
    if (row) row.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  useEffect(() => {
    const load = async () => {
      try {
        const res = await invoke<AppInfo[]>("get_installed_apps");
        setApps(res.sort((a, b) => a.name.localeCompare(b.name)));
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, flat.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const target = flat[selectedIndex];
        if (!target) return;
        // Already on the dock: just dismiss, never pin twice.
        if (pinned.some((p) => isSameApp(p, target))) onClose();
        else onAdd(target);
      }
    };
    const handleMouseDown = (e: MouseEvent) => {
      const popup = containerRef.current;
      if (popup && !popup.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleBlur = () => onClose();
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("mousedown", handleMouseDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("mousedown", handleMouseDown, true);
    };
  }, [onClose, containerRef, flat, selectedIndex, onAdd, pinned]);

  // Fetch icons in parallel and apply them as one batch, one at a time looked like the list
  // shifting. Boxes are fixed size and images fade in.
  useEffect(() => {
    let active = true;
    const targets = flat.slice(0, 25).filter((a) => !listIcons[a.path]);
    if (targets.length === 0) return;
    Promise.all(
      targets.map(async (app) => {
        try {
          const icon = await invoke<string | null>("get_app_icon", { path: app.path });
          return [app.path, icon] as const;
        } catch (err) {
          console.error(err);
          return [app.path, null] as const;
        }
      })
    ).then((pairs) => {
      if (!active) return;
      const batch: Record<string, string> = {};
      for (const [path, icon] of pairs) if (icon) batch[path] = icon;
      if (Object.keys(batch).length > 0) setListIcons((prev) => ({ ...prev, ...batch }));
    });
    return () => {
      active = false;
    };
  }, [flat, listIcons]);

  return (
    <div className="add-popup-anchor" style={{ zoom: scale, bottom }}>
      <motion.div
        ref={containerRef}
        className="add-app-popup"
        style={{ transformOrigin: "bottom center" }}
        initial={{ opacity: 0, scaleY: 0 }}
        animate={{ opacity: 1, scaleY: 1 }}
        exit={{ opacity: 0, scaleY: 0, transition: { duration: 0.16, ease: "easeIn" } }}
        transition={{
          opacity: { duration: 0.15 },
          scaleY: { type: "spring", stiffness: 300, damping: 28, mass: 0.9 }
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="popup-search-row">
          <svg
            className="popup-search-icon"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="popup-search-input"
            placeholder={t("dockmenu.searchApps")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="popup-apps-scroll" ref={listRef}>
          {loading ? (
            <div aria-hidden>
              {Array.from({ length: 8 }, (_, i) => (
                <div className="popup-app-row popup-skeleton-row" key={i}>
                  <div className="popup-app-icon popup-skeleton-box" />
                  <div className="popup-skeleton-line" />
                </div>
              ))}
            </div>
          ) : flat.length > 0 ? (
            sections.map((sec) => (
              <div key={sec.title ?? "all"}>
                {sec.title && <div className="popup-section-label">{sec.title}</div>}
                {sec.items.map((app) => {
                  const gi = flatIndex.get(app) ?? 0;
                  const icon = listIcons[app.path];
                  const alreadyPinned = pinned.some((p) => isSameApp(p, app));
                  return (
                    <div
                      key={`${app.path}::${app.name}`}
                      data-idx={gi}
                      className={`popup-app-row${gi === selectedIndex ? " selected" : ""}${alreadyPinned ? " is-pinned" : ""}`}
                      onClick={() => (alreadyPinned ? onClose() : onAdd(app))}
                      onMouseEnter={() => setSelectedIndex(gi)}
                    >
                      <div className="popup-app-icon">
                        {icon ? (
                          <img
                            key={icon}
                            src={icon}
                            alt=""
                            draggable={false}
                            style={{ opacity: 0 }}
                            onLoad={(e) => {
                              e.currentTarget.style.opacity = "1";
                            }}
                          />
                        ) : (
                          <span className="popup-app-initial">{app.name[0]}</span>
                        )}
                      </div>
                      <span className="popup-app-name">{app.name}</span>
                      <span className="popup-app-pin">{alreadyPinned ? "✓" : "+"}</span>
                    </div>
                  );
                })}
              </div>
            ))
          ) : (
            <div className="popup-empty">
              {debouncedSearch.trim()
                ? t("dockmenu.noResults")
                : t("dockmenu.emptyHint")}
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
}

export default Dock;
