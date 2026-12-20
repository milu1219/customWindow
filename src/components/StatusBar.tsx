import { useEffect, useState, type MouseEvent, type RefObject, type WheelEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Bell, ChevronUp, Headphones, Plus, Volume1, Volume2, VolumeX, Wifi, WifiOff } from "lucide-react";
import { useT } from "../i18n";
import type { CaldavState } from "../hooks/useCaldav";
import { getWifiUiState, type WifiStatus } from "../hooks/useWifiControl";
import type { WidgetConfig } from "./StatusWidgetConfig";
import { MiniStatusWidget, type MiniStatusWidgetData } from "./MiniStatusWidget";
import {
  BellZzIcon,
  StatusBarPopovers,
  type KeyboardLayoutInfo,
  type NotificationCenterState,
  type TrayPopoverKind,
} from "./StatusBarPopovers";

interface WorkspaceAppIcon {
  name: string;
  path: string;
  icon?: string | null;
}

interface VirtualDesktopState {
  count: number;
  current: number;
  apps_by_desktop?: WorkspaceAppIcon[][];
}

export type StatusBarWifi = WifiStatus;

export interface StatusBarAudioOutput {
  id: string;
  name: string;
  is_headphones: boolean;
}

export interface StatusBarProps {
  dropdownOpen: boolean;
  trayPopover?: TrayPopoverKind | null;
  trayPopoverRef?: RefObject<HTMLDivElement | null>;
  onToggleTrayPopover?: (kind: TrayPopoverKind) => void;
  onCloseTrayPopover?: () => void;
  onAudioSynced?: (state: { volume: number; isMuted: boolean }) => void;
  onToggleWifi?: () => void;
  onRefreshWifiStatus?: () => Promise<boolean | void> | void;
  timeFormat24h: boolean;
  onClockEnter: () => void;
  onClockLeave: () => void;
  onClockClick: () => void;
  onCloseDropdown?: () => void;
  wifiStatus?: StatusBarWifi | null;
  audioOutput?: StatusBarAudioOutput | null;
  volume?: number;
  isMuted?: boolean;
  onVolumeChange?: (vol: number) => void;
  batteryLevel?: number;
  isCharging?: boolean;
  hasBattery?: boolean;
  lowBatteryThreshold?: number;
  statusWidgets?: WidgetConfig;
  statusWidgetData?: MiniStatusWidgetData;
  caldav?: CaldavState;
}

function StatusBarBatteryIcon({
  charging,
  level,
  threshold = 20,
}: {
  charging: boolean;
  level: number;
  threshold?: number;
}) {
  const pct = Math.min(Math.max(level, 0), 100);
  const fillColor = charging
    ? "#32D74B"
    : pct <= threshold
      ? "#FF453A"
      : "currentColor";

  return (
    <span className="status-bar-batt-icon-wrap" aria-hidden="true">
      <svg width="18" height="10" viewBox="0 0 20 10" fill="none">
        <rect
          x="1.5"
          y="1"
          width="14.5"
          height="8"
          rx="2.2"
          stroke="currentColor"
          strokeOpacity={0.55}
          strokeWidth="1.2"
        />
        <path
          d="M17.5 3.6V6.4"
          stroke="currentColor"
          strokeOpacity={0.55}
          strokeWidth="1.3"
          strokeLinecap="round"
        />
        <rect
          x="3.2"
          y="2.7"
          width={Math.max(0.8, (pct / 100) * 11.1)}
          height="4.6"
          rx="1"
          fill={fillColor}
        />
      </svg>
      {charging && (
        <span className="status-bar-batt-bolt">
          <svg width="7" height="10" viewBox="0 0 8 12" fill="currentColor">
            <path d="M4.5 0L0 7H3.5L2.5 12L8 5H4.5L5.5 0H4.5Z" />
          </svg>
        </span>
      )}
    </span>
  );
}

