import { motion, AnimatePresence } from "framer-motion";
import { useEffect, useState, useCallback, useRef, useMemo, memo } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import "./App.css";
import "./surfaces.css";
import { initTheme } from "./theme";
import { artTheme, FALLBACK_THEME, type ArtTheme } from "./music/palette";
import { useSettingsSync } from "./hooks/useSettingsSync";
import { useTrailingThrottle } from "./hooks/useTrailingThrottle";
import { useCaldav } from "./hooks/useCaldav";
import { useWeather } from "./hooks/useWeather";
import { StopwatchReadout } from "./components/NotchClock";
import { type MediaSession } from "./components/MediaSourceButton";
import { ConnectionsView } from "./components/ConnectionsView";
import { useStopwatch } from "./hooks/useStopwatch";
import { t as translate, useT } from "./i18n";
import { NotchShelf, useShelf } from "./components/NotchShelf";
import {
  DEFAULT_TAB_ORDER,
  parsePanelOrder,
  parseTopTabOrder,
} from "./panelOrder";
import { NotchProgressBorder } from "./components/NotchProgressBorder";
import { SurfaceShape } from "./components/SurfaceShape";
import { playAgentSound } from "./agentSounds";
import { AgentLeft, AgentPanel, type AgentActivity } from "./components/AgentStatus";
import { sanitizeStatusWidgetConfig, type WidgetConfig } from "./components/StatusWidgetConfig";
import { TopNavTabBar, type TopTabId } from "./components/TopNavTabBar";
import { StatusBar } from "./components/StatusBar";
import type { TrayPopoverKind } from "./components/StatusBarPopovers";
import { HelloWelcome } from "./components/HelloWelcome";
import { MiniStatusWidget, type MiniStatusWidgetData } from "./components/MiniStatusWidget";
import { DashboardTab } from "./components/tabs/DashboardTab";
import { MediaTab } from "./components/tabs/MediaTab";
import { PerformanceTab } from "./components/tabs/PerformanceTab";
import { WorkspacesTab } from "./components/tabs/WorkspacesTab";
import {
  DEFAULT_DUAL_CLOCK_ZONE,
  dayShiftLabel,
  formatZoneTime,
  measureDualClock,
  zoneDayShift,
  zoneDifferenceLabel,
  zoneOffsetLabel,
} from "./dualClock";
import { setVisibleInterval } from "./hooks/visibleInterval";

// Timer chime, synthesized with Web Audio so there's no asset. The context is made on the
// Start click so autoplay lets it play when the timer ends.
let timerChimeCtx: AudioContext | null = null;

const getTimerChimeCtx = (): AudioContext | null => {
  try {
    if (!timerChimeCtx) timerChimeCtx = new AudioContext();
    if (timerChimeCtx.state === "suspended") timerChimeCtx.resume().catch(() => {});
    return timerChimeCtx;
  } catch {
    return null;
  }
};

const playTimerChime = () => {
  const ctx = getTimerChimeCtx();
  if (!ctx) return;
  const start = ctx.currentTime + 0.02;
  const master = ctx.createGain();
  master.gain.value = 0.45;
  master.connect(ctx.destination);

  // Rising bell (A5, C#6, E6) with a quiet harmonic.
  const notes = [
    { freq: 880.0, at: 0 },
    { freq: 1108.73, at: 0.18 },
    { freq: 1318.51, at: 0.36 },
  ];
  notes.forEach(({ freq, at }) => {
    const osc = ctx.createOscillator();
    const harmonic = ctx.createOscillator();
    const gain = ctx.createGain();
    const harmonicGain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    harmonic.type = "sine";
    harmonic.frequency.value = freq * 2.01;
    harmonicGain.gain.value = 0.12;
    gain.gain.setValueAtTime(0.0001, start + at);
    gain.gain.exponentialRampToValueAtTime(0.32, start + at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + at + 1.4);
    osc.connect(gain);
    harmonic.connect(harmonicGain);
    harmonicGain.connect(gain);
    gain.connect(master);
    osc.start(start + at);
    harmonic.start(start + at);
    osc.stop(start + at + 1.5);
    harmonic.stop(start + at + 1.5);
  });
};

function formatDuration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function batteryTooltip(charging: boolean, level: number, secondsLeft: number | null): string {
  if (charging && level >= 100) return translate("battery.full");
  const state = translate(charging ? "battery.charging" : "battery.onBattery");
  if (secondsLeft === null || secondsLeft <= 0) return translate("battery.status", { state, level });
  return translate(charging ? "battery.untilFull" : "battery.left", { state, level, duration: formatDuration(secondsLeft) });
}

function BatteryIcon({ charging, level, threshold = 20 }: { charging: boolean; level: number; threshold?: number }) {
  const percentage = Math.min(Math.max(level, 0), 100);

  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      position: 'relative',
      height: '14px',
      justifyContent: 'center'
    }}>
      <svg width="20" height="10" viewBox="0 0 20 10" fill="none">
        {/* Battery Shell - Centered at 9px within 20px width, ignoring the tip's offset */}
        <rect
          x="2" y="0.75" width="14" height="8.5" rx="2.4"
          stroke="currentColor" strokeOpacity={0.35} strokeWidth="1.1"
        />
        {/* Battery Tip */}
        <path
          d="M17.5 3.5V6.5"
          stroke="currentColor" strokeOpacity={0.35} strokeWidth="1.2" strokeLinecap="round"
        />
        {/* Fill */}
        <rect
          x="3.8" y="2.5"
          width={Math.max(0.5, (percentage / 100) * 10.4)}
          height="5" rx="1"
          fill={charging ? "#32D74B" : (percentage <= threshold ? "#FF453A" : "white")}
        />
      </svg>
      {/* Charging Bolt - Centered on the battery body */}
      {charging && (
        <div style={{
          position: 'absolute',
          top: '50%',
          left: '9px',
          transform: 'translate(-50%, -50%)',
          color: 'white',
          filter: 'drop-shadow(0px 0px 1.5px rgba(0,0,0,0.8))'
        }}>
          <svg width="7" height="10" viewBox="0 0 8 12" fill="currentColor">
            <path d="M4.5 0L0 7H3.5L2.5 12L8 5H4.5L5.5 0H4.5Z" />
          </svg>
        </div>
      )}
    </div>
  );
}

export const Visualizer = memo(function Visualizer({ isPlaying, bars = 5, height = 20 }: { isPlaying: boolean; bars?: number; height?: number }) {
  const [audioData, setAudioData] = useState<number[]>(new Array(bars).fill(0.18));

  useEffect(() => {
    if (!isPlaying) {
      setAudioData(new Array(bars).fill(0.18));
      return;
    }

    // Frames arrive in bursts faster than the screen refreshes; keep the newest and render it
    // once per frame instead of re-rendering (and restarting the bar springs) for every event.
    let latest: number[] | null = null;
    let frame = 0;
    const unlisten = listen<{ frequencies: number[] }>("audio-visualization", (event) => {
      // If we receive fewer frequencies than bars, repeat or interpolate
      // If more, slice
      let data = event.payload.frequencies;
      if (data.length > bars) data = data.slice(0, bars);
      while (data.length < bars) data.push(0.18);
      latest = data;
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (latest) setAudioData(latest);
        });
      }
    });

    return () => {
      unlisten.then(fn => fn());
      cancelAnimationFrame(frame);
    };
  }, [isPlaying, bars]);

  return (
    <div className="visualizer-horizontal" style={{ height: `${height}px`, width: `${bars * 6}px` }}>
      {audioData.map((value, i) => (
        <div
          key={i}
          className="bar-horizontal"
          style={{
            transform: `scaleY(${isPlaying ? Math.max(0.2, value) : 0.1})`,
            opacity: isPlaying ? 0.95 : 0.5,
          }}
        />
      ))}
    </div>
  );
});

interface WifiStatus {
  enabled: boolean;
  connected: boolean;
  ssid?: string | null;
}

export interface AudioOutputInfo {
  id: string;
  name: string;
  is_headphones: boolean;
}

interface MediaInfo {
  title: string;
  artist: string;
  is_playing: boolean;
  has_media: boolean;
  artwork?: string[];
  position_ms?: number;
  duration_ms?: number;
  seek_enabled?: boolean;
  position_updated_at?: number;
  source_id?: string;
}

function TimeDisplay({ hour12 }: { hour12: boolean }) {
  const format = () => new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12,
  });
  const [text, setText] = useState(format);

  useEffect(() => {
    let timer: number;
    const tick = () => {
      setText(format());
      timer = window.setTimeout(tick, 1000 - (Date.now() % 1000));
    };
    timer = window.setTimeout(tick, 1000 - (Date.now() % 1000));
    return () => clearTimeout(timer);
  }, [hour12]);

  return <>{text}</>;
}

