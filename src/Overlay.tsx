import { StrictMode, useState, useEffect, useRef, useCallback, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { motion, AnimatePresence } from "framer-motion";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsSync } from "./hooks/useSettingsSync";
import { useTrailingThrottle } from "./hooks/useTrailingThrottle";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Check } from "lucide-react";
import { AudioOutputIcon, SpeakerIcon } from "./icons";
import { useT } from "./i18n";
import "./Overlay.css";
import "./surfaces.css";
import { SurfaceShape } from "./components/SurfaceShape";
import { initTheme } from "./theme";

interface OutputDevice {
  id: string;
  name: string;
  is_default: boolean;
}

const DEVICES_PANEL_WIDTH = 188;

let lastKnownDevices: OutputDevice[] = [];

type Side = "left" | "right";
const asSide = (value: string | null, fallback: Side): Side => (value === "left" || value === "right" ? value : fallback);

function VolumeNotch({
  volume,
  isMuted,
  onVolumeChange,
  mixerExpanded,
  onMixerExpandedChange,
  side
}: {
  volume: number;
  isMuted: boolean;
  onVolumeChange: (vol: number) => void;
  mixerExpanded: boolean;
  onMixerExpandedChange: (expanded: boolean) => void;
  side: Side;
}) {
  const t = useT();
  const dir = side === "right" ? -1 : 1;
  const percentage = Math.round(volume * 100);
  const barRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);

  const [showPercentage, setShowPercentage] = useState(false);
  const percentageTimeoutRef = useRef<any>(null);

  const [devices, setDevices] = useState<OutputDevice[]>(lastKnownDevices);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [devicesError, setDevicesError] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const panelWidth = DEVICES_PANEL_WIDTH;
  const currentDevice = devices.find((d) => d.is_default);

  // Show the percentage instead of the icon when the volume changes.
  useEffect(() => {
    setShowPercentage(true);
    if (percentageTimeoutRef.current) clearTimeout(percentageTimeoutRef.current);
    percentageTimeoutRef.current = setTimeout(() => setShowPercentage(false), 1200);
    return () => {
      if (percentageTimeoutRef.current) clearTimeout(percentageTimeoutRef.current);
    };
  }, [volume]);

  const refreshDevices = useCallback(() => {
    invoke<OutputDevice[]>("get_audio_devices")
      .then((list) => {
        lastKnownDevices = list;
        setDevices(list);
        setDevicesLoaded(true);
        setDevicesError(false);
      })
      .catch(() => {
        setDevicesLoaded(true);
        setDevicesError(true);
      });
  }, []);

  // Load devices on-demand only when panel opens.
  useEffect(() => {
    if (!mixerExpanded) return;
    refreshDevices();
  }, [mixerExpanded, refreshDevices]);

  const handleSelectDevice = useCallback(
    (device: OutputDevice) => {
      if (device.is_default || switchingId) return;
      setSwitchingId(device.id);
      setDevices((prev) => prev.map((d) => ({ ...d, is_default: d.id === device.id })));
      // The volume worker picks up the new endpoint on its own and emits volume-change.
      invoke("set_default_audio_device", { id: device.id })
        .catch(() => {})
        .finally(() => {
          setSwitchingId(null);
          refreshDevices();
        });
    },
    [switchingId, refreshDevices]
  );

  // Report the card bounds (notch + panel) so the mouse hook keeps it clickable and closes it when the cursor leaves.
  const expandedRef = useRef(mixerExpanded);
  useEffect(() => {
    expandedRef.current = mixerExpanded;
  }, [mixerExpanded]);

  const reportPanelBounds = useCallback(() => {
    if (!expandedRef.current) return;
    const el = shellRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    invoke("set_volume_mixer_rect", {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height
    }).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    if (!mixerExpanded) return;
    reportPanelBounds();
    const el = shellRef.current;
    const observer = el ? new ResizeObserver(reportPanelBounds) : null;
    if (el && observer) observer.observe(el);
    return () => {
      observer?.disconnect();
      invoke("clear_volume_mixer_rect").catch(() => {});
    };
  }, [mixerExpanded, reportPanelBounds]);

  const handleBarInteraction = (e: React.MouseEvent | React.TouchEvent) => {
    if (!barRef.current) return;
    const rect = barRef.current.getBoundingClientRect();
    const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
    const relativeY = rect.bottom - clientY;
    const newVolume = Math.max(0, Math.min(1, relativeY / rect.height));
    onVolumeChange(newVolume);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    handleBarInteraction(e);
    const handleMouseMove = (moveE: MouseEvent) => {
      if (!barRef.current) return;
      const rect = barRef.current.getBoundingClientRect();
      const relativeY = rect.bottom - moveE.clientY;
      const newVolume = Math.max(0, Math.min(1, relativeY / rect.height));
      onVolumeChange(newVolume);
    };
    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  return (
    <motion.div
      className={`volume-notch-wrapper${side === "right" ? " side-right" : ""}`}
      style={{ transformOrigin: `${side} center` }}
      initial={{ scaleX: 0, scaleY: 0.5, opacity: 0, y: "-50%" }}
      animate={{ scaleX: 1, scaleY: 1, opacity: 1, y: "-50%" }}
      exit={
        mixerExpanded
          ? {
              // Retract as one piece, scaling X would squash the app list into the edge.
              x: -64 * dir,
              opacity: 0,
              y: "-50%",
              transition: { duration: 0.22, ease: [0.32, 0.72, 0, 1] }
            }
          : {
              scaleX: 0,
              scaleY: 0.8,
              opacity: 0,
              y: "-50%",
              transition: { duration: 0.2, ease: [0.32, 0.72, 0, 1] }
            }
      }
      transition={{ type: "spring", stiffness: 450, damping: 30, mass: 0.7 }}
    >
      <div className="volume-notch-flares" />
      <SurfaceShape edge={side} flare={13} radius={18} />
      <motion.div
        ref={shellRef}
        className="volume-notch"
        animate={{ width: mixerExpanded ? 42 + panelWidth : 42 }}
        transition={{ type: "spring", bounce: 0, duration: 0.35 }}
        onAnimationComplete={reportPanelBounds}
      >
        <motion.div
          className="volume-notch-content-group"
          onWheel={(e) => {
            if (localStorage.getItem("nectar-notch-scroll-volume") !== "true") return;
            onVolumeChange(Math.min(1, Math.max(0, Math.round((volume + (e.deltaY < 0 ? 0.02 : -0.02)) * 100) / 100)));
          }}
          initial={{ opacity: 0, x: -10 * dir }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -5 * dir, transition: { duration: 0.15 } }}
          transition={{ delay: 0.05, duration: 0.2, ease: "easeOut" }}
        >
          <button
            className={`volume-notch-device ${mixerExpanded ? "active" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              onMixerExpandedChange(!mixerExpanded);
            }}
            title={currentDevice ? `${t("overlay.output")}: ${currentDevice.name}` : t("overlay.output")}
          >
            <AudioOutputIcon size={14} />
          </button>
          <div
            ref={barRef}
            className="volume-notch-bar"
            onMouseDown={handleMouseDown}
            onTouchStart={handleBarInteraction}
            style={{ cursor: "pointer" }}
          >
            <motion.div
              className="volume-notch-fill"
              initial={false}
              animate={{ height: isMuted ? "0%" : `${percentage}%` }}
              transition={{ type: "spring", stiffness: 300, damping: 35 }}
            />
          </div>
          <button
            className={`volume-notch-action ${
              showPercentage ? "showing-percent" : ""
            }`}
            onClick={(e) => {
              e.stopPropagation();
              invoke("toggle_mute").catch(() => {});
            }}
            title={isMuted ? t("overlay.unmute") : t("overlay.mute")}
          >
            <span className="volume-notch-action-icon">
              <SpeakerIcon size={16} muted={isMuted} />
            </span>
            <span className="volume-notch-action-percent">{isMuted ? "0%" : `${percentage}%`}</span>
          </button>
        </motion.div>

        <AnimatePresence>
          {mixerExpanded && (
            <motion.div
              className="volume-mixer-panel"
              style={{ width: panelWidth }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{
                opacity: 0,
                x: -18 * dir,
                transition: {
                  x: { duration: 0.28, ease: [0.32, 0.72, 0, 1] },
                  opacity: { duration: 0.18, delay: 0.1 }
                }
              }}
            >
              <div className="volume-panel-header">
                <span className="volume-panel-header-text">{t("overlay.output")}</span>
              </div>
              <div className="volume-device-list">
                {devices.length === 0 ? (
                  <div className="volume-mixer-empty">
                    {!devicesLoaded
                      ? t("common.loading")
                      : devicesError
                        ? t("overlay.output.error")
                        : t("overlay.output.empty")}
                  </div>
                ) : (
                  devices.map((device) => (
                    <button
                      key={device.id}
                      className={`volume-device-row ${device.is_default ? "selected" : ""} ${
                        switchingId === device.id ? "busy" : ""
                      }`}
                      onClick={() => handleSelectDevice(device)}
                      title={device.name}
                    >
                      <span className="volume-device-name">{device.name}</span>
                      {device.is_default && <Check size={12} />}
                    </button>
                  ))
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );
}

// ─── Brightness Notch ───────────────────────────────────────────────────────

const SunIcon = ({ brightness }: { brightness: number }) => (
  <motion.div
    className="brightness-icon-container"
    animate={{ rotate: (brightness / 100) * 180 }}
    transition={{ type: "spring", stiffness: 200, damping: 25 }}
  >
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="12" cy="12" r="5" stroke="currentColor" strokeWidth="2.5" />
      <path d="M12 2V4M12 20V22M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2 12H4M20 12H22M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  </motion.div>
);

function BrightnessNotch({
  brightness,
  onBrightnessChange,
  side,
}: {
  brightness: number;
  onBrightnessChange: (val: number) => void;
  side: Side;
}) {
  const barRef = useRef<HTMLDivElement>(null);

  const handleBarInteraction = (e: React.MouseEvent | React.TouchEvent) => {
    if (!barRef.current) return;
    const rect = barRef.current.getBoundingClientRect();
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY;
    const relativeY = rect.bottom - clientY;
    const newBrightness = Math.max(0, Math.min(100, (relativeY / rect.height) * 100));
    onBrightnessChange(newBrightness);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    handleBarInteraction(e);
    const handleMouseMove = (moveE: MouseEvent) => {
      if (!barRef.current) return;
      const rect = barRef.current.getBoundingClientRect();
      const relativeY = rect.bottom - moveE.clientY;
      const newBrightness = Math.max(0, Math.min(100, (relativeY / rect.height) * 100));
      onBrightnessChange(newBrightness);
    };
    const handleMouseUp = () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  };

  return (
    <motion.div
      className={`brightness-notch-wrapper${side === "left" ? " side-left" : ""}`}
      style={{ transformOrigin: `${side} center` }}
      initial={{ scaleX: 0, scaleY: 0.5, opacity: 0, y: "-50%" }}
      animate={{ scaleX: 1, scaleY: 1, opacity: 1, y: "-50%" }}
      exit={{ scaleX: 0, scaleY: 0.8, opacity: 0, y: "-50%", transition: { duration: 0.2, ease: [0.32, 0.72, 0, 1] } }}
      transition={{ type: "spring", stiffness: 450, damping: 30, mass: 0.7 }}
    >
      <SurfaceShape edge={side} flare={13} radius={18} />
      <div className="brightness-notch">
        <motion.div
          className="brightness-notch-content-group"
          onWheel={(e) => {
            if (localStorage.getItem("nectar-notch-scroll-volume") !== "true") return;
            onBrightnessChange(Math.min(100, Math.max(0, Math.round(brightness + (e.deltaY < 0 ? 2 : -2)))));
          }}
          initial={{ opacity: 0, x: side === "right" ? 10 : -10 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: side === "right" ? 5 : -5, transition: { duration: 0.15 } }}
          transition={{ delay: 0.05, duration: 0.2, ease: "easeOut" }}
        >
          <div ref={barRef} className="brightness-notch-bar" onMouseDown={handleMouseDown} onTouchStart={handleBarInteraction} style={{ cursor: 'pointer' }}>
            <motion.div
              className="brightness-notch-fill"
              initial={false}
              animate={{ height: `${brightness}%` }}
              transition={{ type: "spring", stiffness: 300, damping: 35 }}
            />
          </div>
          <div className="brightness-notch-icon">
            <SunIcon brightness={brightness} />
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}

// ─── Main Overlay Component ─────────────────────────────────────────────────

function OverlayApp() {
  const t = useT();
  useEffect(() => {
    return initTheme();
  }, []);

  type Mode = 'idle' | 'volume' | 'brightness' | 'updating';
  const [mode, setMode] = useState<Mode>('idle');
  const [updateStatus, setUpdateStatus] = useState<string>('checking');
  const [updateProgress, setUpdateProgress] = useState(0);

  // Volume state
  const [volume, setVolume] = useState(0.5);
  const [isMuted, setIsMuted] = useState(false);
  const [mixerExpanded, setMixerExpanded] = useState(false);
  const [volumeOverlayEnabled, setVolumeOverlayEnabled] = useState(() => localStorage.getItem("nectar-volume-overlay-enabled") !== "false");
  const [volumeEdgeEnabled, setVolumeEdgeEnabled] = useState(() => localStorage.getItem("nectar-volume-edge-enabled") !== "false");

  // Brightness state
  const [brightness, setBrightness] = useState(50);
  const [volumeSide, setVolumeSide] = useState<Side>(() => asSide(localStorage.getItem("nectar-volume-side"), "left"));
  const [brightnessSide, setBrightnessSide] = useState<Side>(() => asSide(localStorage.getItem("nectar-brightness-side"), "right"));
  const [brightnessOverlayEnabled, setBrightnessOverlayEnabled] = useState(() => localStorage.getItem("nectar-brightness-overlay-enabled") !== "false");
  const [brightnessEdgeEnabled, setBrightnessEdgeEnabled] = useState(() => localStorage.getItem("nectar-brightness-edge-enabled") !== "false");

  // Shared state
  const [scale, setScale] = useState(() => parseFloat(localStorage.getItem("nectar-scale") || "1.0"));
  const timeoutRef = useRef<any>(null);
  const hideWindowTimeoutRef = useRef<any>(null);
  const mixerExpandedRef = useRef(false);
  const updatingRef = useRef(false);
  const applyUpdateStatusRef = useRef<(p: { status: string; progress?: number }) => void>(() => {});

  const resetHideTimeout = useCallback(() => {
    // Stay pinned while the mixer is open, it closes on mouse leave via the edge-hover timeout.
    if (mixerExpandedRef.current) return;
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => {
      if (!updatingRef.current) setMode('idle');
    }, 2000);
  }, []);

  // Load scale from settings
  useEffect(() => {
    invoke("load_settings").then((settings: any) => {
      if (settings && settings["nectar-notch-scroll-volume"] !== undefined) {
        localStorage.setItem("nectar-notch-scroll-volume", String(settings["nectar-notch-scroll-volume"]));
      }
      if (settings && settings["nectar-scale"] !== undefined) {
        setScale(parseFloat(settings["nectar-scale"]));
      }
      if (settings && settings["nectar-brightness-overlay-enabled"] !== undefined) {
        setBrightnessOverlayEnabled(settings["nectar-brightness-overlay-enabled"] === "true");
      }
      if (settings && settings["nectar-volume-side"] !== undefined) setVolumeSide(asSide(String(settings["nectar-volume-side"]), "left"));
      if (settings && settings["nectar-brightness-side"] !== undefined) setBrightnessSide(asSide(String(settings["nectar-brightness-side"]), "right"));
      if (settings && settings["nectar-volume-overlay-enabled"] !== undefined) {
        setVolumeOverlayEnabled(settings["nectar-volume-overlay-enabled"] === "true");
      }
    }).catch(console.error);
  }, []);

  useEffect(() => {
    invoke<number>("get_brightness").then((value) => setBrightness(value)).catch(() => {});
  }, []);

  // Seed the HUD with the live volume, the worker's first event fires before we can listen.
  useEffect(() => {
    invoke<{ volume: number; is_muted: boolean }>("get_volume_state")
      .then((state) => {
        setVolume(state.volume);
        setIsMuted(state.is_muted);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    getVersion().then((v) => localStorage.setItem("nectar-app-version", v)).catch(() => {});
  }, []);

  // ── Event Listeners ──
  useEffect(() => {
    const preventContext = (e: MouseEvent) => e.preventDefault();
    document.addEventListener('contextmenu', preventContext);

    const volPromise = listen("volume-change", (event: any) => {
      if (updatingRef.current || !volumeOverlayEnabled) return;
      invoke("hide_native_osd");
      const { volume: newVolume, is_muted } = event.payload;
      setVolume(newVolume);
      setIsMuted(is_muted);
      setMode('volume');
      resetHideTimeout();
    });

    const volEdgePromise = listen<boolean>("volume-edge-hover", (event) => {
      if (updatingRef.current || !volumeOverlayEnabled || !volumeEdgeEnabled) return;
      if (event.payload) {
        setMode('volume');
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
      } else {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        timeoutRef.current = setTimeout(() => setMode('idle'), mixerExpandedRef.current ? 700 : 1500);
      }
    });

    const brightPromise = listen("brightness-change", (event: any) => {
      if (updatingRef.current || !brightnessOverlayEnabled) return;
      invoke("hide_native_osd");
      const { brightness: newBrightness } = event.payload;
      setBrightness(newBrightness);
      setMode('brightness');
      resetHideTimeout();
    });

    const brightEdgePromise = listen<boolean>("brightness-edge-hover", (event) => {
      if (updatingRef.current || !brightnessOverlayEnabled || !brightnessEdgeEnabled) return;
      if (event.payload) {
        invoke<number>("get_brightness").then((value) => setBrightness(value)).catch(() => {});
        setMode('brightness');
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
      } else {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        timeoutRef.current = setTimeout(() => setMode('idle'), 1500);
      }
    });

    const applyUpdateStatus = ({ status, progress }: { status: string; progress?: number }) => {
      setUpdateStatus(status);
      if (progress !== undefined) setUpdateProgress(progress);

      if (status === 'checking' || status === 'downloading' || status === 'installing') {
        if (!updatingRef.current) {
          updatingRef.current = true;
          setMode('updating');
          invoke('set_splash_fullscreen', { fullscreen: true });
        }
      } else if (status === 'done') {
        updatingRef.current = false;
        setMode('idle');
        invoke('set_splash_fullscreen', { fullscreen: false });
      }
    };
    applyUpdateStatusRef.current = applyUpdateStatus;

    const autoUpdatePromise = listen<{ status: string; progress?: number }>("auto-update-status", (event) => {
      applyUpdateStatus(event.payload);
    });

    const settingsResetPromise = listen("settings-reset", () => {
      localStorage.clear();
      window.location.reload();
    });

    return () => {
      volPromise.then(fn => fn());
      volEdgePromise.then(fn => fn());
      brightPromise.then(fn => fn());
      brightEdgePromise.then(fn => fn());
      autoUpdatePromise.then(fn => fn());
      settingsResetPromise.then(fn => fn());
      document.removeEventListener('contextmenu', preventContext);
    };
  }, [volumeOverlayEnabled, volumeEdgeEnabled, brightnessOverlayEnabled, brightnessEdgeEnabled, resetHideTimeout]);

  useSettingsSync(
    {
      "nectar-volume-overlay-enabled": setVolumeOverlayEnabled,
      "nectar-volume-edge-enabled": setVolumeEdgeEnabled,
      "nectar-brightness-overlay-enabled": setBrightnessOverlayEnabled,
      "nectar-brightness-edge-enabled": setBrightnessEdgeEnabled,
      "nectar-volume-side": (v: string) => setVolumeSide(asSide(v, "left")),
      "nectar-brightness-side": (v: string) => setBrightnessSide(asSide(v, "right")),
      "nectar-scale": setScale,
    }
  );

  // Side effects: reset overlay mode to idle when overlay is disabled
  useEffect(() => {
    if (updatingRef.current) return;
    if (!volumeOverlayEnabled && mode === 'volume') setMode('idle');
  }, [volumeOverlayEnabled, mode]);

  useEffect(() => {
    if (updatingRef.current) return;
    if (!brightnessOverlayEnabled && mode === 'brightness') setMode('idle');
  }, [brightnessOverlayEnabled, mode]);

  // ── Window Visibility Management ──
  useEffect(() => {
    const syncWindow = async () => {
      try {
        const appWindow = getCurrentWebviewWindow();
        if (hideWindowTimeoutRef.current) {
          clearTimeout(hideWindowTimeoutRef.current);
          hideWindowTimeoutRef.current = null;
        }

        if (mode === 'idle') {
          // Wait for exit animation to finish before hiding
          hideWindowTimeoutRef.current = setTimeout(async () => {
            await appWindow.hide();
          }, 400);
        } else {
          // Position the window first, then show
          await invoke('sync_overlay_position');
          await appWindow.show();
        }
      } catch (e) {
        console.error("Window management error:", e);
      }
    };

    if (!updatingRef.current) {
      syncWindow();
    }

    return () => {
      if (hideWindowTimeoutRef.current) clearTimeout(hideWindowTimeoutRef.current);
    };
  }, [mode]);

  // ── Volume Controls ──
  const sendVolume = useTrailingThrottle((newVol: number) => {
    invoke("set_volume", { volume: newVol }).catch(() => {});
  }, 50);
  const handleVolumeChange = useCallback((newVol: number) => {
    setVolume(newVol);
    setIsMuted(newVol === 0);
    setMode('volume');
    resetHideTimeout();
    sendVolume(newVol);
  }, [resetHideTimeout, sendVolume]);

  const handleMixerExpandedChange = useCallback((expanded: boolean) => {
    mixerExpandedRef.current = expanded;
    setMixerExpanded(expanded);
    if (expanded) {
      // Cancel a pending hide so opening the mixer can't close it mid-click.
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    } else {
      resetHideTimeout();
    }
  }, [resetHideTimeout]);

  // Collapse after the notch's exit animation (onExitComplete) so the panel retracts as one piece.
  // Splash/update unmount without an exit, so reset there.
  const collapseMixer = useCallback(() => {
    mixerExpandedRef.current = false;
    setMixerExpanded(false);
  }, []);

  useEffect(() => {
    if (mode === 'updating' && mixerExpanded) {
      collapseMixer();
    }
  }, [mode, mixerExpanded, collapseMixer]);

  // ── Brightness Controls ──
  const sendBrightness = useTrailingThrottle((newBrightness: number) => {
    invoke("set_brightness", { brightness: Math.round(newBrightness) }).catch(() => {});
  }, 50);
  const handleBrightnessChange = useCallback((newBrightness: number) => {
    setBrightness(newBrightness);
    setMode('brightness');
    resetHideTimeout();
    sendBrightness(newBrightness);
  }, [resetHideTimeout, sendBrightness]);

  const isLeft = mode === 'volume';

  return (
    <div className="overlay-container">
      {/* Auto-Update Splash */}
      <AnimatePresence>
        {mode === 'updating' && (
          <motion.div
            className="update-splash"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
          >
            <div className="update-splash-card">
              <img src="/nectar.png" className="update-splash-logo" alt="Nectar" />
              <p className="update-splash-text">
                {updateStatus === 'checking' && t("overlay.update.checking")}
                {updateStatus === 'downloading' && t("overlay.update.downloading", { percent: updateProgress })}
                {updateStatus === 'installing' && t("overlay.update.installing")}
              </p>
              {updateStatus === 'downloading' && (
                <div className="update-progress-bar">
                  <div
                    className="update-progress-fill"
                    style={{ width: `${updateProgress}%` }}
                  />
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Volume / Brightness Overlay */}
      {mode !== 'updating' && (
        <div style={{ zoom: scale, height: '100%', display: 'flex', alignItems: 'center', justifyContent: isLeft ? 'flex-start' : 'flex-end', width: '100%' }}>
          <AnimatePresence
            mode="wait"
            onExitComplete={() => {
              if (mixerExpandedRef.current) collapseMixer();
            }}
          >
            {mode === 'volume' && (
              <VolumeNotch
                volume={volume}
                isMuted={isMuted}
                onVolumeChange={handleVolumeChange}
                mixerExpanded={mixerExpanded}
                onMixerExpandedChange={handleMixerExpandedChange}
                side={volumeSide}
                key="volume-island"
              />
            )}
            {mode === 'brightness' && (
              <BrightnessNotch
                brightness={brightness}
                onBrightnessChange={handleBrightnessChange}
                side={brightnessSide}
                key="brightness-island"
              />
            )}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OverlayApp />
  </StrictMode>
);
