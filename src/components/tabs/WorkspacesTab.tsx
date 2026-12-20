import { useState } from "react";
import type { Stopwatch } from "../../hooks/useStopwatch";
import { StopwatchReadout } from "../NotchClock";
import { useT } from "../../i18n";

interface WorkspacesTabProps {
  timerEnabled: boolean;
  stopwatchEnabled: boolean;
  timerSeconds: number;
  isTimerRunning: boolean;
  formatTimerTime: (seconds: number) => string;
  onStartTimer: (seconds: number) => void;
  onToggleTimer: () => void;
  onResetTimer: () => void;
  stopwatch: Stopwatch;
}

const PRESETS = [5, 15, 25, 50];
const TAB_KEY = "nectar-clock-tab";

export function WorkspacesTab({
  timerEnabled,
  stopwatchEnabled,
  timerSeconds,
  isTimerRunning,
  formatTimerTime,
  onStartTimer,
  onToggleTimer,
  onResetTimer,
  stopwatch,
}: WorkspacesTabProps) {
  const t = useT();
  const [savedTab, setSavedTab] = useState<"timer" | "stopwatch">(() => {
    try {
      return localStorage.getItem(TAB_KEY) === "stopwatch" ? "stopwatch" : "timer";
    } catch {
      return "timer";
    }
  });

  const mode: "timer" | "stopwatch" =
    savedTab === "stopwatch" && stopwatchEnabled ? "stopwatch" : timerEnabled ? "timer" : "stopwatch";

  const pickMode = (next: "timer" | "stopwatch") => {
    setSavedTab(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {}
  };

  return (
    <div className="notch-timer-row">
      {/* Trái: Đồng hồ đếm lớn + nút Bắt đầu / Đặt lại */}
      <div className="nt-left">
        <div className="nt-readout">
          {mode === "timer" ? (
            formatTimerTime(timerSeconds)
          ) : (
            <StopwatchReadout base={stopwatch.base} startedAt={stopwatch.startedAt} precise={false} />
          )}
        </div>
        <div className="nt-actions">
          {mode === "timer" ? (
            <>
              <button type="button" className="nt-btn is-primary" onClick={onToggleTimer}>
                {isTimerRunning ? t("clock.pause") : t("clock.start")}
              </button>
              <button type="button" className="nt-btn" onClick={onResetTimer}>
                {t("clock.reset")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="nt-btn is-primary" onClick={stopwatch.toggle}>
                {stopwatch.running ? t("clock.pause") : t("clock.start")}
              </button>
              <button type="button" className="nt-btn" onClick={stopwatch.reset}>
                {t("clock.reset")}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Phải: Chuyển chế độ Hẹn giờ / Bấm giờ + nút chọn nhanh */}
      <div className="nt-right">
        <div className="nt-mode-switch" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "timer"}
            className={`nt-mode-btn ${mode === "timer" ? "active" : ""}`}
            onClick={() => pickMode("timer")}
          >
            {t("clock.timer")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "stopwatch"}
            className={`nt-mode-btn ${mode === "stopwatch" ? "active" : ""}`}
            onClick={() => pickMode("stopwatch")}
          >
            {t("clock.stopwatch")}
          </button>
        </div>

        {mode === "timer" ? (
          <div className="nt-presets">
            {PRESETS.map((mins) => (
              <button
                key={mins}
                type="button"
                className="nt-preset-btn"
                onClick={() => onStartTimer(mins * 60)}
              >
                {mins}m
              </button>
            ))}
          </div>
        ) : (
          <div className="nt-presets">
            <button
              type="button"
              className="nt-preset-btn nt-lap-btn"
              onClick={stopwatch.lap}
              disabled={!stopwatch.running && stopwatch.base === 0}
            >
              {t("clock.lap")} ({stopwatch.laps.length})
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
