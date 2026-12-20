import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Calendar,
  Check,
  Headphones,
  Keyboard,
  Lock,
  RefreshCw,
  Settings,
  Volume1,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import type { CaldavState } from "../hooks/useCaldav";
import {
  getWifiUiState,
  useWifiNetworks,
  type WifiNetwork,
  type WifiStatus,
} from "../hooks/useWifiControl";
import { NotchCalendar } from "./NotchCalendar";

export type TrayPopoverKind = "ime" | "wifi" | "volume" | "calendar" | "notifications";

export interface WindowsNotificationItem {
  id: string;
  app_name: string;
  title: string;
  body: string;
  timestamp_ms: number;
}

export interface NotificationCenterState {
  dnd_enabled: boolean;
  notifications: WindowsNotificationItem[];
}

/** Bell icon with tiny "zz" badge for Windows 11 Do Not Disturb mode. */
export function BellZzIcon({ size = 13.5, strokeWidth = 2 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10.268 21a2 2 0 0 0 3.464 0" />
      <path d="M13.5 3.3A6 6 0 0 0 6 9c0 4.5-2 6-2 6h16s-1.2-.9-1.7-2.8" />
      <path d="M16 3h4l-4 4h4" />
      <path d="M18.5 9.5h3l-3 3h3" />
    </svg>
  );
}

const EMPTY_CALDAV: CaldavState = {
  connected: false,
  syncedAt: null,
  account: null,
  links: [],
  calendars: [],
  events: [],
};

export interface KeyboardLayoutOption {
  id: string;
  shortLang: string;
  subLabel: string;
  code: string;
  name: string;
  layoutName: string;
  langId: number;
  hkl: number;
  isIme: boolean;
  isActive: boolean;
}

export interface KeyboardLayoutInfo {
  code: string;
  shortLang?: string;
  subLabel?: string;
  name: string;
  langId: number;
  layoutCount: number;
  activeId?: string;
  layouts?: KeyboardLayoutOption[];
}

interface AudioDevice {
  id: string;
  name: string;
  is_default: boolean;
  is_headphones: boolean;
}

interface VolumeChangeEvent {
  volume: number;
  is_muted: boolean;
}

export interface StatusBarPopoversProps {
  kind: TrayPopoverKind;
  popoverRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  keyboard: KeyboardLayoutInfo;
  onKeyboardUpdated: (next: KeyboardLayoutInfo) => void;
  volume: number;
  isMuted: boolean;
  onVolumeChange?: (next: number) => void;
  onAudioSynced?: (state: { volume: number; isMuted: boolean }) => void;
  wifiStatus?: WifiStatus | null;
  onToggleWifi?: () => void;
  onRefreshWifiStatus?: () => Promise<boolean | void> | void;
  caldav?: CaldavState;
  timeFormat24h?: boolean;
  notificationsState?: NotificationCenterState;
  onSyncNotifications?: (next: NotificationCenterState) => void;
}

function WifiSignalBars({ signal, connected }: { signal: number; connected?: boolean }) {
  const level = signal >= 75 ? 4 : signal >= 50 ? 3 : signal >= 25 ? 2 : 1;
  return (
    <span className={`sb-wifi-bars ${connected ? "is-connected" : ""}`} aria-hidden="true">
      {[1, 2, 3, 4].map((bar) => (
        <i key={bar} className={bar <= level ? "is-on" : ""} style={{ height: 3 + bar * 2.5 }} />
      ))}
    </span>
  );
}

