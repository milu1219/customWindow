import type { ComponentType, ReactNode } from "react";
import type { LucideProps } from "lucide-react";
import { ArrowDownUp, Cpu, HardDrive, MemoryStick } from "lucide-react";

export interface MiniStatusWidgetData {
  temperature: number | null;
  weatherCondition: string;
  weatherIcon: ComponentType<LucideProps>;
  tempUnit: string;
  cpuUsage: number;
  ramUsage: number;
  diskSpace: number;
  netUpSpeed: number;
  netDownSpeed: number;
  batteryLevel: number;
  isCharging: boolean;
  hasBattery: boolean;
  lowBatteryThreshold: number;
}

function formatCompactNetSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0K";
  const kb = bytesPerSec / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(0)}K`;
  const mb = kb / 1024;
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)}M`;
}

function formatFullNetSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 KB/s";
  const kb = bytesPerSec / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB/s`;
  return `${(kb / 1024).toFixed(2)} MB/s`;
}

interface MiniStatusWidgetProps {
  id: string;
  data: MiniStatusWidgetData;
  variant?: "notch" | "bar";
  renderBatteryIcon?: () => ReactNode;
}

/**
 * Compact status chip for top-bar left/right widget slots in both Notch and StatusBar modes.
 */
export function MiniStatusWidget({
  id,
  data,
  variant = "notch",
  renderBatteryIcon,
}: MiniStatusWidgetProps) {
  if (id === "battery") {
    if (!data.hasBattery) return null;
    if (renderBatteryIcon) {
      return (
        <span
          className={`mini-status-widget mini-status-widget--${variant} is-battery`}
          title={`Pin: ${data.batteryLevel}%${data.isCharging ? " (Đang sạc)" : ""}`}
        >
          {renderBatteryIcon()}
        </span>
      );
    }
    return (
      <span
        className={`mini-status-widget mini-status-widget--${variant}`}
        title={`Pin: ${data.batteryLevel}%${data.isCharging ? " (Đang sạc)" : ""}`}
      >
        <span>{data.batteryLevel}%</span>
      </span>
    );
  }

  if (id === "weather") {
    const WIcon = data.weatherIcon;
    const unit = data.tempUnit === "fahrenheit" ? "F" : "C";
    const tempText = data.temperature !== null ? `${Math.round(data.temperature)}°` : "--°";
    return (
      <span
        className={`mini-status-widget mini-status-widget--${variant}`}
        title={`Thời tiết: ${tempText}${unit}${data.weatherCondition ? ` • ${data.weatherCondition}` : ""}`}
      >
        <WIcon size={11} strokeWidth={2.2} style={{ color: "#60a5fa", flexShrink: 0 }} />
        <span>{tempText}</span>
      </span>
    );
  }

  if (id === "cpu") {
    const pct = Math.round(data.cpuUsage);
    return (
      <span
        className={`mini-status-widget mini-status-widget--${variant}`}
        title={`CPU: ${pct}%`}
      >
        <Cpu size={11} strokeWidth={2.2} style={{ color: "#f97316", flexShrink: 0 }} />
        <span>{pct}%</span>
      </span>
    );
  }

  if (id === "ram") {
    const pct = Math.round(data.ramUsage);
    return (
      <span
        className={`mini-status-widget mini-status-widget--${variant}`}
        title={`RAM: ${pct}%`}
      >
        <MemoryStick size={11} strokeWidth={2.2} style={{ color: "#a78bfa", flexShrink: 0 }} />
        <span>{pct}%</span>
      </span>
    );
  }

  if (id === "disk") {
    const freeGb = Math.max(0, Math.round(data.diskSpace));
    return (
      <span
        className={`mini-status-widget mini-status-widget--${variant}`}
        title={`Ổ đĩa còn trống: ${freeGb} GB`}
      >
        <HardDrive size={11} strokeWidth={2.2} style={{ color: "#38bdf8", flexShrink: 0 }} />
        <span>{freeGb}G</span>
      </span>
    );
  }

  if (id === "net") {
    const dominant = Math.max(data.netDownSpeed, data.netUpSpeed);
    const arrow = data.netUpSpeed > data.netDownSpeed * 1.5 ? "↑" : "↓";
    return (
      <span
        className={`mini-status-widget mini-status-widget--${variant}`}
        title={`Tốc độ mạng: ↓ ${formatFullNetSpeed(data.netDownSpeed)} • ↑ ${formatFullNetSpeed(data.netUpSpeed)}`}
      >
        <ArrowDownUp size={11} strokeWidth={2.2} style={{ color: "#2dd4bf", flexShrink: 0 }} />
        <span>{arrow}{formatCompactNetSpeed(dominant)}</span>
      </span>
    );
  }

  return null;
}
