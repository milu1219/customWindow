import { useState, useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Play, Pause, SkipBack, SkipForward, Music, Headphones, Volume2, VolumeX } from "lucide-react";
import { setVisibleInterval } from "../../hooks/visibleInterval";
import { formatMediaDuration, formatMediaTime } from "../../utils/mediaTime";

interface AudioOutputInfo {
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
}

interface MediaTabProps {
  mediaInfo: MediaInfo;
  albumArtUrl: string | null;
  isPlaying: boolean;
  onTogglePlayPause: () => void;
  onSkipPrevious: () => void;
  onSkipNext: () => void;
  audioOutput?: AudioOutputInfo | null;
  volume?: number;
  onVolumeChange?: (val: number) => void;
  active?: boolean;
}

export function MediaTab({
  mediaInfo,
  albumArtUrl,
  isPlaying,
  onTogglePlayPause,
  onSkipPrevious,
  onSkipNext,
  audioOutput,
  volume = 0.5,
  onVolumeChange,
  active = true,
}: MediaTabProps) {
  const duration = mediaInfo.duration_ms && mediaInfo.duration_ms > 0 ? mediaInfo.duration_ms : 0;
  const rawPos = mediaInfo.position_ms ?? 0;
  const updatedAt = mediaInfo.position_updated_at && mediaInfo.position_updated_at > 0 ? mediaInfo.position_updated_at : Date.now();

  const backendPosRef = useRef(rawPos);
  const backendTimeRef = useRef(updatedAt);
  const isSeekingRef = useRef(false);
  const pendingSeekRef = useRef(rawPos);

  const computeLivePosition = useCallback(() => {
    if (duration <= 0) return 0;
    const elapsed = isPlaying ? Math.max(0, Date.now() - backendTimeRef.current) : 0;
    return Math.min(Math.max(0, backendPosRef.current + elapsed), duration);
  }, [duration, isPlaying]);

  const [positionMs, setPositionMs] = useState<number>(() => computeLivePosition());

  useEffect(() => {
    if (!isSeekingRef.current) {
      backendPosRef.current = mediaInfo.position_ms ?? 0;
      backendTimeRef.current =
        mediaInfo.position_updated_at && mediaInfo.position_updated_at > 0
          ? mediaInfo.position_updated_at
          : Date.now();
      setPositionMs(computeLivePosition());
    }
  }, [mediaInfo.position_ms, mediaInfo.position_updated_at, mediaInfo.duration_ms, mediaInfo.title, computeLivePosition]);

  useEffect(() => {
    if (!active || !isPlaying || duration <= 0) return;
    const tick = () => {
      if (isSeekingRef.current) return;
      setPositionMs(computeLivePosition());
    };
    tick();
    const interval = setVisibleInterval(tick, 250);
    return () => clearInterval(interval);
  }, [active, isPlaying, duration, computeLivePosition]);

  const handleSeekStart = useCallback(() => {
    if (duration <= 0) return;
    isSeekingRef.current = true;
    pendingSeekRef.current = positionMs;
  }, [duration, positionMs]);

  const handleSeekChange = useCallback((val: number) => {
    if (duration <= 0) return;
    const clamped = Math.min(Math.max(0, val), duration);
    pendingSeekRef.current = clamped;
    setPositionMs(clamped);
  }, [duration]);

  const commitSeek = useCallback(() => {
    if (!isSeekingRef.current) return;
    const seekPos = Math.min(Math.max(0, pendingSeekRef.current), duration);
    isSeekingRef.current = false;
    backendPosRef.current = seekPos;
    backendTimeRef.current = Date.now();
    setPositionMs(seekPos);
    if (duration > 0) {
      invoke("media_seek", { positionMs: Math.round(seekPos) }).catch(() => {});
    }
  }, [duration]);

  const progressRatio = duration > 0 ? Math.min(Math.max(positionMs / duration, 0), 1) : 0;
  const volPercent = Math.round(Math.min(1, Math.max(0, volume)) * 100);

  return (
    <div className="notch-media-row">
      {/* Trái: Ảnh bìa vuông gọn */}
      <div
        className={`nm-cover ${isPlaying ? "is-playing" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          invoke("open_media_source_app").catch(() => {});
        }}
        title="Mở ứng dụng đang phát"
      >
        {albumArtUrl ? (
          <img src={albumArtUrl} alt="Album Art" draggable={false} />
        ) : (
          <div className="nm-cover-placeholder">
            <Music size={24} />
          </div>
        )}
      </div>

      {/* Giữa: Tên bài + thanh tua + nút điều khiển + thiết bị âm thanh */}
      <div className="nm-center">
        <div className="nm-meta">
          <div className="nm-title" title={mediaInfo.title || "Chưa có bài hát nào"}>
            {mediaInfo.title || "Chưa có bài hát nào"}
          </div>
          <div className="nm-artist" title={mediaInfo.artist || "Không rõ nghệ sĩ"}>
            {mediaInfo.artist || "Không rõ nghệ sĩ"}
          </div>
        </div>

        <div className="nm-progress-row">
          <span className="nm-time">
            {duration > 0 ? formatMediaTime(positionMs, duration) : "--:--"}
          </span>
          <div className="nm-track">
            <input
              type="range"
              min="0"
              max={duration > 0 ? duration : 1}
              step="250"
              disabled={duration <= 0}
              value={duration > 0 ? positionMs : 0}
              onPointerDown={handleSeekStart}
              onTouchStart={handleSeekStart}
              onPointerUp={commitSeek}
              onTouchEnd={commitSeek}
              onChange={(e) => handleSeekChange(parseFloat(e.target.value))}
              onClick={(e) => e.stopPropagation()}
              className="media-slider"
              style={{ cursor: duration > 0 ? "pointer" : "default" }}
            />
            <div className="media-progress-fill" style={{ width: `${progressRatio * 100}%` }} />
          </div>
          <span className="nm-time">{formatMediaDuration(duration)}</span>
        </div>

        <div className="nm-bottom-row">
          <div className="nm-controls">
            <button
              type="button"
              className="nm-ctrl-btn"
              onClick={(e) => { e.stopPropagation(); onSkipPrevious(); }}
              title="Bài trước"
              aria-label="Bài trước"
            >
              <SkipBack size={15} fill="currentColor" />
            </button>
            <button
              type="button"
              className="nm-ctrl-btn is-play"
              onClick={(e) => { e.stopPropagation(); onTogglePlayPause(); }}
              title={isPlaying ? "Tạm dừng" : "Phát"}
              aria-label="Phát / Tạm dừng"
            >
              {isPlaying ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
            </button>
            <button
              type="button"
              className="nm-ctrl-btn"
              onClick={(e) => { e.stopPropagation(); onSkipNext(); }}
              title="Bài tiếp"
              aria-label="Bài tiếp"
            >
              <SkipForward size={15} fill="currentColor" />
            </button>
          </div>

          <div className="nm-output-badge" title={audioOutput?.name || "Loa hệ thống"}>
            {audioOutput?.is_headphones ? <Headphones size={11} /> : <Volume2 size={11} />}
            <span>{audioOutput?.name || "Loa hệ thống"}</span>
          </div>
        </div>
      </div>

      {/* Phải: Thanh chỉnh âm lượng dọc gọn */}
      <div className="nm-volume-col" onClick={(e) => e.stopPropagation()}>
        <div className="nm-vol-track-wrap" title={`Âm lượng: ${volPercent}%`}>
          <div className="nm-vol-rail">
            <div className="nm-vol-fill" style={{ height: `${volPercent}%` }} />
          </div>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={volume}
            onChange={(e) => onVolumeChange?.(parseFloat(e.target.value))}
            className="nm-vol-input"
            aria-label="Âm lượng"
          />
        </div>
        <button
          type="button"
          className="nm-vol-mute-btn"
          onClick={() => onVolumeChange?.(volPercent === 0 ? 0.5 : 0)}
          title={volPercent === 0 ? "Bật âm thanh" : `Âm lượng ${volPercent}%`}
        >
          {volPercent === 0 ? <VolumeX size={12} /> : <Volume2 size={12} />}
        </button>
      </div>
    </div>
  );
}