export function StatusBar({
  dropdownOpen,
  trayPopover = null,
  trayPopoverRef,
  onToggleTrayPopover,
  onCloseTrayPopover,
  onAudioSynced,
  onToggleWifi,
  onRefreshWifiStatus,
  timeFormat24h,
  onClockEnter,
  onClockLeave,
  onClockClick,
  onCloseDropdown,
  wifiStatus,
  audioOutput,
  volume = 0.5,
  isMuted = false,
  onVolumeChange,
  batteryLevel = 100,
  isCharging = false,
  hasBattery = true,
  lowBatteryThreshold = 20,
  statusWidgets,
  statusWidgetData,
  caldav,
}: StatusBarProps) {
  const t = useT();
  const [vd, setVd] = useState<VirtualDesktopState>({ count: 1, current: 0, apps_by_desktop: [] });
  const [now, setNow] = useState(() => new Date());
  const [keyboardLayout, setKeyboardLayout] = useState<KeyboardLayoutInfo>({
    code: "ENG",
    name: "English",
    langId: 0x0409,
    layoutCount: 1,
  });
  const [notificationsState, setNotificationsState] = useState<NotificationCenterState>({
    dnd_enabled: false,
    notifications: [],
  });

  // Read initial Windows DND & notification badge count once on startup (no continuous background polling).
  useEffect(() => {
    invoke<NotificationCenterState>("get_notifications_state")
      .then(setNotificationsState)
      .catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    let debounceId: number | null = null;

    const applyVd = (res: VirtualDesktopState | null | undefined) => {
      if (!alive || !res || typeof res.count !== "number") return;
      setVd({
        count: Math.max(1, res.count),
        current: Math.max(0, res.current),
        apps_by_desktop: Array.isArray(res.apps_by_desktop) ? res.apps_by_desktop : [],
      });
    };

    const refreshVd = () => {
      invoke<VirtualDesktopState>("get_virtual_desktops")
        .then(applyVd)
        .catch(() => {});
    };

    refreshVd();

    const unlistenVd = listen<VirtualDesktopState>("virtual-desktops-changed", (ev) => {
      applyVd(ev.payload);
    });

    const unlistenWin = listen("windows-changed", () => {
      if (debounceId !== null) window.clearTimeout(debounceId);
      debounceId = window.setTimeout(refreshVd, 140);
    });

    const pollId = window.setInterval(refreshVd, 4000);

    return () => {
      alive = false;
      if (debounceId !== null) window.clearTimeout(debounceId);
      window.clearInterval(pollId);
      unlistenVd.then((f) => f());
      unlistenWin.then((f) => f());
    };
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 5000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let active = true;
    const syncKeyboardLayout = () => {
      invoke<KeyboardLayoutInfo>("get_keyboard_layout")
        .then((res) => {
          if (active && res && res.code) {
            setKeyboardLayout(res);
          }
        })
        .catch(() => {});
    };
    syncKeyboardLayout();
    const id = window.setInterval(syncKeyboardLayout, 200);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, []);

  const handleSwitchDesktop = (index: number) => {
    setVd((prev) => ({ ...prev, current: index }));
    invoke<VirtualDesktopState>("switch_virtual_desktop_index", { index })
      .then((res) => {
        if (res) {
          setVd((prev) => ({
            count: Math.max(1, res.count),
            current: Math.max(0, res.current),
            apps_by_desktop: Array.isArray(res.apps_by_desktop) ? res.apps_by_desktop : prev.apps_by_desktop,
          }));
        }
      })
      .catch(() => {});
  };

  const handleCreateDesktop = () => {
    invoke<VirtualDesktopState>("create_virtual_desktop")
      .then((res) => {
        if (res) {
          setVd((prev) => ({
            count: Math.max(1, res.count),
            current: Math.max(0, res.current),
            apps_by_desktop: Array.isArray(res.apps_by_desktop) ? res.apps_by_desktop : prev.apps_by_desktop,
          }));
        }
      })
      .catch(() => {});
  };

  const handleOpenTray = (e: MouseEvent<HTMLButtonElement>) => {
    onCloseDropdown?.();
    onCloseTrayPopover?.();
    const rect = e.currentTarget.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const dx = (rect.left + rect.width / 2 - e.clientX) * dpr;
    const dy = (rect.bottom - e.clientY) * dpr + 8;
    invoke("open_tray_from_button", { dx, dy }).catch(() => {});
  };

  const handleImeClick = () => {
    onCloseDropdown?.();
    onToggleTrayPopover?.("ime");
  };

  const handleImeContext = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    invoke<KeyboardLayoutInfo>("toggle_keyboard_layout")
      .then((res) => {
        if (res && res.code) setKeyboardLayout(res);
      })
      .catch(() => {});
  };

  const handleWifiClick = () => {
    onCloseDropdown?.();
    onToggleTrayPopover?.("wifi");
  };

  const handleVolumeWheel = (e: WheelEvent<HTMLButtonElement>) => {
    if (!onVolumeChange) return;
    const step = 0.05;
    const delta = e.deltaY < 0 ? step : -step;
    const next = Math.min(1, Math.max(0, Math.round((volume + delta) * 100) / 100));
    onVolumeChange(next);
  };

  const handleVolumeClick = () => {
    onCloseDropdown?.();
    onToggleTrayPopover?.("volume");
  };

  const handleVolumeContext = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    invoke("toggle_mute").catch(() => {});
  };

  const dayNames = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
  const dayStr = dayNames[now.getDay()];
  const dd = String(now.getDate()).padStart(2, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const timeStr = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: !timeFormat24h,
  });

  const desktopIndices = Array.from({ length: Math.max(1, vd.count) }, (_, i) => i);

  const { ssid: wifiSsid, connected: wifiConnected, enabled: wifiEnabled } = getWifiUiState(wifiStatus);
  const wifiTitle = !wifiEnabled
    ? t("statusBar.wifi.off")
    : wifiConnected
      ? t("statusBar.wifi.connected", { ssid: wifiSsid || "Wi-Fi" })
      : t("statusBar.wifi.disconnected");

  const volPercent = Math.round(volume * 100);
  const effectiveMuted = isMuted || volPercent <= 0;
  const audioDeviceName = audioOutput?.name || t("cc.outputDevice");
  const volumeTitle = effectiveMuted
    ? t("statusBar.volume.muted", { device: audioDeviceName })
    : t("statusBar.volume.level", { percent: volPercent, device: audioDeviceName });

  const batteryTitle =
    isCharging && batteryLevel >= 100
      ? t("statusBar.battery.full")
      : isCharging
        ? t("statusBar.battery.charging", { percent: batteryLevel })
        : t("statusBar.battery.onBattery", { percent: batteryLevel });

  return (
    <div className="status-bar-shell">
      <div className="status-bar-left">
        <div className="status-bar-workspaces" role="group" aria-label="Không gian làm việc">
          {desktopIndices.map((idx) => {
            const isActive = idx === vd.current;
            const apps = (vd.apps_by_desktop?.[idx] ?? []).slice(0, 4);
            const hasApps = apps.length > 0;
            const tooltip = hasApps
              ? `Màn hình ảo ${idx + 1} • ${apps.map((a) => a.name).join(", ")}`
              : `Màn hình ảo ${idx + 1}`;
            return (
              <button
                key={idx}
                type="button"
                className={`status-bar-ws-btn ${isActive ? "is-active" : ""} ${hasApps ? "has-apps" : ""}`}
                onClick={() => handleSwitchDesktop(idx)}
                title={tooltip}
              >
                <span>{idx + 1}</span>
                {hasApps && (
                  <span className="status-bar-ws-apps">
                    {apps.map((appItem, appIdx) =>
                      appItem.icon ? (
                        <img
                          key={`${appItem.path}-${appIdx}`}
                          src={appItem.icon}
                          alt={appItem.name}
                          className="status-bar-ws-app-icon"
                          draggable={false}
                        />
                      ) : (
                        <span
                          key={`${appItem.path}-${appIdx}`}
                          className="status-bar-ws-app-dot"
                        >
                          {appItem.name.slice(0, 1).toUpperCase()}
                        </span>
                      )
                    )}
                  </span>
                )}
              </button>
            );
          })}
          <button
            type="button"
            className="status-bar-ws-btn status-bar-ws-add"
            onClick={handleCreateDesktop}
            title="Thêm không gian làm việc mới (Win + Ctrl + D)"
          >
            <Plus size={12} strokeWidth={2.4} />
          </button>
        </div>
      </div>

      <div className="status-bar-center">
        <div className="status-bar-center-side is-left">
          {statusWidgetData &&
            statusWidgets?.left
              .filter((id) => id !== "battery" && id !== "clock")
              .map((id) => (
                <MiniStatusWidget
                  key={`sb-left-${id}`}
                  id={id}
                  data={statusWidgetData}
                  variant="bar"
                  renderBatteryIcon={() => (
                    <StatusBarBatteryIcon
                      charging={isCharging}
                      level={batteryLevel}
                      threshold={lowBatteryThreshold}
                    />
                  )}
                />
              ))}
        </div>

        <button
          type="button"
          className={`status-bar-center-pill ${dropdownOpen ? "is-open" : ""}`}
          onMouseEnter={onClockEnter}
          onMouseLeave={onClockLeave}
          onClick={onClockClick}
          title={dropdownOpen ? undefined : "Di chuột hoặc bấm để mở bảng điều khiển Nectar"}
        >
          <span className="status-bar-center-time">{timeStr}</span>
        </button>

        <div className="status-bar-center-side is-right">
          {statusWidgetData &&
            statusWidgets?.right
              .filter((id) => id !== "battery" && id !== "clock")
              .map((id) => (
                <MiniStatusWidget
                  key={`sb-right-${id}`}
                  id={id}
                  data={statusWidgetData}
                  variant="bar"
                  renderBatteryIcon={() => (
                    <StatusBarBatteryIcon
                      charging={isCharging}
                      level={batteryLevel}
                      threshold={lowBatteryThreshold}
                    />
                  )}
                />
              ))}
        </div>
      </div>

      <div className="status-bar-right">
        <div className="status-bar-tray-pill" role="group" aria-label="Khay hệ thống">
          <button
            type="button"
            className="status-bar-tray-btn status-bar-tray-chevron"
            onClick={handleOpenTray}
            title={t("statusBar.tray.tooltip")}
          >
            <ChevronUp size={13} strokeWidth={2.2} />
          </button>

          <button
            type="button"
            className={`status-bar-tray-btn status-bar-tray-ime ${trayPopover === "ime" ? "is-active-pop" : ""}`}
            onMouseEnter={() => {
              invoke<KeyboardLayoutInfo>("get_keyboard_layout")
                .then((res) => {
                  if (res && res.code) setKeyboardLayout(res);
                })
                .catch(() => {});
            }}
            onClick={handleImeClick}
            onContextMenu={handleImeContext}
            title={`${keyboardLayout.name} — Bấm để chọn bộ gõ (chuột phải để chuyển nhanh)`}
          >
            {keyboardLayout.code}
          </button>

          <button
            type="button"
            className={`status-bar-tray-btn ${!wifiEnabled ? "is-muted-state" : ""} ${trayPopover === "wifi" ? "is-active-pop" : ""}`}
            onClick={handleWifiClick}
            title={wifiTitle}
          >
            {wifiEnabled ? (
              <Wifi size={13} strokeWidth={2.1} style={!wifiConnected ? { opacity: 0.65 } : undefined} />
            ) : (
              <WifiOff size={13} strokeWidth={2.1} />
            )}
          </button>

          <button
            type="button"
            className={`status-bar-tray-btn status-bar-tray-volume ${effectiveMuted ? "is-muted-state" : ""} ${trayPopover === "volume" ? "is-active-pop" : ""}`}
            onWheel={handleVolumeWheel}
            onClick={handleVolumeClick}
            onContextMenu={handleVolumeContext}
            title={`${volumeTitle} — Bấm để mở bộ trộn âm lượng (cuộn để chỉnh, chuột phải tắt tiếng)`}
          >
            {audioOutput?.is_headphones ? (
              <Headphones size={13} strokeWidth={2.1} />
            ) : effectiveMuted ? (
              <VolumeX size={13} strokeWidth={2.1} />
            ) : volPercent < 50 ? (
              <Volume1 size={13} strokeWidth={2.1} />
            ) : (
              <Volume2 size={13} strokeWidth={2.1} />
            )}
          </button>

          {hasBattery && (
            <div className="status-bar-tray-battery" title={batteryTitle}>
              <StatusBarBatteryIcon
                charging={isCharging}
                level={batteryLevel}
                threshold={lowBatteryThreshold}
              />
              <span className="status-bar-batt-pct">{batteryLevel}%</span>
            </div>
          )}

          <button
            type="button"
            className={`status-bar-tray-btn status-bar-tray-date ${trayPopover === "calendar" ? "is-active-pop" : ""}`}
            onClick={() => {
              onCloseDropdown?.();
              onToggleTrayPopover?.("calendar");
            }}
            title={`${dayStr}, ${dd}/${mm} — Bấm để xem lịch & sự kiện`}
          >
            {`${dayStr}, ${dd}/${mm}`}
          </button>

          <button
            type="button"
            className={`status-bar-tray-btn status-bar-bell-btn ${trayPopover === "notifications" ? "is-active-pop" : ""}`}
            onClick={() => {
              onCloseDropdown?.();
              onToggleTrayPopover?.("notifications");
            }}
            title={
              notificationsState.dnd_enabled
                ? "Thông báo (Đang bật Không làm phiền)"
                : notificationsState.notifications.length > 0
                  ? `Thông báo (${notificationsState.notifications.length} mới)`
                  : "Thông báo"
            }
          >
            {notificationsState.dnd_enabled ? (
              <BellZzIcon size={13} strokeWidth={2.1} />
            ) : (
              <Bell size={13} strokeWidth={2.1} />
            )}
            {!notificationsState.dnd_enabled && notificationsState.notifications.length > 0 && (
              <span className="status-bar-bell-dot" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {trayPopover && trayPopoverRef && (
        <StatusBarPopovers
          kind={trayPopover}
          popoverRef={trayPopoverRef}
          onClose={() => onCloseTrayPopover?.()}
          keyboard={keyboardLayout}
          onKeyboardUpdated={setKeyboardLayout}
          volume={volume}
          isMuted={isMuted}
          onVolumeChange={onVolumeChange}
          onAudioSynced={onAudioSynced}
          wifiStatus={wifiStatus}
          onToggleWifi={onToggleWifi}
          onRefreshWifiStatus={onRefreshWifiStatus}
          caldav={caldav}
          timeFormat24h={timeFormat24h}
          notificationsState={notificationsState}
          onSyncNotifications={setNotificationsState}
        />
      )}
    </div>
  );
}