function ImePopoverBody({
  keyboard,
  onKeyboardUpdated,
  onClose,
}: {
  keyboard: KeyboardLayoutInfo;
  onKeyboardUpdated: (next: KeyboardLayoutInfo) => void;
  onClose: () => void;
}) {
  const [info, setInfo] = useState<KeyboardLayoutInfo>(keyboard);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  useEffect(() => {
    invoke<KeyboardLayoutInfo>("get_keyboard_layout")
      .then((res) => {
        if (res && res.code) {
          setInfo(res);
          onKeyboardUpdated(res);
        }
      })
      .catch(() => {});
  }, [onKeyboardUpdated]);

  const handleSelect = async (id: string) => {
    setSwitchingId(id);
    try {
      const updated = await invoke<KeyboardLayoutInfo>("select_keyboard_layout", { id });
      if (updated && updated.code) {
        setInfo(updated);
        onKeyboardUpdated(updated);
      }
      onClose();
    } catch {
      setSwitchingId(null);
    }
  };

  const list = info.layouts && info.layouts.length > 0 ? info.layouts : [];

  return (
    <div className="sb-pop-inner sb-pop-ime">
      <div className="sb-pop-header">
        <div className="sb-pop-title-group">
          <Keyboard size={14} className="sb-pop-title-icon" />
          <span className="sb-pop-title">Bộ gõ bàn phím</span>
        </div>
        <span className="sb-pop-badge">{info.code}</span>
      </div>

      <div className="sb-pop-list">
        {list.length === 0 ? (
          <div className="sb-pop-empty">Không tìm thấy bộ gõ khả dụng</div>
        ) : (
          list.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`sb-ime-row ${opt.isActive ? "is-active" : ""} ${switchingId === opt.id ? "is-busy" : ""}`}
              onClick={() => void handleSelect(opt.id)}
            >
              <span className={`sb-ime-code-pill ${opt.isActive ? "is-active" : ""}`}>
                {opt.code}
              </span>
              <div className="sb-ime-meta">
                <span className="sb-ime-layout-name">{opt.layoutName || opt.name}</span>
                <span className="sb-ime-lang-name">{opt.name}</span>
              </div>
              {opt.isActive && <Check size={14} className="sb-row-check" />}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

function WifiPopoverBody({
  wifiStatus,
  onToggleWifi,
  onRefreshWifiStatus,
  onClose,
}: {
  wifiStatus?: WifiStatus | null;
  onToggleWifi?: () => void;
  onRefreshWifiStatus?: () => Promise<boolean | void> | void;
  onClose: () => void;
}) {
  const { ssid: activeSsid, connected: statusConnected, enabled: wifiEnabled } = getWifiUiState(wifiStatus);
  const {
    networks,
    scanning,
    busySsid,
    error,
    setError,
    refresh,
    connectNetwork,
    disconnectWifi,
    openWifiSettings,
  } = useWifiNetworks(onRefreshWifiStatus);
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [password, setPassword] = useState("");

  useEffect(() => {
    if (passwordFor === null) return;
    invoke("set_window_keyboard_focus", { enabled: true }).catch(() => {});
    return () => {
      invoke("set_window_keyboard_focus", { enabled: false }).catch(() => {});
    };
  }, [passwordFor]);

  // On-demand ONLY when Wi-Fi popup opens (no periodic background scan timer).
  useEffect(() => {
    void Promise.resolve(onRefreshWifiStatus?.()).catch(() => {});
    if (wifiEnabled) {
      void refresh();
    }
  }, [wifiEnabled, refresh, onRefreshWifiStatus]);

  const handleToggleWifi = () => {
    setPasswordFor(null);
    setPassword("");
    setError("");
    if (onToggleWifi) {
      onToggleWifi();
    } else {
      invoke("set_wifi_state", { enabled: !wifiEnabled })
        .then(() => {
          window.setTimeout(() => {
            void Promise.resolve(onRefreshWifiStatus?.()).catch(() => {});
            void refresh();
          }, 550);
        })
        .catch((e) => setError(String(e)));
    }
  };

  const handleNetworkClick = (n: WifiNetwork) => {
    if (n.connected || busySsid) return;
    if (n.secured && !n.known) {
      setPasswordFor(n.ssid);
      setPassword("");
      setError("");
      return;
    }
    setPasswordFor(null);
    void connectNetwork(n.ssid, null);
  };

  const handleSubmitPassword = (e: FormEvent) => {
    e.preventDefault();
    if (!passwordFor || !password) return;
    const ssid = passwordFor;
    const key = password;
    setPasswordFor(null);
    setPassword("");
    void connectNetwork(ssid, key);
  };

  const scannedConnected = networks?.filter((n) => n.connected || (activeSsid && n.ssid === activeSsid)) ?? [];
  const connectedList: WifiNetwork[] =
    scannedConnected.length > 0
      ? scannedConnected.map((n) => ({ ...n, connected: true }))
      : wifiEnabled && statusConnected && activeSsid
        ? [{ ssid: activeSsid, signal: 80, secured: true, connected: true, known: true }]
        : [];
  const connectedSsidSet = new Set(connectedList.map((n) => n.ssid));
  const availableList = networks?.filter((n) => !n.connected && !connectedSsidSet.has(n.ssid)) ?? [];

  return (
    <div className="sb-pop-inner sb-pop-wifi">
      <div className="sb-pop-header">
        <div className="sb-pop-title-group">
          {wifiEnabled ? <Wifi size={14} className="sb-pop-title-icon" /> : <WifiOff size={14} className="sb-pop-title-icon is-dim" />}
          <span className="sb-pop-title">Wi-Fi</span>
        </div>
        <div className="sb-pop-header-actions">
          <button
            type="button"
            role="switch"
            aria-checked={wifiEnabled}
            className={`sb-switch ${wifiEnabled ? "is-on" : ""}`}
            onClick={handleToggleWifi}
            title={wifiEnabled ? "Tắt Wi-Fi" : "Bật Wi-Fi"}
          >
            <span className="sb-switch-thumb" />
          </button>
        </div>
      </div>

      {!wifiEnabled ? (
        <div className="sb-pop-off-box">
          <WifiOff size={24} className="sb-pop-off-icon" />
          <div className="sb-pop-off-text">Wi-Fi đang tắt</div>
          <button type="button" className="sb-accent-btn" onClick={handleToggleWifi}>
            Bật Wi-Fi
          </button>
        </div>
      ) : (
        <div className="sb-pop-list sb-wifi-list">
          {networks === null && connectedList.length === 0 && (
            <div className="sb-pop-empty">Đang quét mạng Wi-Fi...</div>
          )}

          {connectedList.map((n) => (
            <div key={`conn-${n.ssid}`} className="sb-wifi-row is-connected">
              <div className="sb-active-bar" />
              <WifiSignalBars signal={n.signal} connected />
              <div className="sb-wifi-meta">
                <span className="sb-wifi-ssid">{n.ssid}</span>
                <span className="sb-wifi-sub is-connected">
                  {n.secured ? "Đã kết nối, bảo mật" : "Đã kết nối"}
                </span>
              </div>
              <button
                type="button"
                className="sb-chip-btn"
                disabled={busySsid === n.ssid}
                onClick={() => void disconnectWifi(n.ssid)}
              >
                {busySsid === n.ssid ? "Đang ngắt..." : "Ngắt kết nối"}
              </button>
            </div>
          ))}

          {networks !== null && networks.length === 0 && connectedList.length === 0 && (
            <div className="sb-pop-empty">Không tìm thấy mạng Wi-Fi nào</div>
          )}

          {availableList.map((n) => (
            <div key={n.ssid} className="sb-wifi-item-wrap">
              <div
                className={`sb-wifi-row ${busySsid === n.ssid ? "is-busy" : ""}`}
                onClick={() => handleNetworkClick(n)}
              >
                <WifiSignalBars signal={n.signal} />
                <div className="sb-wifi-meta">
                  <span className="sb-wifi-ssid">{n.ssid}</span>
                  {busySsid === n.ssid && (
                    <span className="sb-wifi-sub">Đang kết nối...</span>
                  )}
                </div>
                {n.secured && <Lock size={11.5} className="sb-wifi-lock" />}
              </div>

              {passwordFor === n.ssid && (
                <form className="sb-wifi-pw-form" onSubmit={handleSubmitPassword}>
                  <input
                    type="password"
                    autoFocus
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Nhập mật khẩu Wi-Fi..."
                    spellCheck={false}
                  />
                  <button type="submit" className="sb-pw-submit" disabled={!password}>
                    Kết nối
                  </button>
                  <button
                    type="button"
                    className="sb-pw-cancel"
                    onClick={() => {
                      setPasswordFor(null);
                      setPassword("");
                    }}
                  >
                    Hủy
                  </button>
                </form>
              )}
            </div>
          ))}
        </div>
      )}

      {error && <div className="sb-pop-error">{error}</div>}

      <div className="sb-pop-footer-row">
        <button
          type="button"
          className="sb-pop-footer-btn sb-pop-footer-grow"
          onClick={() => {
            openWifiSettings();
            onClose();
          }}
        >
          <Settings size={12.5} />
          <span>Cài đặt Wi-Fi khác</span>
        </button>
        {wifiEnabled && (
          <button
            type="button"
            className={`sb-pop-footer-refresh ${scanning ? "is-spinning" : ""}`}
            onClick={() => {
              void Promise.resolve(onRefreshWifiStatus?.()).catch(() => {});
              void refresh();
            }}
            title="Quét lại mạng Wi-Fi"
          >
            <RefreshCw size={13} />
          </button>
        )}
      </div>
    </div>
  );
}

function VolumePopoverBody({
  volume,
  isMuted,
  onVolumeChange,
  onAudioSynced,
  onClose,
}: {
  volume: number;
  isMuted: boolean;
  onVolumeChange?: (next: number) => void;
  onAudioSynced?: (state: { volume: number; isMuted: boolean }) => void;
  onClose: () => void;
}) {
  const [devices, setDevices] = useState<AudioDevice[] | null>(null);
  const [localVol, setLocalVol] = useState(volume);
  const [localMuted, setLocalMuted] = useState(isMuted);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const draggingMasterRef = useRef(false);

  useEffect(() => {
    if (!draggingMasterRef.current) {
      setLocalVol(volume);
      setLocalMuted(isMuted);
    }
  }, [volume, isMuted]);

  const loadDevices = useCallback(() => {
    invoke<AudioDevice[]>("get_audio_devices")
      .then(setDevices)
      .catch(() => setDevices((prev) => prev ?? []));
  }, []);

  // On-demand ONLY when popup opens + listen to OS volume-change events (zero polling timer).
  useEffect(() => {
    loadDevices();
    invoke<VolumeChangeEvent>("get_volume_state")
      .then((st) => {
        if (!draggingMasterRef.current) {
          setLocalVol(st.volume);
          setLocalMuted(st.is_muted);
          onAudioSynced?.({ volume: st.volume, isMuted: st.is_muted });
        }
      })
      .catch(() => {});

    const unlistenPromise = listen<VolumeChangeEvent>("volume-change", (ev) => {
      if (!draggingMasterRef.current) {
        setLocalVol(ev.payload.volume);
        setLocalMuted(ev.payload.is_muted);
        onAudioSynced?.({ volume: ev.payload.volume, isMuted: ev.payload.is_muted });
      }
    });

    return () => {
      unlistenPromise.then((u) => u()).catch(() => {});
    };
  }, [loadDevices, onAudioSynced]);

  const handleSelectDevice = async (id: string) => {
    setSwitchingId(id);
    try {
      await invoke("set_default_audio_device", { id });
      loadDevices();
      const st = await invoke<VolumeChangeEvent>("get_volume_state");
      setLocalVol(st.volume);
      setLocalMuted(st.is_muted);
      onAudioSynced?.({ volume: st.volume, isMuted: st.is_muted });
    } catch {
      // ignore
    } finally {
      setSwitchingId(null);
    }
  };

  const handleToggleMasterMute = async () => {
    try {
      const res = await invoke<VolumeChangeEvent>("toggle_mute");
      setLocalVol(res.volume);
      setLocalMuted(res.is_muted);
      onAudioSynced?.({ volume: res.volume, isMuted: res.is_muted });
    } catch {
      // ignore
    }
  };

  const handleMasterVolChange = (next: number) => {
    setLocalVol(next);
    if (next > 0 && localMuted) setLocalMuted(false);
    if (onVolumeChange) {
      onVolumeChange(next);
    } else {
      invoke("set_volume", { volume: next }).catch(() => {});
    }
  };

  const displayMasterPct = localMuted ? 0 : Math.round(localVol * 100);
  const activeDevice = devices?.find((d) => d.is_default);

  return (
    <div className="sb-pop-inner sb-pop-volume">
      <div className="sb-pop-header">
        <div className="sb-pop-title-group">
          {activeDevice?.is_headphones ? (
            <Headphones size={14} className="sb-pop-title-icon" />
          ) : (
            <Volume2 size={14} className="sb-pop-title-icon" />
          )}
          <span className="sb-pop-title">Âm thanh</span>
        </div>
        <span className="sb-pop-badge">{displayMasterPct}%</span>
      </div>

      <div className="sb-mixer-row sb-mixer-master">
        <button
          type="button"
          className={`sb-mixer-mute-btn ${localMuted ? "is-muted" : ""}`}
          onClick={() => void handleToggleMasterMute()}
          title={localMuted ? "Bật âm thanh hệ thống" : "Tắt tiếng hệ thống"}
        >
          {activeDevice?.is_headphones && !localMuted && localVol > 0.005 ? (
            <Headphones size={14} />
          ) : localMuted || localVol <= 0.005 ? (
            <VolumeX size={14} />
          ) : localVol < 0.45 ? (
            <Volume1 size={14} />
          ) : (
            <Volume2 size={14} />
          )}
        </button>
        <div className="sb-mixer-info">
          <div className="sb-slider-track">
            <div className="sb-slider-fill" style={{ width: `${displayMasterPct}%` }} />
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={localMuted ? 0 : localVol}
              className="sb-slider-input"
              onPointerDown={() => { draggingMasterRef.current = true; }}
              onPointerUp={() => { draggingMasterRef.current = false; }}
              onPointerCancel={() => { draggingMasterRef.current = false; }}
              onChange={(e) => handleMasterVolChange(parseFloat(e.target.value))}
            />
          </div>
        </div>
        <span className="sb-mixer-pct-inline">{displayMasterPct}%</span>
      </div>

      <div className="sb-pop-section-label">Thiết bị đầu ra</div>
      <div className="sb-audio-devices">
        {devices === null ? (
          <div className="sb-pop-empty">Đang tải thiết bị...</div>
        ) : devices.length === 0 ? (
          <div className="sb-pop-empty">Không có thiết bị phát nào</div>
        ) : (
          devices.map((d) => (
            <button
              key={d.id}
              type="button"
              className={`sb-device-row ${d.is_default ? "is-default" : ""} ${switchingId === d.id ? "is-busy" : ""}`}
              onClick={() => !d.is_default && void handleSelectDevice(d.id)}
            >
              {d.is_default && <span className="sb-active-bar" />}
              <span className="sb-device-icon">
                {d.is_headphones ? <Headphones size={13.5} /> : <Volume2 size={13.5} />}
              </span>
              <span className="sb-device-name" title={d.name}>{d.name}</span>
            </button>
          ))
        )}
      </div>

      <button
        type="button"
        className="sb-pop-footer-btn"
        onClick={() => {
          invoke("open_sound_settings").catch(() => {});
          onClose();
        }}
      >
        <Settings size={12.5} />
        <span>Cài đặt âm thanh khác</span>
      </button>
    </div>
  );
}

function CalendarPopoverBody({
  caldav,
  timeFormat24h,
  onClose,
}: {
  caldav?: CaldavState;
  timeFormat24h: boolean;
  onClose: () => void;
}) {
  return (
    <div className="sb-pop-inner sb-pop-calendar-inner">
      <div className="sb-pop-header">
        <div className="sb-pop-title-group">
          <Calendar size={14} className="sb-pop-title-icon" />
          <span className="sb-pop-title">Lịch & Sự kiện</span>
        </div>
      </div>

      <div className="sb-pop-calendar-body">
        <NotchCalendar
          caldav={caldav ?? EMPTY_CALDAV}
          hour12={!timeFormat24h}
          compact
        />
      </div>

      <button
        type="button"
        className="sb-pop-footer-btn"
        onClick={() => {
          invoke("open_calendar_window").catch(() => {});
          onClose();
        }}
      >
        <Calendar size={12.5} />
        <span>Mở lịch đầy đủ</span>
      </button>
    </div>
  );
}

function formatNotificationTime(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}`;
}

function NotificationPopoverBody({
  initialState,
  onSyncNotifications,
}: {
  initialState?: NotificationCenterState;
  onSyncNotifications?: (next: NotificationCenterState) => void;
}) {
  const [state, setState] = useState<NotificationCenterState>(
    () => initialState ?? { dnd_enabled: false, notifications: [] }
  );
  const [loading, setLoading] = useState(true);

  const loadOnDemand = useCallback(() => {
    invoke<NotificationCenterState>("get_notifications_state")
      .then((res) => {
        setState(res);
        onSyncNotifications?.(res);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [onSyncNotifications]);

  // Query notifications on-demand ONLY when popover opens.
  useEffect(() => {
    loadOnDemand();
  }, [loadOnDemand]);

  const handleToggleDnd = () => {
    const next = !state.dnd_enabled;
    const optimistic = { ...state, dnd_enabled: next };
    setState(optimistic);
    onSyncNotifications?.(optimistic);
    invoke<boolean>("set_windows_dnd", { enabled: next })
      .then((actual) => {
        setState((prev) => {
          const synced = { ...prev, dnd_enabled: actual };
          onSyncNotifications?.(synced);
          return synced;
        });
      })
      .catch(() => {});
  };

  const handleDismissOne = (id: string) => {
    setState((prev) => {
      const next = { ...prev, notifications: prev.notifications.filter((n) => n.id !== id) };
      onSyncNotifications?.(next);
      return next;
    });
    invoke("dismiss_windows_notification", { id }).catch(() => {});
  };

  const handleClearAll = () => {
    setState((prev) => {
      const next = { ...prev, notifications: [] };
      onSyncNotifications?.(next);
      return next;
    });
    invoke("clear_windows_notifications").catch(() => {});
  };

  const list = state.notifications;

  return (
    <div className="sb-pop-inner sb-pop-notifications-inner">
      <div className="sb-pop-header">
        <div className="sb-pop-title-group">
          <span className="sb-pop-title">Thông báo</span>
        </div>
        <div className="sb-pop-header-actions">
          <button
            type="button"
            className={`sb-dnd-btn ${state.dnd_enabled ? "is-on" : ""}`}
            onClick={handleToggleDnd}
            title={state.dnd_enabled ? "Tắt Không làm phiền" : "Bật Không làm phiền"}
            aria-pressed={state.dnd_enabled}
          >
            <BellZzIcon size={13.5} />
          </button>
          {list.length > 0 && (
            <button
              type="button"
              className="sb-chip-btn"
              onClick={handleClearAll}
            >
              Xóa tất cả
            </button>
          )}
        </div>
      </div>

      {loading && list.length === 0 ? (
        <div className="sb-notif-empty">
          <span>Đang tải thông báo...</span>
        </div>
      ) : list.length === 0 ? (
        <div className="sb-notif-empty">
          <span>Không có thông báo mới</span>
        </div>
      ) : (
        <div className="sb-pop-list sb-notif-list">
          {list.map((n) => (
            <div key={n.id} className="sb-notif-card">
              <div className="sb-notif-card-top">
                <span className="sb-notif-app">{n.app_name}</span>
                <div className="sb-notif-card-actions">
                  {n.timestamp_ms > 0 && (
                    <span className="sb-notif-time">{formatNotificationTime(n.timestamp_ms)}</span>
                  )}
                  <button
                    type="button"
                    className="sb-notif-dismiss"
                    onClick={() => handleDismissOne(n.id)}
                    title="Xóa thông báo"
                  >
                    <X size={11.5} />
                  </button>
                </div>
              </div>
              <div className="sb-notif-title">{n.title}</div>
              {n.body && <div className="sb-notif-body">{n.body}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function StatusBarPopovers({
  kind,
  popoverRef,
  onClose,
  keyboard,
  onKeyboardUpdated,
  volume,
  isMuted,
  onVolumeChange,
  onAudioSynced,
  wifiStatus,
  onToggleWifi,
  onRefreshWifiStatus,
  caldav,
  timeFormat24h = true,
  notificationsState,
  onSyncNotifications,
}: StatusBarPopoversProps) {
  return (
    <div className="status-bar-tray-popover-wrap">
      <div
        ref={popoverRef}
        className={`status-bar-tray-popover nectar sb-pop-${kind}`}
        onClick={(e) => e.stopPropagation()}
      >
        {kind === "ime" && (
          <ImePopoverBody
            keyboard={keyboard}
            onKeyboardUpdated={onKeyboardUpdated}
            onClose={onClose}
          />
        )}
        {kind === "wifi" && (
          <WifiPopoverBody
            wifiStatus={wifiStatus}
            onToggleWifi={onToggleWifi}
            onRefreshWifiStatus={onRefreshWifiStatus}
            onClose={onClose}
          />
        )}
        {kind === "volume" && (
          <VolumePopoverBody
            volume={volume}
            isMuted={isMuted}
            onVolumeChange={onVolumeChange}
            onAudioSynced={onAudioSynced}
            onClose={onClose}
          />
        )}
        {kind === "calendar" && (
          <CalendarPopoverBody
            caldav={caldav}
            timeFormat24h={timeFormat24h}
            onClose={onClose}
          />
        )}
        {kind === "notifications" && (
          <NotificationPopoverBody
            initialState={notificationsState}
            onSyncNotifications={onSyncNotifications}
          />
        )}
      </div>
    </div>
  );
}
