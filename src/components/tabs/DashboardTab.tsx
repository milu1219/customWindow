import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CalendarDays, Music, Pause, Play, SkipBack, SkipForward, Zap } from "lucide-react";
import type { CaldavState } from "../../hooks/useCaldav";
import { formatWeatherTemp, type WeatherData } from "../../utils/weatherVi";

interface MediaInfo {
  title: string;
  artist: string;
  is_playing: boolean;
  has_media: boolean;
  artwork?: string[];
  duration_ms?: number;
  source_id?: string;
}

interface DashboardTabProps {
  mediaInfo: MediaInfo;
  albumArtUrl: string | null;
  isPlaying: boolean;
  onTogglePlayPause: () => void;
  onSkipPrevious: () => void;
  onSkipNext: () => void;
  batteryLevel: number;
  isCharging: boolean;
  weather: WeatherData;
  caldav?: CaldavState;
  hour12?: boolean;
  batterySaverEnabled: boolean;
  onToggleBatterySaver: () => void;
}

const SHORT_VI_DAYS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
const EMPTY_CALDAV: CaldavState = {
  connected: false,
  syncedAt: null,
  account: null,
  links: [],
  calendars: [],
  events: [],
};

const iconCache = new Map<string, string | null>();

function fallbackAppBadgeLabel(sourceId?: string): string | null {
  if (!sourceId) return null;
  const low = sourceId.toLowerCase();
  if (low.includes("spotify")) return "S";
  if (low.includes("brave")) return "B";
  if (low.includes("chrome")) return "C";
  if (low.includes("edge") || low.includes("msedge")) return "E";
  if (low.includes("firefox")) return "F";
  if (low.includes("vlc")) return "V";
  return null;
}