function App() {
  const t = useT();
  useEffect(() => {
    return initTheme({ backdrop: true });
  }, []);

  const [time, setTime] = useState("");
  const [dualTime, setDualTime] = useState("");
  const [dualDayShift, setDualDayShift] = useState(0);
  const [isHovered, setIsHovered] = useState(false);
  const [isReady, setIsReady] = useState(false);
  const [scale, setScale] = useState(() => parseFloat(localStorage.getItem("nectar-scale") || "1.0"));
  const [timeFormat24h, setTimeFormat24h] = useState(() => localStorage.getItem("nectar-time-format-24h") === "true");


  const [batteryLevel, setBatteryLevel] = useState(100);
  const [isCharging, setIsCharging] = useState(false);
  const [batterySecondsLeft, setBatterySecondsLeft] = useState<number | null>(null);
  const [widgetTip, setWidgetTip] = useState<string | null>(null);
  const [hasBattery, setHasBattery] = useState(() => localStorage.getItem("nectar-has-battery") !== "false");
  const [showPowerPulse, setShowPowerPulse] = useState(false);
  const [showLowBatteryPulse, setShowLowBatteryPulse] = useState(false);
  const [lowBatteryThreshold, setLowBatteryThreshold] = useState(() => parseInt(localStorage.getItem("nectar-low-battery-threshold") || "20"));
  const prevChargingRef = useRef<boolean | null>(null);
  const powerPulseTimeoutRef = useRef<any>(null);
  const lowBatteryPulseShownRef = useRef<boolean>(false);

  const [eventPeek, setEventPeek] = useState(false);
  const eventPeekTimeoutRef = useRef<any>(null);
  const triggerEventPeek = useCallback((duration = 3000) => {
    setEventPeek(true);
    if (eventPeekTimeoutRef.current) clearTimeout(eventPeekTimeoutRef.current);
    eventPeekTimeoutRef.current = setTimeout(() => setEventPeek(false), duration);
  }, []);

  const [notchMode, setNotchMode] = useState(() => {
    const raw = localStorage.getItem("nectar-notch-mode") || "fixed";
    if (raw === "auto-hide") return "smart";
    return raw;
  });


  useEffect(() => {
    if (hasBattery && isReady && prevChargingRef.current !== null && prevChargingRef.current !== isCharging) {
      setShowPowerPulse(true);
      if (notchMode === 'peek') triggerEventPeek(4000);
      if (powerPulseTimeoutRef.current) clearTimeout(powerPulseTimeoutRef.current);
      powerPulseTimeoutRef.current = setTimeout(() => {
        setShowPowerPulse(false);
      }, 4000);
    }
    prevChargingRef.current = isCharging;
  }, [isCharging, isReady, notchMode, triggerEventPeek, hasBattery]);

  useEffect(() => {
    // Trigger pulse when dropping below threshold while discharging
    if (hasBattery && isReady && batteryLevel <= lowBatteryThreshold && !isCharging && !lowBatteryPulseShownRef.current) {
      setShowLowBatteryPulse(true);
      if (notchMode === 'peek') triggerEventPeek(5000);
      lowBatteryPulseShownRef.current = true;
      setTimeout(() => setShowLowBatteryPulse(false), 5000);
    }

    // Reset the "shown" state if battery is charged or threshold is lowered
    if (isCharging || batteryLevel > lowBatteryThreshold) {
      lowBatteryPulseShownRef.current = false;
    }
  }, [batteryLevel, isCharging, lowBatteryThreshold, isReady, notchMode, triggerEventPeek, hasBattery]);

  // Weather state (single shared hook reused across Dashboard & Control Center)
  const sharedWeather = useWeather(true);

  // Media state
  const [isPlaying, setIsPlaying] = useState(false);
  const [mediaInfo, setMediaInfo] = useState<MediaInfo>({
    title: "",
    artist: "",
    is_playing: false,
    has_media: false
  });
  const [albumArtUrl, setAlbumArtUrl] = useState<string | null>(null);
  const [, setAlbumArtKey] = useState(0);
  const [musicTheme, setMusicTheme] = useState<ArtTheme>(FALLBACK_THEME);
  const musicThemeCache = useRef(new Map<string, ArtTheme>());
  const [volume, setVolume] = useState(0.5);
  const [isMuted, setIsMuted] = useState(false);
  // Sliders show 0 while muted, like the overlay.
  const displayVolume = isMuted ? 0 : volume;
  // null until the first fetch so the pill doesn't flash a wrong default.
  const [wifiStatus, setWifiStatus] = useState<WifiStatus | null>(null);
  const [audioOutput, setAudioOutput] = useState<AudioOutputInfo | null>(null);
  const [settingsLegacyMode, setSettingsLegacyMode] = useState(false);
  const [ccView, setCcView] = useState<'main' | 'wifi' | 'bluetooth' | 'audio'>('main');
  const showConnections = !settingsLegacyMode && ccView !== 'main';
  const [batterySaverEnabled, setBatterySaverEnabled] = useState(false);
  const [dndEnabled, setDndEnabled] = useState(() => localStorage.getItem("nectar-dnd-enabled") === "true");
  const [, setCurrentBrightness] = useState(50);

  // System metrics for status widgets
  const [cpuUsage, setCpuUsage] = useState(0);
  const [ramUsage, setRamUsage] = useState(0);
  const [diskSpace, setDiskSpace] = useState(0);
  const [, setNetWidgetMode] = useState(() => localStorage.getItem("nectar-net-widget-mode") === "status" ? "status" : "speed");
  const [netUpSpeed, setNetUpSpeed] = useState(0);
  const [netDownSpeed, setNetDownSpeed] = useState(0);
  const [statusWidgets, setStatusWidgets] = useState<WidgetConfig>({ left: [], right: ["battery"] });

  const [windowLabel, setWindowLabel] = useState<string>("");
  useEffect(() => {
    setWindowLabel(getCurrentWebviewWindow().label);
  }, []);
  const isNotchWindow = windowLabel === 'main' || windowLabel.startsWith('main-');

  const [isVisible, setIsVisible] = useState(true);
  const [isImpacted, setIsImpacted] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [startupAnimating, setStartupAnimating] = useState(false);

  const [dockMode, setDockMode] = useState(() => {
    const raw = localStorage.getItem("nectar-dock-mode") || "smart";
    if (raw === "auto-hide") return "smart";
    return raw;
  });
  const [dockEnabled, setDockEnabled] = useState(() => localStorage.getItem("nectar-dock-enabled") !== "false");
  const [isNotchHovered, setIsNotchHovered] = useState(false);
  const [agentActivity, setAgentActivity] = useState<AgentActivity | null>(null);
  const lastAgentKey = useRef("");
  const windowLabelRef = useRef("");
  windowLabelRef.current = windowLabel;

  const [isEdgeHovered, setIsEdgeHovered] = useState(false);
  const [isOverlapped, setIsOverlapped] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hotkeyHidden, setHotkeyHidden] = useState(false);
  const [interactionState, setInteractionState] = useState<'active' | 'grace' | 'none'>('none');
  const nectarRef = useRef<HTMLDivElement>(null);
  const dockEnabledInitial = useRef(true);
  const dockModeInitial = useRef(true);
  const notchModeInitial = useRef(true);

  const [nectarMode, setNectarMode] = useState<'music' | 'calendar' | 'command-center' | 'status' | 'shelf' | 'agent'>('status');
  const tourActive = false;

  const [activeTopTab, setActiveTopTab] = useState<TopTabId>(() => {
    const saved = localStorage.getItem("nectar-active-top-tab") as TopTabId | null;
    return saved && DEFAULT_TAB_ORDER.includes(saved) ? saved : "Dashboard";
  });

  const stickerDialogOpenRef = useRef(false);

  const [topTabOrder, setTopTabOrder] = useState<TopTabId[]>(() =>
    parseTopTabOrder(localStorage.getItem("nectar-top-tab-order"))
  );
  const [dashboardEditMode, setDashboardEditMode] = useState(false);

  const handleSelectTopTab = (tab: TopTabId) => {
    setCcView("main");
    setDashboardEditMode(false);
    setActiveTopTab(tab);
    localStorage.setItem("nectar-active-top-tab", tab);
    invoke("save_setting", { key: "nectar-active-top-tab", value: tab }).catch(() => {});
  };

  const handleOpenSettings = () => {
    invoke("open_settings_window").catch(() => {});
  };

  const handleReorderTopTab = (newOrder: TopTabId[]) => {
    setTopTabOrder(newOrder);
    try {
      const val = JSON.stringify(newOrder);
      localStorage.setItem("nectar-top-tab-order", val);
      invoke("save_setting", { key: "nectar-top-tab-order", value: val }).catch(() => {});
    } catch {}
  };

  const handleToggleWifi = useCallback(() => {
    const next = !(wifiStatus?.enabled ?? false);
    setWifiStatus((prev) => (prev ? { ...prev, enabled: next, connected: next ? prev.connected : false } : { enabled: next, connected: false }));
    invoke("set_wifi_state", { enabled: next })
      .then(() => {
        window.setTimeout(() => {
          invoke<WifiStatus>("get_wifi_status").then(setWifiStatus).catch(() => {});
        }, 650);
        window.setTimeout(() => {
          invoke<WifiStatus>("get_wifi_status").then(setWifiStatus).catch(() => {});
        }, 1800);
      })
      .catch(() => {});
  }, [wifiStatus]);

  const handleToggleBatterySaver = useCallback(() => {
    const next = !batterySaverEnabled;
    setBatterySaverEnabled(next);
    invoke<boolean>("set_battery_saver_state", { enabled: next })
      .then((actual) => setBatterySaverEnabled(actual))
      .catch(() => {
        invoke("open_battery_saver_settings").catch(() => {});
      });
  }, [batterySaverEnabled]);

  const isAnyInteraction = isHovered || isNotchHovered || isEdgeHovered;
  const isHidden = hotkeyHidden || ((notchMode === 'smart' || notchMode === 'peek') && isFullscreen) ||
    (!startupAnimating && !tourActive && !(agentActivity && isNotchWindow) && (
      (notchMode === 'smart' && isOverlapped && interactionState === 'none') ||
      (notchMode === 'peek' && interactionState === 'none' && !eventPeek)
    ));

  useEffect(() => {
    if (isAnyInteraction) {
      setInteractionState('active');
    } else if (interactionState !== 'none') {
      setInteractionState('grace');
      const timer = setTimeout(() => setInteractionState('none'), 800);
      return () => clearTimeout(timer);
    }
  }, [isAnyInteraction]);

  useEffect(() => {
    if (isNotchWindow) {
      invoke('set_notch_hovered', { hovered: isNotchHovered }).catch(() => { });
    }
  }, [isNotchHovered, isNotchWindow]);

  const [helloEnabled, setHelloEnabled] = useState(
    () => localStorage.getItem("nectar-hello-enabled") !== "false"
  );
  const [customDeviceName, setCustomDeviceName] = useState(
    () => localStorage.getItem("custom_device_name") || ""
  );
  const [userDisplayName, setUserDisplayName] = useState("Windows User");
  const [showHello, setShowHello] = useState(false);
  const [helloRunKey, setHelloRunKey] = useState(0);
  const helloTimerRef = useRef<number | null>(null);
  const helloEnabledRef = useRef(helloEnabled);
  helloEnabledRef.current = helloEnabled;
  const statusHelloRef = useRef<HTMLDivElement>(null);

  // Tell the backend when the notch is hidden (smart/peek) so it stays click-through.
  useEffect(() => {
    if (isNotchWindow) {
      invoke('set_notch_hidden', { hidden: (!isVisible || isHidden) && !showHello }).catch(() => { });
    }
  }, [isVisible, isHidden, isNotchWindow, showHello]);

  const dismissHello = useCallback(() => {
    if (helloTimerRef.current !== null) {
      window.clearTimeout(helloTimerRef.current);
      helloTimerRef.current = null;
    }
    setShowHello(false);
  }, []);

  const playHello = useCallback((ignoreDisabled = false) => {
    if (!isNotchWindow || windowLabel !== "main") return;
    if (!ignoreDisabled && !helloEnabledRef.current) return;
    if (helloTimerRef.current !== null) {
      window.clearTimeout(helloTimerRef.current);
    }
    setHelloRunKey((k) => k + 1);
    setShowHello(true);
    helloTimerRef.current = window.setTimeout(() => {
      setShowHello(false);
      helloTimerRef.current = null;
    }, 2350);
  }, [isNotchWindow, windowLabel]);

  const playHelloRef = useRef(playHello);
  playHelloRef.current = playHello;

  useEffect(() => {
    if (!isNotchWindow) return;
    invoke<string>("get_user_display_name")
      .then((name) => {
        if (name) setUserDisplayName(name);
      })
      .catch(() => {});

    const unlistenHello = listen<string>("hello-welcome", (ev) => {
      playHelloRef.current(ev.payload === "preview");
    });
    return () => {
      unlistenHello.then((f) => f());
      if (helloTimerRef.current !== null) {
        window.clearTimeout(helloTimerRef.current);
        helloTimerRef.current = null;
      }
    };
  }, [isNotchWindow]);

  const [statusBarMode, setStatusBarMode] = useState(true);
  const [statusBarDropdownOpen, setStatusBarDropdownOpen] = useState(false);
  const [trayPopover, setTrayPopover] = useState<TrayPopoverKind | null>(null);
  const statusDropdownRef = useRef<HTMLDivElement>(null);
  const trayPopoverRef = useRef<HTMLDivElement>(null);
  const statusBarPinnedRef = useRef(false);
  const statusBarHoverOpenedAtRef = useRef(0);
  const statusBarCloseTimerRef = useRef<number | null>(null);

  const clearStatusBarCloseTimer = () => {
    if (statusBarCloseTimerRef.current !== null) {
      window.clearTimeout(statusBarCloseTimerRef.current);
      statusBarCloseTimerRef.current = null;
    }
  };

  const closeStatusBarDropdown = () => {
    clearStatusBarCloseTimer();
    statusBarPinnedRef.current = false;
    setStatusBarDropdownOpen(false);
    setCcView('main');
    setDashboardEditMode(false);
  };

  const handleToggleTrayPopover = (kind: TrayPopoverKind) => {
    closeStatusBarDropdown();
    setTrayPopover((prev) => (prev === kind ? null : kind));
  };

  const scheduleStatusBarClose = () => {
    if (statusBarPinnedRef.current) return;
    clearStatusBarCloseTimer();
    statusBarCloseTimerRef.current = window.setTimeout(() => {
      if (!statusBarPinnedRef.current) {
        closeStatusBarDropdown();
      }
    }, 260);
  };

  useEffect(() => {
    const active = isNotchWindow && statusBarMode && (statusBarDropdownOpen || trayPopover !== null);
    invoke("set_status_bar_dropdown_open", { open: active }).catch(() => {});
  }, [isNotchWindow, statusBarMode, statusBarDropdownOpen, trayPopover]);

  useEffect(() => {
    if (!statusBarMode) return;
    const unlistenOutside = listen("status-bar-outside-click", () => {
      closeStatusBarDropdown();
      setTrayPopover(null);
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeStatusBarDropdown();
        setTrayPopover(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unlistenOutside.then((f) => f());
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [statusBarMode]);

  useEffect(() => {
    let lastSent = "";
    const updateRect = () => {
      if (!isNotchWindow) return;
      if (statusBarMode) {
        let next = {
          x: 0,
          y: 0,
          width: Math.round(window.innerWidth),
          height: 32,
        };
        const activePopoverEl =
          statusBarDropdownOpen && statusDropdownRef.current
            ? statusDropdownRef.current
            : trayPopover !== null && trayPopoverRef.current
              ? trayPopoverRef.current
              : null;
        if (activePopoverEl) {
          const r = activePopoverEl.getBoundingClientRect();
          next = {
            x: Math.round(r.left),
            y: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        } else if (showHello) {
          next = {
            x: 0,
            y: 0,
            width: Math.round(window.innerWidth),
            height: 60,
          };
        }
        const key = `${next.x},${next.y},${next.width},${next.height}`;
        if (key === lastSent) return;
        lastSent = key;
        invoke('update_notch_rect', { rect: next }).catch(() => { lastSent = ""; });
        return;
      }
      if (nectarRef.current) {
        const rect = nectarRef.current.getBoundingClientRect();
        const card = tourActive ? document.querySelector('.tour-bar')?.getBoundingClientRect() : undefined;
        const left = card ? Math.min(rect.left, card.left) : rect.left;
        const right = card ? Math.max(rect.right, card.right) : rect.right;
        const bottom = card ? Math.max(rect.bottom, card.bottom) : rect.bottom;
        const next = {
          x: Math.round(left),
          y: Math.round(rect.y),
          width: Math.round(right - left),
          height: Math.round(bottom - rect.y)
        };
        const key = `${next.x},${next.y},${next.width},${next.height}`;
        if (key === lastSent) return;
        lastSent = key;
        invoke('update_notch_rect', { rect: next }).catch(() => { lastSent = ""; });
      }
    };

    updateRect();
    window.addEventListener('resize', updateRect);
    const observer = new ResizeObserver(updateRect);
    if (nectarRef.current) observer.observe(nectarRef.current);
    if (statusDropdownRef.current) observer.observe(statusDropdownRef.current);
    if (trayPopoverRef.current) observer.observe(trayPopoverRef.current);
    if (statusHelloRef.current) observer.observe(statusHelloRef.current);

    const poll = setVisibleInterval(updateRect, 500);

    return () => {
      window.removeEventListener('resize', updateRect);
      observer.disconnect();
      clearInterval(poll);
    };
  }, [isExpanded, isHidden, windowLabel, scale, tourActive, statusBarMode, statusBarDropdownOpen, trayPopover, activeTopTab, showHello]);

  useEffect(() => {
    if (!windowLabel) return;

    // Only animate the main top-bar
    if (windowLabel !== 'main') {
      setIsReady(true);
      setIsImpacted(true);
      setIsExpanded(true);
      return;
    }

    const proceedWithStartup = () => {
      const checkVisibility = async () => {
        try {
          const win = getCurrentWebviewWindow();
          const visible = await win.isVisible();
          if (visible) {
            setStartupAnimating(true);
            setIsReady(true);
            setTimeout(() => {
              setIsImpacted(true);
              setIsExpanded(true);
            }, 240);
            setTimeout(() => playHelloRef.current(false), 540);
            setTimeout(() => setStartupAnimating(false), 1500);
            return true;
          }
        } catch (e) { }
        return false;
      };

      let attempts = 0;
      const interval = setInterval(async () => {
        attempts++;
        if (attempts > 50 && attempts % 10 !== 0) return;
        if (await checkVisibility()) clearInterval(interval);
      }, 100);

      checkVisibility();
      return interval;
    };

    let interval: any;
    const syncTimer = setTimeout(() => { interval = proceedWithStartup(); }, 50);
    return () => {
      clearTimeout(syncTimer);
      if (interval) clearInterval(interval);
    };
  }, [windowLabel]);

  // Settings state
  const [, setSettingsWeatherEnabled] = useState(() => localStorage.getItem("nectar-weather-enabled") === "true");
  const [settingsCalendarEnabled, setSettingsCalendarEnabled] = useState(() => localStorage.getItem("nectar-calendar-enabled") !== "false");
  const [settingsTimerEnabled, setSettingsTimerEnabled] = useState(
    () => (localStorage.getItem("nectar-timer-enabled") ?? localStorage.getItem("nectar-calendar-enabled")) !== "false",
  );
  const [settingsTimerSoundEnabled, setSettingsTimerSoundEnabled] = useState(
    () => localStorage.getItem("nectar-timer-sound-enabled") !== "false",
  );
  const [settingsTimerProgressEnabled, setSettingsTimerProgressEnabled] = useState(
    () => localStorage.getItem("nectar-notch-timer-progress") !== "false",
  );
  const [settingsStopwatchEnabled, setSettingsStopwatchEnabled] = useState(
    () => (localStorage.getItem("nectar-stopwatch-enabled") ?? localStorage.getItem("nectar-calendar-enabled")) !== "false",
  );
  const showClockColumn = settingsTimerEnabled || settingsStopwatchEnabled;
  const [settingsDualClockEnabled, setSettingsDualClockEnabled] = useState(() => localStorage.getItem("nectar-dual-clock-enabled") === "true");
  const [dualClockZone, setDualClockZone] = useState(() => localStorage.getItem("nectar-dual-clock-zone") || DEFAULT_DUAL_CLOCK_ZONE);
  const [dualClockLabel, setDualClockLabel] = useState(() => localStorage.getItem("nectar-dual-clock-label") || DEFAULT_DUAL_CLOCK_ZONE);
  const productivityEnabled = settingsCalendarEnabled || showClockColumn;
  const [settingsMusicModeEnabled, setSettingsMusicModeEnabled] = useState(() => localStorage.getItem("nectar-music-mode-enabled") !== "false");
  const [settingsMusicCompactNotch, setSettingsMusicCompactNotch] = useState(() => localStorage.getItem("nectar-music-compact-notch") !== "false");
  const [, setSettingsScrollVolume] = useState(() => localStorage.getItem("nectar-notch-scroll-volume") === "true");
  const [settingsShelfPersist, setSettingsShelfPersist] = useState(() => localStorage.getItem("nectar-shelf-persist") === "true");
  const [, setSettingsRememberMode] = useState(() => localStorage.getItem("nectar-notch-remember-mode") === "true");
  const [panelControlCenter, setPanelControlCenter] = useState(() => localStorage.getItem("nectar-panel-control-center-enabled") !== "false");
  const [panelShelf, setPanelShelf] = useState(() => localStorage.getItem("nectar-panel-shelf-enabled") !== "false");
  const [panelOrder, setPanelOrder] = useState(() => parsePanelOrder(localStorage.getItem("nectar-panel-order")));
  const [settingsVisualizerEnabled, setSettingsVisualizerEnabled] = useState(() => localStorage.getItem("nectar-visualizer-enabled") !== "false");
  const [, setSettingsAlbumArtEnabled] = useState(() => localStorage.getItem("nectar-media-album-art-enabled") !== "false");
  const [settingsAmbienceEnabled, setSettingsAmbienceEnabled] = useState(() => localStorage.getItem("nectar-media-ambience-enabled") !== "false");
  const [, setSettingsCompactGlowEnabled] = useState(() => localStorage.getItem("nectar-media-compact-glow-enabled") !== "false");
  const [settingsArtworkTheme, setSettingsArtworkTheme] = useState(() => localStorage.getItem("nectar-media-artwork-theme") === "true");
  const [mediaLayout, setMediaLayout] = useState<'classic' | 'compact'>(() => (localStorage.getItem("nectar-media-layout") as 'classic' | 'compact') || 'classic');
  const [, setCompactVolumeExpanded] = useState(false);

  // Album-art color grading: extract the palette once per artwork URL and cache
  // it (Rust re-emits the same data URL for the same track, see services.rs).
  // Kept active regardless of global artwork theme so Control Center Media card always tints.
  useEffect(() => {
    if (!albumArtUrl) {
      setMusicTheme(FALLBACK_THEME);
      return;
    }
    const cached = musicThemeCache.current.get(albumArtUrl);
    if (cached) {
      setMusicTheme(cached);
      return;
    }
    let cancelled = false;
    artTheme(albumArtUrl).then((theme) => {
      musicThemeCache.current.set(albumArtUrl, theme);
      if (!cancelled) setMusicTheme(theme);
    });
    return () => {
      cancelled = true;
    };
  }, [albumArtUrl]);

  const refreshNotchMode = () => {
    invoke<string>('get_notch_mode_for_window').then(setNotchMode).catch(() => {});
  };

  const refreshDockMode = () => {
    invoke<string>('get_dock_mode_for_window').then(setDockMode).catch(() => {});
  };

  useEffect(() => {
    const unlisten = listen("monitors-changed", () => { refreshNotchMode(); refreshDockMode(); });
    return () => { unlisten.then(f => f()); };
  }, []);

  useEffect(() => {
    if (!windowLabel) return;

    invoke("load_settings").then((settings: any) => {
      const getVal = (key: string, fallback: string | null = null) => {
        const val = settings[key];
        if (val !== undefined && val !== null) return String(val);
        const local = localStorage.getItem(key);
        if (local !== null) return local;
        return fallback;
      };

      setSettingsWeatherEnabled(getVal("nectar-weather-enabled", "false") === "true");
      setSettingsCalendarEnabled(getVal("nectar-calendar-enabled", "true") !== "false");
      setSettingsTimerEnabled((getVal("nectar-timer-enabled") ?? getVal("nectar-calendar-enabled", "true")) !== "false");
      setSettingsTimerSoundEnabled(getVal("nectar-timer-sound-enabled", "true") !== "false");
      setSettingsStopwatchEnabled((getVal("nectar-stopwatch-enabled") ?? getVal("nectar-calendar-enabled", "true")) !== "false");
      setSettingsDualClockEnabled(getVal("nectar-dual-clock-enabled", "false") === "true");
      setDualClockZone(getVal("nectar-dual-clock-zone") || DEFAULT_DUAL_CLOCK_ZONE);
      setDualClockLabel(getVal("nectar-dual-clock-label") || DEFAULT_DUAL_CLOCK_ZONE);
      setSettingsMusicModeEnabled(getVal("nectar-music-mode-enabled", "true") !== "false");
      setSettingsMusicCompactNotch(getVal("nectar-music-compact-notch", "true") !== "false");
      const viz = getVal("nectar-media-visualizer-enabled") ?? getVal("nectar-visualizer-enabled", "true");
      setSettingsVisualizerEnabled(viz !== "false");
      setSettingsAlbumArtEnabled(getVal("nectar-media-album-art-enabled", "true") !== "false");
      setSettingsAmbienceEnabled(getVal("nectar-media-ambience-enabled", "true") !== "false");
      setSettingsCompactGlowEnabled(getVal("nectar-media-compact-glow-enabled", "true") !== "false");
      setSettingsArtworkTheme(getVal("nectar-media-artwork-theme", "false") === "true");
      setStatusBarMode(true);
      setHelloEnabled(getVal("nectar-hello-enabled", "true") !== "false");
      const devName = getVal("custom_device_name", "") ?? "";
      setCustomDeviceName(devName);
      localStorage.setItem("custom_device_name", devName);
      setTimeFormat24h(getVal("nectar-time-format-24h") === "true");
      setSettingsLegacyMode(false);
      setDndEnabled(getVal("nectar-dnd-enabled", "false") === "true");
      const savedTabOrder = getVal("nectar-top-tab-order");
      if (savedTabOrder) setTopTabOrder(parseTopTabOrder(String(savedTabOrder)));
      const scrollVolume = getVal("nectar-notch-scroll-volume") === "true";
      localStorage.setItem("nectar-notch-scroll-volume", String(scrollVolume));
      setSettingsScrollVolume(scrollVolume);

      const thresholdStr = getVal("nectar-low-battery-threshold", "20");
      if (thresholdStr) setLowBatteryThreshold(parseInt(thresholdStr as string));

      refreshNotchMode();
      refreshDockMode();

      if (windowLabel === 'main') {
        const firstRun = localStorage.getItem("nectar-first-run") === null;
        if (firstRun) {
          import("@tauri-apps/plugin-autostart").then(({ enable, isEnabled }) => {
            isEnabled().then(enabled => {
              if (!enabled) enable().catch(() => { });
            });
          });
          localStorage.setItem("nectar-first-run", "done");
        }
        const rawDockMode = getVal("nectar-dock-mode", "smart") as string;
        const dockMode = rawDockMode === "auto-hide" ? "smart" : rawDockMode;
        const syncWindows = async () => {
          const dockEnabled = getVal("nectar-dock-enabled", "true") === "true";
          const resolvedNotchMode = await invoke<string>('get_notch_mode_for_window').catch(() => "fixed");
          await Promise.all([
            dockEnabled ? invoke("init_dock", { mode: dockMode }) : Promise.resolve(),
            invoke("change_notch_mode", { mode: resolvedNotchMode }),
          ]);
          await invoke("sync_appbar");
        };

        const dockEnabled = getVal("nectar-dock-enabled", "true") === "true";
        const runDockInit = () => {
          // 1. Snappy initial sync
          setTimeout(syncWindows, 400);
          // 2. Safety-net dock retry
          if (dockEnabled) {
            setTimeout(() => invoke("init_dock", { mode: dockMode }).catch(() => {}), 1500);
          }
          // 3. Layout corrections
          setTimeout(() => invoke("sync_appbar"), 1000);
          setTimeout(() => invoke("sync_appbar"), 2500);
          setTimeout(() => invoke("sync_appbar"), 5000);
        };

        runDockInit();
      }

      const scaleVal = getVal("nectar-scale");
      if (scaleVal !== null) setScale(parseFloat(scaleVal));

      setNetWidgetMode(getVal("nectar-net-widget-mode") === "status" ? "status" : "speed");

      const widgetsVal = getVal("nectar-status-widgets");
      if (widgetsVal) {
        try {
          const parsed = JSON.parse(widgetsVal);
          if (parsed && Array.isArray(parsed.left) && Array.isArray(parsed.right)) {
            const sanitized = sanitizeStatusWidgetConfig(parsed);
            setStatusWidgets(sanitized);
            if (parsed.left.includes("clock") || parsed.right.includes("clock")) {
              invoke("save_setting", { key: "nectar-status-widgets", value: JSON.stringify(sanitized) }).catch(() => {});
            }
          }
        } catch {}
      }
    }).catch(console.error);
  }, [windowLabel]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Disable context menu globally
    const preventContext = (e: MouseEvent) => e.preventDefault();
    document.addEventListener('contextmenu', preventContext);

    const unlistenVisibility = listen<boolean>("visibility-change", (event) => {
      setIsVisible(event.payload);
    });

    // Only this notch's events, the other monitor's notch shouldn't react.
    const thisWindow = getCurrentWebviewWindow();

    const unlistenNotchOverlap = thisWindow.listen<boolean>("notch-overlap", (event) => {
      setIsOverlapped(event.payload);
    });

    const unlistenNotchEdgeHover = thisWindow.listen<boolean>("notch-edge-hover", (event) => {
      setIsEdgeHovered(event.payload);
    });

    const unlistenHotkey = listen("notch-hotkey-toggle", () => {
      setHotkeyHidden(prev => !prev);
      setIsEdgeHovered(false);
      setIsNotchHovered(false);
    });

    const unlistenNotchFullscreen = thisWindow.listen<boolean>("notch-fullscreen", (event) => {
      setIsFullscreen(event.payload);
      if (event.payload) {
        setIsEdgeHovered(false);
        setIsNotchHovered(false);
      }
    });

    const unlistenSettingsReset = listen("settings-reset", () => {
      localStorage.clear();
      window.location.reload();
    });

    return () => {
      unlistenVisibility.then(f => f());
      unlistenNotchOverlap.then(f => f());
      unlistenNotchEdgeHover.then(f => f());
      unlistenNotchFullscreen.then(f => f());
      unlistenHotkey.then(f => f());
      unlistenSettingsReset.then(f => f());
      document.removeEventListener('contextmenu', preventContext);
    };
  }, [windowLabel]);

  // Settings sync — consolidated dispatch for all settings events
  useSettingsSync(
    {
      "nectar-weather-enabled": setSettingsWeatherEnabled,
      "nectar-calendar-enabled": setSettingsCalendarEnabled,
      "nectar-timer-enabled": setSettingsTimerEnabled,
      "nectar-timer-sound-enabled": setSettingsTimerSoundEnabled,
      "nectar-notch-timer-progress": setSettingsTimerProgressEnabled,
      "nectar-stopwatch-enabled": setSettingsStopwatchEnabled,
      "nectar-dual-clock-enabled": setSettingsDualClockEnabled,
      "nectar-dual-clock-zone": (value) => setDualClockZone(String(value)),
      "nectar-dual-clock-label": (value) => setDualClockLabel(String(value)),
      "nectar-music-mode-enabled": setSettingsMusicModeEnabled,
      "nectar-music-compact-notch": setSettingsMusicCompactNotch,
      "nectar-notch-scroll-volume": setSettingsScrollVolume,
      "nectar-shelf-persist": setSettingsShelfPersist,
      "nectar-notch-remember-mode": setSettingsRememberMode,
      "nectar-panel-control-center-enabled": (v) => setPanelControlCenter(v !== false && v !== "false"),
      "nectar-panel-shelf-enabled": (v) => setPanelShelf(v !== false && v !== "false"),
      "nectar-panel-order": (v) => setPanelOrder(parsePanelOrder(v === null ? null : String(v))),
      "nectar-top-tab-order": (v) => setTopTabOrder(parseTopTabOrder(v === null ? null : String(v))),
      "nectar-dnd-enabled": setDndEnabled,
      "nectar-media-visualizer-enabled": setSettingsVisualizerEnabled,
      "nectar-visualizer-enabled": setSettingsVisualizerEnabled,
      "nectar-media-album-art-enabled": setSettingsAlbumArtEnabled,
      "nectar-media-ambience-enabled": setSettingsAmbienceEnabled,
      "nectar-media-compact-glow-enabled": setSettingsCompactGlowEnabled,
      "nectar-media-artwork-theme": setSettingsArtworkTheme,
      "nectar-media-layout": setMediaLayout,
      "nectar-status-bar-mode": () => {
        setStatusBarMode(true);
      },
      "nectar-hello-enabled": (v) => setHelloEnabled(v !== false && v !== "false"),
      "custom_device_name": (v) => setCustomDeviceName(v === null || v === undefined ? "" : String(v)),
      "nectar-scale": setScale,
      "nectar-low-battery-threshold": setLowBatteryThreshold,
      "nectar-dock-enabled": setDockEnabled,
      "nectar-dock-mode": refreshDockMode,
      "nectar-dock-mode-by-monitor": refreshDockMode,
      "nectar-dock-monitor-mode": refreshDockMode,
      "nectar-dock-monitor-id": refreshDockMode,
      "nectar-notch-mode": refreshNotchMode,
      "nectar-notch-mode-by-monitor": refreshNotchMode,
      "nectar-notch-monitor-mode": refreshNotchMode,
      "nectar-notch-monitor-id": refreshNotchMode,
      "nectar-net-widget-mode": (value) => setNetWidgetMode(value === "status" ? "status" : "speed"),
      "nectar-status-widgets": (value) => {
        try {
          const parsed = JSON.parse(value);
          if (parsed && Array.isArray(parsed.left) && Array.isArray(parsed.right)) {
            setStatusWidgets(sanitizeStatusWidgetConfig(parsed));
          }
        } catch {}
      },
      "nectar-time-format-24h": setTimeFormat24h,
      "nectar-legacy-mode": setSettingsLegacyMode,
    },
    [windowLabel]
  );

  // Side effects: dock-enabled (skip first render — startup code handles initial state)
  useEffect(() => {
    if (windowLabel !== 'main') return;
    if (dockEnabledInitial.current) { dockEnabledInitial.current = false; return; }
    if (dockEnabled) {
      invoke("init_dock", { mode: localStorage.getItem("nectar-dock-mode") || "smart" });
    } else {
      invoke("toggle_dock", { enable: false });
    }
    setTimeout(() => invoke("sync_appbar"), 200);
  }, [dockEnabled, windowLabel]);

  // Side effects: dock-mode (skip first render)
  useEffect(() => {
    if (windowLabel !== 'main') return;
    if (dockModeInitial.current) { dockModeInitial.current = false; return; }
    invoke("change_dock_mode", { mode: dockMode });
    setTimeout(() => invoke("sync_appbar"), 200);
  }, [dockMode, windowLabel]);

  // Side effects: notch-mode (skip first render)
  useEffect(() => {
    if (windowLabel !== 'main') return;
    if (notchModeInitial.current) { notchModeInitial.current = false; return; }
    invoke("change_notch_mode", { mode: notchMode });
  }, [notchMode, windowLabel]);

  const tourSignal = useCallback((_kind: string) => {}, []);
  const tourSignalRef = useRef(tourSignal);
  tourSignalRef.current = tourSignal;

  useEffect(() => {
    if (ccView !== 'main') tourSignalRef.current('cc');
  }, [ccView]);

  useEffect(() => {
    if (ccView !== 'main' && !isHovered) setCcView('main');
  }, [ccView, isHovered]);
  const caldav = useCaldav();

  // Window height is now kept constant to prevent rendering layout lag and sharp corners

  const wheelAccumRef = useRef(0);
  const wheelIdleTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const WHEEL_STEP_THRESHOLD = 60;
  const WHEEL_IDLE_RESET_MS = 180;

  // Music shifts position based on playing state:
  // Playing: command-center → music → status → calendar (active, near command-center)
  // Paused:  command-center → status → music → calendar (secondary, after status)
  const availableNotchModes = () => {
    const musicBeforeStatus = isPlaying && mediaInfo.has_media && settingsMusicModeEnabled;
    const modes: ('command-center' | 'status' | 'music' | 'calendar' | 'shelf')[] = panelOrder
      ? [...panelOrder]
      : musicBeforeStatus
        ? ['music', 'status', 'shelf']
        : ['status', 'music', 'shelf'];
    return modes.filter(m => {
      if (m === 'music' && (!settingsMusicModeEnabled || !mediaInfo.has_media)) return false;
      if (m === 'calendar' || m === 'command-center') return false;
      if (m === 'shelf' && (!isNotchWindow || settingsLegacyMode || !panelShelf)) return false;
      return true;
    });
  };

  const handleWheel = (e: React.WheelEvent) => {
    const target = e.target as HTMLElement;
    const scroller = target.closest('.cal-scroll, .cv-list, .ncal-agenda, .ncal-day-list, .cc-gallery-drawer') as HTMLElement | null;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) return;

    if (!isHovered) return;

    // Use absolute values to detect horizontal swipe gestures on trackpad
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 2) return; // Ignore near-zero noise

    wheelAccumRef.current += delta;
    if (wheelIdleTimeoutRef.current) clearTimeout(wheelIdleTimeoutRef.current);
    wheelIdleTimeoutRef.current = setTimeout(() => { wheelAccumRef.current = 0; }, WHEEL_IDLE_RESET_MS);

    if (Math.abs(wheelAccumRef.current) < WHEEL_STEP_THRESHOLD) return;
    const direction = wheelAccumRef.current > 0 ? 1 : -1;
    wheelAccumRef.current = 0;

    if (nectarMode !== 'shelf' && nectarMode !== 'agent') {
      const idx = topTabOrder.indexOf(activeTopTab);
      if (idx !== -1) {
        const nextIdx = (idx + direction + topTabOrder.length) % topTabOrder.length;
        handleSelectTopTab(topTabOrder[nextIdx]);
      }
      return;
    }

    const availableModes = availableNotchModes();

    if (nectarMode === 'agent') { if (availableModes[0]) setNectarMode(availableModes[0]); return; }
    const currentIndex = availableModes.indexOf(nectarMode);
    if (currentIndex === -1) return;

    const nextIndex = (currentIndex + direction + availableModes.length) % availableModes.length;
    const nextMode = availableModes[nextIndex];
    manualMusicRef.current = nextMode === 'music';
    setNectarMode(nextMode);
    tourSignal('panel');
  };



  // Timer state
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [timerTotalSeconds, setTimerTotalSeconds] = useState(0);
  const [isTimerRunning, setIsTimerRunning] = useState(false);
  const [isCompactTimerVisible, setIsCompactTimerVisible] = useState(false);
  const [isTimerFinished, setIsTimerFinished] = useState(false);
  const timerIntervalRef = useRef<any>(null);

  const formatTimerTime = (totalSeconds: number) => {
    const mins = Math.floor(Math.abs(totalSeconds) / 60);
    const secs = Math.abs(totalSeconds) % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const startTimerSeconds = (seconds: number) => {
    // Unlock audio on this click so the chime can play later.
    getTimerChimeCtx();
    setTimerTotalSeconds(seconds);
    setTimerSeconds(seconds);
    setIsTimerRunning(true);
    setIsTimerFinished(false);
  };

  const toggleTimer = () => {
    if (!isTimerRunning) {
      getTimerChimeCtx();
      if (timerTotalSeconds === 0 && timerSeconds > 0) {
        setTimerTotalSeconds(timerSeconds);
      }
    }
    setIsTimerRunning(!isTimerRunning);
  };
  const resetTimer = () => {
    setIsTimerRunning(false);
    setTimerSeconds(0);
    setTimerTotalSeconds(0);
    setIsTimerFinished(false);
  };

  const timerProgressRatio = timerTotalSeconds > 0
    ? Math.min(1, Math.max(0, (timerTotalSeconds - timerSeconds) / timerTotalSeconds))
    : (isTimerFinished ? 1 : 0);
  const timerProgressPercent = Math.round(timerProgressRatio * 1000) / 10;
  const showTimerProgressBar = settingsTimerProgressEnabled && settingsTimerEnabled && (
    (timerTotalSeconds > 0 && (isTimerRunning || timerSeconds > 0)) || isTimerFinished
  );

  const stopwatch = useStopwatch();

  useEffect(() => {
    if (!settingsTimerEnabled) resetTimer();
  }, [settingsTimerEnabled]);

  useEffect(() => {
    if (!settingsStopwatchEnabled) stopwatch.reset();
  }, [settingsStopwatchEnabled]);

  useEffect(() => {
    if (isTimerRunning && timerSeconds > 0) {
      timerIntervalRef.current = setInterval(() => {
        setTimerSeconds(s => s - 1);
      }, 1000);
    } else if (isTimerRunning && timerSeconds === 0) {
      setIsTimerRunning(false);
      setIsTimerFinished(true);
    }
    return () => {
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
    };
  }, [isTimerRunning, timerSeconds === 0]);

  // On finish: chime, and peek the notch.
  const prevTimerFinishedRef = useRef(false);
  useEffect(() => {
    if (isTimerFinished && !prevTimerFinishedRef.current) {
      if (settingsTimerSoundEnabled && !dndEnabled) playTimerChime();
      if (notchMode === 'peek' && !dndEnabled) triggerEventPeek(6000);
    }
    prevTimerFinishedRef.current = isTimerFinished;
  }, [isTimerFinished, settingsTimerSoundEnabled, dndEnabled, notchMode, triggerEventPeek]);

  useEffect(() => {
    if (!isTimerFinished) return;
    const dismiss = setTimeout(resetTimer, 6000);
    return () => clearTimeout(dismiss);
  }, [isTimerFinished]);

  const lastTrackRef = useRef<string | null>(null);
  const lastPlayingRef = useRef<boolean>(false);
  const manualMusicRef = useRef<boolean>(false);

  // Auto-switch to music mode only when a *new* track starts while playing,
  // or when playback transitions from paused to playing.
  useEffect(() => {
    const isNewTrackWhilePlaying = mediaInfo.title !== lastTrackRef.current && isPlaying;
    const justStartedPlaying = isPlaying && !lastPlayingRef.current;

    // Peek notch on media events (play start or track change)
    if (notchMode === 'peek' && (isNewTrackWhilePlaying || justStartedPlaying)) {
      triggerEventPeek(3000);
    }

    if (settingsMusicModeEnabled && settingsMusicCompactNotch && mediaInfo.has_media && isPlaying
        && nectarMode === 'status' && !isHovered && (isNewTrackWhilePlaying || justStartedPlaying)) {
      manualMusicRef.current = false;
      setNectarMode('music');
    }

    lastTrackRef.current = mediaInfo.title;
    lastPlayingRef.current = isPlaying;
  }, [mediaInfo.has_media, isPlaying, mediaInfo.title, settingsMusicModeEnabled, settingsMusicCompactNotch, isHovered, nectarMode, notchMode, triggerEventPeek]);

  // Auto-switch back from music if music stops for 5 seconds
  // Skip if user manually scrolled to music mode
  useEffect(() => {
    let timer: any;
    if (!isPlaying && nectarMode === 'music' && !manualMusicRef.current) {
      timer = setTimeout(() => {
        setNectarMode('status');
      }, 5000);
    }
    return () => clearTimeout(timer);
  }, [isPlaying, nectarMode]);

  useEffect(() => {
    if (!productivityEnabled && nectarMode === 'calendar') {
      setNectarMode('status');
    }
  }, [productivityEnabled, nectarMode]);

  useEffect(() => {
    if (!settingsMusicModeEnabled && nectarMode === 'music') {
      setNectarMode('status');
    }
  }, [settingsMusicModeEnabled, nectarMode]);

  useEffect(() => {
    if (!settingsMusicCompactNotch && nectarMode === 'music' && !isHovered) {
      setNectarMode('status');
    }
  }, [settingsMusicCompactNotch, nectarMode, isHovered]);

  useEffect(() => {
    if (settingsMusicModeEnabled && settingsMusicCompactNotch && mediaInfo.has_media && isPlaying && nectarMode === 'status' && !isHovered) {
      setNectarMode('music');
    }
  }, [settingsMusicModeEnabled, settingsMusicCompactNotch, mediaInfo.has_media, isPlaying, nectarMode, isHovered]);

  // Update time
  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      if (settingsDualClockEnabled) {
        setTime(
          now.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            hour12: !timeFormat24h,
          })
        );
        setDualTime(formatZoneTime(now, dualClockZone, !timeFormat24h));
        setDualDayShift(zoneDayShift(now, dualClockZone));
      }
    };

    updateTime();
    const interval = setVisibleInterval(updateTime, 1000);

    // Toggle compact timer view every 5 seconds if running
    let timerToggleInterval: any;
    if ((isTimerRunning || stopwatch.running) && nectarMode !== 'calendar') {
      timerToggleInterval = setVisibleInterval(() => {
        setIsCompactTimerVisible(prev => !prev);
      }, 5000);
    } else {
      setIsCompactTimerVisible(false);
    }

    return () => {
      clearInterval(interval);
      if (timerToggleInterval) clearInterval(timerToggleInterval);
    };
  }, [isTimerRunning, stopwatch.running, nectarMode, timeFormat24h, settingsDualClockEnabled, dualClockZone]);

  // Battery API
  useEffect(() => {
    let battery: any = null;

    const initBattery = async () => {
      try {
        battery = await (navigator as any).getBattery();

        const updateBattery = () => {
          setBatteryLevel(Math.round(battery.level * 100));
          setIsCharging(battery.charging);
          const seconds = battery.charging ? battery.chargingTime : battery.dischargingTime;
          setBatterySecondsLeft(Number.isFinite(seconds) ? seconds : null);
        };

        updateBattery();

        battery.addEventListener("levelchange", updateBattery);
        battery.addEventListener("chargingchange", updateBattery);
        battery.addEventListener("chargingtimechange", updateBattery);
        battery.addEventListener("dischargingtimechange", updateBattery);

        return () => {
          battery.removeEventListener("levelchange", updateBattery);
          battery.removeEventListener("chargingchange", updateBattery);
          battery.removeEventListener("chargingtimechange", updateBattery);
          battery.removeEventListener("dischargingtimechange", updateBattery);
        };
      } catch (e) {
        // Battery API not supported
      }
    };

    initBattery();
  }, []);

  // Listen for Volume Changes
  useEffect(() => {
    const unlisten = listen<{ volume: number; is_muted: boolean }>("volume-change", (event) => {
      setVolume(event.payload.volume);
      setIsMuted(event.payload.is_muted);
    });
    const unlistenAudio = listen<AudioOutputInfo>("audio-output-changed", (event) => {
      setAudioOutput(event.payload);
    });
    return () => {
      unlisten.then(fn => fn());
      unlistenAudio.then(fn => fn());
    };
  }, []);

  // Wi-Fi has three states (off, on, connected) and the radio state can't tell them apart.
  // Returns false so startup can retry.
  const refreshWifiStatus = useCallback(async (): Promise<boolean> => {
    try {
      setWifiStatus(await invoke<WifiStatus>("get_wifi_status"));
      return true;
    } catch {
      return false;
    }
  }, []);

  // Seed the Wi-Fi status icon once on startup (retry briefly if WLAN service is starting).
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const initializeWifiStatus = async (attempt: number) => {
      const loaded = await refreshWifiStatus();
      if (!loaded && !cancelled && attempt < 3) {
        retryTimer = setTimeout(() => void initializeWifiStatus(attempt + 1), (attempt + 1) * 1000);
      }
    };
    void initializeWifiStatus(0);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [refreshWifiStatus]);

  // Refresh lightweight Wi-Fi status ONLY when window regains focus (no background Wi-Fi polling loop).
  useEffect(() => {
    const onFocus = () => void refreshWifiStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshWifiStatus]);

  // Load battery saver, volume, and brightness state on mount
  useEffect(() => {
    invoke<boolean>("get_battery_saver_state").then(setBatterySaverEnabled).catch(() => { });
    invoke<boolean>("has_battery").then((present) => {
      setHasBattery(present);
      localStorage.setItem("nectar-has-battery", String(present));
    }).catch(() => { });
    invoke<{ volume: number; is_muted: boolean }>("get_volume_state")
      .then((state) => { setVolume(state.volume); setIsMuted(state.is_muted); })
      .catch(() => { });
    invoke<AudioOutputInfo>("get_default_audio_output")
      .then(setAudioOutput)
      .catch(() => { });
    invoke<number>("get_brightness").then(setCurrentBrightness).catch(() => { });

    const interval = setVisibleInterval(() => {
      invoke<boolean>("get_battery_saver_state").then(setBatterySaverEnabled).catch(() => { });
    }, 15000);
    return () => clearInterval(interval);
  }, []);

  const isExpandedPanelActive = statusBarMode
    ? statusBarDropdownOpen
    : (isHovered && isExpanded && nectarMode !== 'shelf' && nectarMode !== 'agent');

  const needsSystemMetrics =
    isExpandedPanelActive ||
    [...statusWidgets.left, ...statusWidgets.right].some((id) =>
      id === "cpu" || id === "ram" || id === "disk" || id === "net"
    );

  useEffect(() => {
    if (!needsSystemMetrics) return;
    interface SystemMetrics {
      cpu: number;
      ram: number;
      disk_free_gb: number;
      net_up: number;
      net_down: number;
    }

    const fetchMetrics = () => {
      invoke<SystemMetrics>("get_system_metrics").then((m) => {
        setCpuUsage(m.cpu);
        setRamUsage(m.ram);
        setDiskSpace(m.disk_free_gb);
        setNetUpSpeed(m.net_up);
        setNetDownSpeed(m.net_down);
      }).catch((e) => console.warn("metrics:", e));
    };
    fetchMetrics();
    const interval = setVisibleInterval(fetchMetrics, 2000);
    return () => clearInterval(interval);
  }, [needsSystemMetrics]);

  // Listen for brightness changes
  useEffect(() => {
    const unlisten = listen<{ brightness: number }>("brightness-change", (event) => {
      setCurrentBrightness(event.payload.brightness);
    });
    return () => { unlisten.then(fn => fn()); };
  }, []);

  const [mediaSessions, setMediaSessions] = useState<MediaSession[]>([]);
  useEffect(() => {
    const unlisten = listen<typeof mediaSessions>("media-sessions", (event) => setMediaSessions(event.payload ?? []));
    return () => { unlisten.then(fn => fn()); };
  }, []);

  useEffect(() => {
    let clear: ReturnType<typeof setTimeout> | undefined;
    const unlisten = listen<AgentActivity | null>("agent-activity", (event) => {
      clearTimeout(clear);
      const next = event.payload;
      const key = next ? `${next.state}:${next.ask?.id ?? ""}` : "";
      if (windowLabelRef.current === 'main' && localStorage.getItem("nectar-dnd-enabled") !== "true" && next && key !== lastAgentKey.current && (next.state === 'needs_input' || next.state === 'done' || next.state === 'error')) {
        playAgentSound(next.state);
      }
      lastAgentKey.current = key;
      setAgentActivity((prev) => (next && prev?.ask && !next.ask && next.cancelled !== prev.ask.id && (next.state === 'working' || next.state === 'tool') ? prev : next));
      if (next && next.state === "done") clear = setTimeout(() => setAgentActivity(null), 8000);
    });
    return () => {
      clearTimeout(clear);
      unlisten.then((fn) => fn());
    };
  }, []);

  // Native Windows Media Controls - Listen for updates from background worker
  useEffect(() => {
    const applyMedia = (info: MediaInfo | null | undefined) => {
      if (!info) return;

      setMediaInfo(prev => {
        // Find if artwork changed by checking the first element
        const prevArt = prev.artwork?.[0];
        const nextArt = info.artwork?.[0];
        const artChanged = prevArt !== nextArt;

        if (prev.title === info.title &&
          prev.artist === info.artist &&
          prev.is_playing === info.is_playing &&
          prev.has_media === info.has_media &&
          !artChanged &&
          prev.position_ms === info.position_ms &&
          prev.duration_ms === info.duration_ms &&
          prev.seek_enabled === info.seek_enabled &&
          prev.position_updated_at === info.position_updated_at) {
          return prev;
        }

        // Update playing state separately for the hook triggers
        setIsPlaying(info.is_playing);

        if (info.artwork && info.artwork.length > 0) {
          const newArt = info.artwork[0];
          setAlbumArtUrl(prev => {
            if (prev !== newArt) {
              setAlbumArtKey(k => k + 1);
              return newArt;
            }
            return prev;
          });
        } else if (prev.title !== info.title || prev.artist !== info.artist) {
          setAlbumArtUrl(null);
        }

        return info.artwork && info.artwork.length > 0 ? info : { ...info, artwork: prev.artwork };
      });
    };
    const unlisten = listen<MediaInfo>("media-update", (event) => applyMedia(event.payload));
    invoke<MediaInfo | null>("get_media_info").then(applyMedia).catch(() => { });

    return () => {
      unlisten.then(fn => fn());
    };
  }, []);

  // Media controls via Tauri commands
  /* Unused saveAndBroadcast removed to fix TS build error */
  const togglePlayPause = useCallback(async () => {
    try {
      await invoke("media_play_pause");
      setIsPlaying(!isPlaying);
    } catch (e) {
      console.error("Failed to toggle play/pause:", e);
    }
  }, [isPlaying]);


  const skipNext = useCallback(async () => {
    try {
      await invoke("media_next");
    } catch (e) {
      console.error("Failed to skip next:", e);
    }
  }, []);

  const skipPrevious = useCallback(async () => {
    try {
      await invoke("media_previous");
    } catch (e) {
      console.error("Failed to skip previous:", e);
    }
  }, []);

  const sendVolume = useTrailingThrottle((newVol: number) => {
    invoke("set_volume", { volume: newVol }).catch(() => {});
  }, 50);

  const handleVolumeChange = useCallback((newVol: number) => {
    setVolume(newVol);
    // set_volume unmutes for any non-zero level.
    setIsMuted(newVol === 0);
    sendVolume(newVol);
    tourSignalRef.current('slider');
  }, [sendVolume]);

  const toggleCalendarMode = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isTimerFinished) {
      resetTimer();
      return;
    }
    if (!productivityEnabled) return;

    handleSelectTopTab("Workspaces");
    setIsHovered(true);
  };

  const cycleNotchMode = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isTimerFinished) {
      resetTimer();
      return;
    }
    if (nectarMode === 'agent') { const first = availableNotchModes()[0]; if (first) setNectarMode(first); return; }
    const modes = availableNotchModes();
    const index = modes.indexOf(nectarMode);
    if (index === -1 || modes.length < 2) return;
    const next = modes[(index + 1) % modes.length];
    manualMusicRef.current = next === 'music';
    setNectarMode(next);
  };

  const tip = (text: string | undefined) =>
    settingsLegacyMode
      ? { "data-tooltip": text }
      : { onMouseEnter: () => setWidgetTip(text ?? null), onMouseLeave: () => setWidgetTip(null) };

  const collapseAfterShelfDrag = () => {
    setIsHovered(false);
    setIsNotchHovered(false);
    setNectarMode(mediaInfo.has_media && isPlaying && settingsMusicCompactNotch ? 'music' : 'status');
  };
  const shelfDrag = useRef({ active: false, until: 0 });
  const shelfCollapseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shelfHoldsOpen = () => shelfDrag.current.active || Date.now() < shelfDrag.current.until;
  const deferShelfCollapse = () => {
    clearTimeout(shelfCollapseTimer.current);
    const wait = Math.max(0, shelfDrag.current.until - Date.now());
    shelfCollapseTimer.current = setTimeout(async () => {
      if (shelfHoldsOpen()) return;
      const over = await invoke<boolean>('pointer_over_notch').catch(() => false);
      if (!over) collapseAfterShelfDrag();
    }, wait);
  };
  const shelf = useShelf(windowLabel, isNotchWindow && !settingsLegacyMode && panelShelf, settingsShelfPersist, {
    onDragEnter: () => {
      setIsHovered(true);
      setIsNotchHovered(true);
      if (!isHovered || activeTopTab !== "Workspaces") {
        setNectarMode('shelf');
      }
    },
    onDragLeave: () => {
      if (isHovered && activeTopTab === "Workspaces" && nectarMode !== 'shelf') return;
      collapseAfterShelfDrag();
    },
    onDrop: () => {
      if (isHovered && activeTopTab === "Workspaces" && nectarMode !== 'shelf') return;
      setNectarMode('shelf');
    },
  });

  useEffect(() => {
    if ((nectarMode === 'command-center' && !panelControlCenter) || (nectarMode === 'shelf' && !panelShelf)) {
      setNectarMode('status');
    }
  }, [nectarMode, panelControlCenter, panelShelf]);

  useEffect(() => {
    if (nectarMode === 'agent' && !agentActivity) setNectarMode('status');
  }, [nectarMode, agentActivity]);

  // Music mode shows any time we have media info (playing or paused) and music mode setting is enabled
  const isMusicMode = mediaInfo.has_media && nectarMode === 'music' && settingsMusicModeEnabled;

  // Second clock beside the time
  const showDualClock = settingsDualClockEnabled && !settingsLegacyMode && dualTime !== "";
  const dualClockSize = useMemo(
    () => (showDualClock ? measureDualClock(time, dualClockLabel, dualTime, dualDayShift) : null),
    [showDualClock, time, dualClockLabel, dualTime, dualDayShift]
  );
  const dualClockExtra = dualClockSize?.extra ?? 0;
  const dualClockTooltip = useMemo(
    () => (showDualClock ? [dualClockLabel, zoneOffsetLabel(dualClockZone), zoneDifferenceLabel(dualClockZone)].filter(Boolean).join(" · ") : ""),
    // dualTime changes every minute, which picks up DST changes in either zone.
    [showDualClock, dualClockLabel, dualClockZone, dualTime]
  );

  // Calculate width dynamically based on enabled features
  const agentNeedsYou = !!agentActivity && isNotchWindow;
  const agentWings = !!agentActivity && isNotchWindow && !isHovered && (nectarMode === 'status' || isMusicMode);

  const expandedPanelWidth = () => 540;

  const expandedPanelHeight = () => {
    if (showConnections) return 260;
    return 156;
  };

  const widgetWidthEstimate = (id: string) =>
    id === "battery" ? 28 : id === "net" ? 68 : id === "disk" ? 54 : 50;

  const getDynamicWidth = () => {
    if (nectarMode === 'agent') return 340;
    if (nectarMode === 'shelf') return Math.max(300, Math.min(120 + shelf.items.length * 70, 460));
    if (isHovered) return expandedPanelWidth();
    if (showHello) return 170;
    if ((showPowerPulse || showLowBatteryPulse) && !isHovered) return 200;

    const leftExtra = statusWidgets.left.reduce((acc, id) => acc + widgetWidthEstimate(id), 0);
    const rightExtra = statusWidgets.right.reduce((acc, id) => acc + widgetWidthEstimate(id), 0);
    const sidePad = Math.max(leftExtra, rightExtra, 28);
    const baseW = Math.max(140, 84 + sidePad * 2);
    const w = baseW + dualClockExtra + (agentWings ? (isMusicMode ? 24 : 56) : 0);
    return Math.min(w, 420);
  };

  const getDynamicHeight = () => {
    if (!isExpanded || (isHidden && !showHello)) {
      return isImpacted ? 28.9 : 44.2;
    }
    if (nectarMode === 'agent') return agentActivity?.ask ? 184 : agentActivity?.detail ? 160 : 130;
    if (nectarMode === 'shelf') return shelf.items.length === 0 ? 96 : 176;
    if (isHovered) return expandedPanelHeight();
    if (showHello) return 56;
    return 36;
  };

  const handleStatusBarClockEnter = () => {
    clearStatusBarCloseTimer();
    setTrayPopover(null);
    if (!statusBarDropdownOpen) {
      statusBarHoverOpenedAtRef.current = Date.now();
      setStatusBarDropdownOpen(true);
    }
  };

  const handleStatusBarClockClick = () => {
    clearStatusBarCloseTimer();
    setTrayPopover(null);
    if (!statusBarDropdownOpen) {
      statusBarPinnedRef.current = true;
      setStatusBarDropdownOpen(true);
      return;
    }
    if (!statusBarPinnedRef.current && Date.now() - statusBarHoverOpenedAtRef.current < 450) {
      statusBarPinnedRef.current = true;
      return;
    }
    closeStatusBarDropdown();
  };

  const renderExpandedBento = () => (
    showConnections ? (
      <ConnectionsView
        kind={ccView}
        onBack={() => setCcView('main')}
        onOpenWindowsSettings={() => {
          invoke(ccView === 'wifi' ? 'open_wifi_settings' : ccView === 'audio' ? 'open_sound_settings' : 'open_bluetooth_settings');
        }}
        onWifiChanged={refreshWifiStatus}
        tip={tip}
      />
    ) : (
      <>
        <TopNavTabBar
          activeTab={activeTopTab}
          onSelectTab={handleSelectTopTab}
          tabOrder={topTabOrder}
          onReorder={handleReorderTopTab}
          onOpenSettings={handleOpenSettings}
        />
        <div className="top-nav-tab-view">
          <div key={activeTopTab} className="top-nav-tab-pane">
            {activeTopTab === "Dashboard" && (
              <DashboardTab
                mediaInfo={mediaInfo}
                albumArtUrl={albumArtUrl}
                isPlaying={isPlaying}
                onTogglePlayPause={togglePlayPause}
                onSkipPrevious={skipPrevious}
                onSkipNext={skipNext}
                batteryLevel={batteryLevel}
                isCharging={isCharging}
                weather={sharedWeather}
                caldav={caldav}
                hour12={!timeFormat24h}
                batterySaverEnabled={batterySaverEnabled}
                onToggleBatterySaver={handleToggleBatterySaver}
              />
            )}
            {activeTopTab === "Media" && (
              <MediaTab
                mediaInfo={mediaInfo}
                albumArtUrl={albumArtUrl}
                isPlaying={isPlaying}
                onTogglePlayPause={togglePlayPause}
                onSkipPrevious={skipPrevious}
                onSkipNext={skipNext}
                audioOutput={audioOutput}
                volume={displayVolume}
                onVolumeChange={handleVolumeChange}
                active={isExpandedPanelActive}
              />
            )}
            {activeTopTab === "Performance" && (
              <PerformanceTab
                active={isExpandedPanelActive}
                batteryLevel={batteryLevel}
                isCharging={isCharging}
                hasBattery={hasBattery}
              />
            )}
            {activeTopTab === "Workspaces" && (
              <WorkspacesTab
                timerEnabled={settingsTimerEnabled}
                stopwatchEnabled={settingsStopwatchEnabled}
                timerSeconds={timerSeconds}
                isTimerRunning={isTimerRunning}
                formatTimerTime={formatTimerTime}
                onStartTimer={startTimerSeconds}
                onToggleTimer={toggleTimer}
                onResetTimer={resetTimer}
                stopwatch={stopwatch}
              />
            )}
          </div>
        </div>
      </>
    )
  );

  const isCalendarMode = false;
  const isPanelOpen = isHovered;

  // Album tints the whole notch, collapsed pill included. The expanded state
  // reads --nectar-bg-expanded and the muted/border vars live on :root, so all
  // of them have to be overridden or the panel loses the tint when hovered.
  const withAlpha = (color: string, alpha: number | string) => {
    const m = /^rgb\((.+)\)$/.exec(color.trim());
    return m ? `rgb(${m[1]} / ${alpha})` : color;
  };
  const musicTint =
    isMusicMode && settingsArtworkTheme && musicTheme.background
      ? ({
          "--nectar-bg": withAlpha(musicTheme.background, "var(--nectar-opacity, 0.8)"),
          "--nectar-bg-expanded": withAlpha(musicTheme.background, "var(--nectar-opacity-expanded, 0.92)"),
          "--nectar-bg-panel": withAlpha(musicTheme.background, "var(--nectar-opacity-panel, 0.90)"),
          "--nectar-text": musicTheme.text,
          "--nectar-text-muted": withAlpha(musicTheme.text, 0.65),
          "--nectar-border": withAlpha(musicTheme.text, 0.12),
          "--music-accent": musicTheme.accent,
        } as React.CSSProperties)
      : undefined;

  // Close compact media player expansions when notch is unhovered or mode changes
  useEffect(() => {
    if (mediaLayout === 'compact') {
      setCompactVolumeExpanded(false);
    }
  }, [isHovered, mediaLayout, nectarMode]);




  const helloDisplayName = customDeviceName.trim() || userDisplayName;

  const miniWidgetData: MiniStatusWidgetData = {
    temperature: sharedWeather.temperature,
    weatherCondition: sharedWeather.weatherCondition,
    weatherIcon: sharedWeather.weatherIcon,
    tempUnit: sharedWeather.tempUnit,
    cpuUsage,
    ramUsage,
    diskSpace,
    netUpSpeed,
    netDownSpeed,
    batteryLevel,
    isCharging,
    hasBattery,
    lowBatteryThreshold,
  };

  if (isNotchWindow && statusBarMode) {
    return (
      <div className="screen" style={{ overflow: 'hidden' }}>
        {!isFullscreen && (
          <div style={{ zoom: scale, width: '100%' }}>
            <StatusBar
              dropdownOpen={statusBarDropdownOpen}
              trayPopover={trayPopover}
              trayPopoverRef={trayPopoverRef}
              onToggleTrayPopover={handleToggleTrayPopover}
              onCloseTrayPopover={() => setTrayPopover(null)}
              onAudioSynced={({ volume: v, isMuted: m }) => {
                setVolume(v);
                setIsMuted(m);
              }}
              onToggleWifi={handleToggleWifi}
              onRefreshWifiStatus={refreshWifiStatus}
              timeFormat24h={timeFormat24h}
              onClockEnter={handleStatusBarClockEnter}
              onClockLeave={scheduleStatusBarClose}
              onClockClick={handleStatusBarClockClick}
              onCloseDropdown={() => setStatusBarDropdownOpen(false)}
              wifiStatus={wifiStatus}
              audioOutput={audioOutput}
              volume={displayVolume}
              isMuted={isMuted}
              onVolumeChange={handleVolumeChange}
              batteryLevel={batteryLevel}
              isCharging={isCharging}
              hasBattery={hasBattery}
              lowBatteryThreshold={lowBatteryThreshold}
              statusWidgets={statusWidgets}
              statusWidgetData={miniWidgetData}
              caldav={caldav}
            />

            <AnimatePresence>
              {showHello && !statusBarDropdownOpen && (
                <div className="status-bar-dropdown-wrap status-bar-hello-wrap">
                  <motion.div
                    key={`status-bar-hello-${helloRunKey}`}
                    ref={statusHelloRef}
                    className="status-bar-dropdown status-bar-hello-pill is-hello-mini"
                    initial={{ opacity: 0, y: -56, width: 170, height: 56 }}
                    animate={{ opacity: 1, y: 0, width: 170, height: 56 }}
                    exit={{ opacity: 0, y: -56, width: 170, height: 56, transition: { duration: 0.24, ease: [0.4, 0, 1, 1] } }}
                    transition={{ duration: 0.42, ease: [0.34, 1.56, 0.64, 1] }}
                    style={{ originY: 0, background: "#000000" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <HelloWelcome displayName={helloDisplayName} onDismiss={dismissHello} />
                  </motion.div>
                </div>
              )}
            </AnimatePresence>

            <AnimatePresence>
              {statusBarDropdownOpen && (
                <div className="status-bar-dropdown-wrap">
                  <motion.div
                    ref={statusDropdownRef}
                    className="status-bar-dropdown nectar expanded"
                    initial={{ opacity: 0, y: -6, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -6, scale: 0.98 }}
                    transition={{
                      transform: { duration: 0.14, ease: [0.2, 0, 0, 1] },
                      opacity: { duration: 0.12, ease: "easeOut" },
                    }}
                    style={{
                      ...musicTint,
                      width: expandedPanelWidth(),
                      height: expandedPanelHeight(),
                    }}
                    onMouseEnter={clearStatusBarCloseTimer}
                    onMouseLeave={() => {
                      if (!dashboardEditMode && !showConnections && !stickerDialogOpenRef.current) {
                        scheduleStatusBarClose();
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {renderExpandedBento()}
                  </motion.div>
                </div>
              )}
            </AnimatePresence>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="screen" style={{ overflow: 'hidden' }}>
      <div style={{ zoom: scale, width: '100%', display: 'flex', justifyContent: 'center' }}>
        <motion.div
          ref={nectarRef}
          className={`nectar ${isHovered ? 'expanded' : ''} ${isImpacted ? 'is-impacted' : ''} ${isPanelOpen ? 'panel-open' : ''} ${!isHovered && showHello ? 'is-hello-mini' : ''}`}
          onMouseEnter={() => setIsNotchHovered(true)}
        onMouseLeave={() => setIsNotchHovered(false)}
        onWheel={handleWheel}
        initial={{ y: 250, width: 30.6, height: 44.2, borderTopLeftRadius: 18, borderTopRightRadius: 18, borderBottomLeftRadius: 18, borderBottomRightRadius: 18, scaleX: 1, scaleY: 1, opacity: 0 }}
        animate={{
          y: !isReady ? 250 : (isHidden && !showHello ? -100 : 0),
          width: !isReady ? 34 : (isExpanded && (!isHidden || showHello) ? getDynamicWidth() : (isImpacted ? 39.1 : 30.6)),
          height: !isReady ? 34 : getDynamicHeight(),
          opacity: isReady ? 1 : 0,
          scaleX: 1,
          scaleY: 1,
          borderTopLeftRadius: isImpacted || (showHello && !isHovered) ? 0 : 18,
          borderTopRightRadius: isImpacted || (showHello && !isHovered) ? 0 : 18,
          borderBottomLeftRadius: isHovered ? 24 : (showHello ? 16 : 18),
          borderBottomRightRadius: isHovered ? 24 : (showHello ? 16 : 18),
        }}
        onClick={(e) => {
          e.stopPropagation();
        }}
        onHoverStart={() => {
          clearTimeout(shelfCollapseTimer.current);
          setIsHovered(true);
          if (nectarMode !== 'shelf') {
            if (agentNeedsYou) setNectarMode('agent');
            else setNectarMode(mediaInfo.has_media && isPlaying ? 'music' : 'status');
          }
        }}
        onHoverEnd={() => {
          if (tourActive || stickerDialogOpenRef.current) return;
          if (nectarMode === 'shelf' && shelfHoldsOpen()) {
            deferShelfCollapse();
            return;
          }
          setIsHovered(false);
          setCcView('main');
          setDashboardEditMode(false);
          const targetMode = mediaInfo.has_media && isPlaying && settingsMusicCompactNotch ? 'music' : 'status';
          if (nectarMode === 'music') {
            setNectarMode(targetMode);
          } else if (nectarMode === 'command-center' || nectarMode === 'calendar' || nectarMode === 'status' || nectarMode === 'shelf' || nectarMode === 'agent') {
            setNectarMode(targetMode);
          }
        }}
        style={{ originY: 0, ...musicTint }}
        transition={{
          duration: 0.14,
          ease: [0.2, 0, 0, 1],
          opacity: { duration: 0.12, ease: "easeOut" },
        }}
      >
        {widgetTip && isHovered && <div className="widget-tip">{widgetTip}</div>}



        <AnimatePresence>
          {isMusicMode && settingsAmbienceEnabled && !settingsArtworkTheme && albumArtUrl && isHovered && !isCalendarMode && (
            <motion.div
              className="notch-ambient-glow"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
            >
              <AnimatePresence mode="wait">
                <motion.img
                  key={albumArtUrl}
                  src={albumArtUrl}
                  alt=""
                  draggable={false}
                  initial={{ opacity: 0, scale: 1.1 }}
                  animate={{ opacity: 1, scale: 1.8 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.3 }}
                />
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence mode="wait">
          {isExpanded && (
            <motion.div
              key="nectar-content"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.1 }}
              style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', position: 'relative', borderRadius: 'inherit' }}
            >
              {/* Faster Waiting Transition Area */}
              {/* Top Nav 4 Tabs Panel when Hovered, Collapsed Pill when Unhovered */}
              <AnimatePresence mode="wait">
                {isHovered && nectarMode !== 'shelf' && nectarMode !== 'agent' ? (
                  <motion.div
                    key="top-nav-expanded"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: { duration: 0.1 } }}
                    style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {renderExpandedBento()}
                  </motion.div>
                ) : !isHovered && showHello ? (
                  <motion.div
                    key={`hello-welcome-${helloRunKey}`}
                    initial={{ opacity: 0, y: -12 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -10, transition: { duration: 0.18 } }}
                    transition={{ duration: 0.35, ease: [0.34, 1.56, 0.64, 1] }}
                    style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <HelloWelcome displayName={helloDisplayName} onDismiss={dismissHello} />
                  </motion.div>
                ) : !isHovered ? (
                  <motion.div
                    key="standard-view-group"
                    initial={{ opacity: 0, y: -5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 5, transition: { duration: 0.1 } }}
                    transition={{ duration: 0.2 }}
                    style={{ width: '100%' }}
                  >
                    <div className="main-row">
                      <AnimatePresence mode="wait">
                        {(showPowerPulse || showLowBatteryPulse) && !isHovered ? (
                          <motion.div
                            key="pulse-view"
                            initial={{ opacity: 0, scale: 0.95, filter: "blur(4px)" }}
                            animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                            exit={{ opacity: 0, scale: 1.05, filter: "blur(4px)" }}
                            className="power-pulse-content"
                          >
                            <BatteryIcon charging={isCharging} level={batteryLevel} threshold={lowBatteryThreshold} />
                            <span className="label" style={{ color: showLowBatteryPulse ? "#FF453A" : "inherit" }}>
                              {showLowBatteryPulse ? t("battery.low") : (isCharging ? t("battery.charging") : t("battery.onBatteryTitle"))} • {batteryLevel}%
                            </span>
                          </motion.div>
                        ) : (
                          <motion.div
                            key="standard-view"
                            className="main-row-inner"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                          >
                            {/* Left: visualizer (music), agent, and configured left status widgets */}
                            <div className="side-content left">
                              {agentWings && agentActivity ? (
                                <AgentLeft activity={agentActivity} dot={isMusicMode} />
                              ) : isMusicMode && settingsVisualizerEnabled ? (
                                <AnimatePresence>
                                  {settingsVisualizerEnabled && (
                                    <motion.div
                                      key="visualizer"
                                      initial={{ scale: 0.8, opacity: 0 }}
                                      animate={{ scale: 1, opacity: 1 }}
                                      exit={{ scale: 0.8, opacity: 0 }}
                                    >
                                      <Visualizer isPlaying={isPlaying} />
                                    </motion.div>
                                  )}
                                </AnimatePresence>
                              ) : null}
                              {statusWidgets.left.map((id) => (
                                <MiniStatusWidget
                                  key={`notch-left-${id}`}
                                  id={id}
                                  data={miniWidgetData}
                                  variant="notch"
                                  renderBatteryIcon={() => (
                                    <span data-tooltip={batteryTooltip(isCharging, batteryLevel, batterySecondsLeft)}>
                                      <BatteryIcon charging={isCharging} level={batteryLevel} threshold={lowBatteryThreshold} />
                                    </span>
                                  )}
                                />
                              ))}
                            </div>

                            {/* Center - Time (always visible) */}
                            <div className="time-center">
                              <div
                                className="time-flip-container"
                                onClick={cycleNotchMode}
                                style={dualClockSize ? { minWidth: dualClockSize.main } : undefined}
                              >
                                <AnimatePresence initial={false}>
                                  {isCompactTimerVisible || isTimerFinished ? (
                                    <motion.span
                                      key="timer"
                                      className={`time compact-timer ${isTimerFinished ? 'timer-finished' : ''}`}
                                      initial={{ rotateX: -90, opacity: 0 }}
                                      animate={{ rotateX: 0, opacity: 1 }}
                                      exit={{ rotateX: 90, opacity: 0 }}
                                      transition={{ type: "spring", stiffness: 600, damping: 30 }}
                                    >
                                      {isTimerRunning || isTimerFinished
                                        ? formatTimerTime(timerSeconds)
                                        : <StopwatchReadout base={stopwatch.base} startedAt={stopwatch.startedAt} precise={false} />}
                                    </motion.span>
                                  ) : (
                                    <motion.span
                                      key="clock"
                                      className="time"
                                      initial={{ rotateX: -90, opacity: 0 }}
                                      animate={{ rotateX: 0, opacity: 1 }}
                                      exit={{ rotateX: 90, opacity: 0 }}
                                      transition={{ type: "spring", stiffness: 600, damping: 30 }}
                                    >
                                      <TimeDisplay hour12={!timeFormat24h} />
                                    </motion.span>
                                  )}
                                </AnimatePresence>
                              </div>
                              {showDualClock && (
                                <div className="time-secondary" onClick={toggleCalendarMode} data-tooltip={dualClockTooltip}>
                                  <span className="time-secondary-label">{dualClockLabel}</span>
                                  <span className="time-secondary-value">{dualTime}</span>
                                  {dualDayShift !== 0 && <span className="time-secondary-shift">{dayShiftLabel(dualDayShift)}</span>}
                                </div>
                              )}
                            </div>

                            {/* Right: configured right status widgets (default: battery) */}
                            <div className="side-content right">
                              {statusWidgets.right.map((id) => (
                                <MiniStatusWidget
                                  key={`notch-right-${id}`}
                                  id={id}
                                  data={miniWidgetData}
                                  variant="notch"
                                  renderBatteryIcon={() => (
                                    <span data-tooltip={batteryTooltip(isCharging, batteryLevel, batterySecondsLeft)}>
                                      <BatteryIcon charging={isCharging} level={batteryLevel} threshold={lowBatteryThreshold} />
                                    </span>
                                  )}
                                />
                              ))}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>

              <AnimatePresence>
                {nectarMode === 'shelf' && (
                  <motion.div
                    key="shelf"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: { duration: 0.1 } }}
                    transition={{ type: "spring", stiffness: 400, damping: 30 }}
                  >
                    <NotchShelf
                      items={shelf.items}
                      dropActive={shelf.dropActive}
                      onReorder={shelf.reorder}
                      onRemove={shelf.remove}
                      onClear={shelf.clear}
                      onDragOutStart={() => {
                        clearTimeout(shelfCollapseTimer.current);
                        shelfDrag.current.active = true;
                      }}
                      onDragOutEnd={() => {
                        shelfDrag.current = { active: false, until: Date.now() + 2500 };
                        deferShelfCollapse();
                      }}
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              <AnimatePresence>
                {nectarMode === 'agent' && agentActivity && (
                  <motion.div
                    key="agent-panel"
                    className="agent-panel"
                    onClick={e => e.stopPropagation()}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: { duration: 0.1 } }}
                    transition={{ duration: 0.18, delay: 0.22 }}
                  >
                    <AgentPanel
                      activity={agentActivity}
                      onOpen={() => { if (agentActivity.window) invoke('focus_agent_window', { window: agentActivity.window }).catch(() => { }); }}
                      onDismiss={() => { setAgentActivity(null); setNectarMode('status'); }}
                      onAnswer={(allow) => {
                        if (agentActivity.ask) invoke('agent_answer', { id: agentActivity.ask.id, allow }).catch(() => { });
                        setAgentActivity({ ...agentActivity, state: 'working', ask: undefined });
                        setNectarMode('status');
                      }}
                    />
                  </motion.div>
                )}
              </AnimatePresence>

            </motion.div>
          )}
        </AnimatePresence>

        <SurfaceShape edge="top" flare={isImpacted ? 13 : 0} radius={isHovered ? 24 : 18} edgeRadius={18} />

        {showTimerProgressBar && (
          <NotchProgressBorder
            progress={timerProgressPercent}
            topRadius={isImpacted ? 0 : 18}
            flare={isImpacted ? 13 : 0}
            bottomRadius={isHovered ? 24 : 18}
            paused={!isTimerRunning}
            finished={isTimerFinished}
            title={`${formatTimerTime(timerSeconds)} (${Math.round(timerProgressRatio * 100)}%)`}
          />
        )}

      </motion.div>
    </div>

    </div>
  );
}

export default App;