export function DashboardTab({
  mediaInfo,
  albumArtUrl,
  isPlaying,
  onTogglePlayPause,
  onSkipPrevious,
  onSkipNext,
  batteryLevel,
  isCharging,
  weather,
  caldav = EMPTY_CALDAV,
  hour12 = false,
  batterySaverEnabled,
  onToggleBatterySaver,
}: DashboardTabProps) {
  const [sourceIcon, setSourceIcon] = useState<string | null>(null);
  const sourceId = mediaInfo.source_id?.trim() || "";

  useEffect(() => {
    if (!sourceId) {
      setSourceIcon(null);
      return;
    }
    if (iconCache.has(sourceId)) {
      setSourceIcon(iconCache.get(sourceId) ?? null);
      return;
    }
    let alive = true;
    invoke<string | null>("get_app_icon", {
      path: sourceId,
      name: null,
      hwnd: null,
      args: null,
    })
      .then((icon) => {
        iconCache.set(sourceId, icon ?? null);
        if (alive) setSourceIcon(icon ?? null);
      })
      .catch(() => {
        iconCache.set(sourceId, null);
        if (alive) setSourceIcon(null);
      });
    return () => {
      alive = false;
    };
  }, [sourceId]);

  const now = new Date();
  const monthLabel = `Th${now.getMonth() + 1}`;
  const days = useMemo(() => {
    const base = new Date();
    base.setHours(0, 0, 0, 0);
    return [-2, -1, 0, 1, 2].map((offset) => {
      const d = new Date(base);
      d.setDate(base.getDate() + offset);
      return {
        key: d.toDateString(),
        dow: SHORT_VI_DAYS[d.getDay()],
        num: d.getDate(),
        isToday: offset === 0,
      };
    });
  }, [now.toDateString()]);

  const todayEventText = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startSec = Math.floor(startOfToday.getTime() / 1000);
    const endSec = startSec + 86400;
    const currentSec = Math.floor(Date.now() / 1000);

    const todayEvents = caldav.events
      .filter((e) => e.end > startSec && e.start < endSec)
      .sort((a, b) => a.start - b.start);

    if (todayEvents.length === 0) return null;
    const nextOrCurrent = todayEvents.find((e) => e.end > currentSec) ?? todayEvents[0];
    if (nextOrCurrent.allDay) return nextOrCurrent.title;
    const t = new Date(nextOrCurrent.start * 1000).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hour12,
    });
    return `${t} • ${nextOrCurrent.title}`;
  }, [caldav.events, hour12]);

  const WeatherIcon = weather.weatherIcon;
  const tempText = formatWeatherTemp(weather.temperature, weather.tempUnit);
  const badgeLetter = fallbackAppBadgeLabel(sourceId);

  return (
    <div className="notch-overview-grid">
      {/* Cột 1: Trình phát nhạc thu gọn */}
      <div className="nov-music">
        <div
          className="nov-art-wrap"
          onClick={(e) => {
            e.stopPropagation();
            invoke("open_media_source_app").catch(() => {});
          }}
          title="Mở ứng dụng đang phát"
        >
          {albumArtUrl ? (
            <img src={albumArtUrl} alt={mediaInfo.title || "Album Art"} className="nov-art-img" draggable={false} />
          ) : (
            <div className="nov-art-placeholder">
              <Music size={22} />
            </div>
          )}
          {(sourceIcon || badgeLetter || mediaInfo.has_media) && (
            <span className="nov-source-badge" aria-hidden="true">
              {sourceIcon ? (
                <img src={sourceIcon} alt="" draggable={false} />
              ) : badgeLetter ? (
                <span>{badgeLetter}</span>
              ) : (
                <Music size={9} strokeWidth={2.4} />
              )}
            </span>
          )}
        </div>

        <div className="nov-track-col">
          <div className="nov-track-title" title={mediaInfo.title || "Chưa có bài hát nào"}>
            {mediaInfo.title || "Chưa có bài hát nào"}
          </div>
          <div className="nov-track-artist" title={mediaInfo.artist || "Không rõ nghệ sĩ"}>
            {mediaInfo.artist || "Không rõ nghệ sĩ"}
          </div>
          <div className="nov-controls">
            <button
              type="button"
              className="nov-ctrl-btn"
              onClick={(e) => {
                e.stopPropagation();
                onSkipPrevious();
              }}
              title="Bài trước"
              aria-label="Bài trước"
            >
              <SkipBack size={15} fill="currentColor" />
            </button>
            <button
              type="button"
              className="nov-ctrl-btn is-play"
              onClick={(e) => {
                e.stopPropagation();
                onTogglePlayPause();
              }}
              title={isPlaying ? "Tạm dừng" : "Phát"}
              aria-label="Phát / Tạm dừng"
            >
              {isPlaying ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
            </button>
            <button
              type="button"
              className="nov-ctrl-btn"
              onClick={(e) => {
                e.stopPropagation();
                onSkipNext();
              }}
              title="Bài tiếp"
              aria-label="Bài tiếp"
            >
              <SkipForward size={15} fill="currentColor" />
            </button>
          </div>
        </div>
      </div>

      {/* Cột 2: Lịch dải ngang 5 ngày & Sự kiện hôm nay */}
      <button
        type="button"
        className="nov-calendar"
        onClick={(e) => {
          e.stopPropagation();
          invoke("open_calendar_window").catch(() => {});
        }}
        title="Mở lịch đầy đủ"
      >
        <div className="nov-cal-top">
          <span className="nov-cal-month">{monthLabel}</span>
          <div className="nov-cal-strip">
            {days.map((d) => (
              <div key={d.key} className={`nov-cal-day ${d.isToday ? "is-today" : ""}`}>
                <span className="nov-cal-dow">{d.dow}</span>
                <span className="nov-cal-num">{d.num}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="nov-cal-event">
          <CalendarDays size={12} strokeWidth={2} className="nov-cal-event-icon" />
          <span className="nov-cal-event-text">{todayEventText || "Hôm nay không có sự kiện"}</span>
        </div>
      </button>

      {/* Cột 3: Nút tiện ích tròn/pill Thời tiết + Tiết kiệm pin */}
      <div className="nov-utility-col">
        <button
          type="button"
          className={`nov-utility-pill ${batterySaverEnabled ? "is-saver-on" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggleBatterySaver();
          }}
          title={batterySaverEnabled ? "Đang bật Tiết kiệm pin (bấm để tắt)" : `Pin ${batteryLevel}%${isCharging ? " (Đang sạc)" : ""} • Bấm bật Tiết kiệm pin`}
        >
          <div className="nov-util-weather">
            <WeatherIcon size={17} strokeWidth={2} />
            <span>{tempText}</span>
          </div>
          <div className="nov-util-saver">
            <Zap size={10} strokeWidth={2.4} fill={batterySaverEnabled ? "currentColor" : "none"} />
            <span>{batterySaverEnabled ? "Tiết kiệm" : `${batteryLevel}%`}</span>
          </div>
        </button>
      </div>
    </div>
  );
}
