import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Cpu, MemoryStick, Activity, Battery, BatteryCharging, ArrowDown } from "lucide-react";

interface PerformanceStats {
  cpu: number;
  ram_percent: number;
  ram_used_gb: number;
  ram_total_gb: number;
  gpu: number;
  net_up: number;
  net_down: number;
}

interface PerformanceTabProps {
  active?: boolean;
  batteryLevel?: number;
  isCharging?: boolean;
  hasBattery?: boolean;
}

function formatSpeedShort(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function PerformanceTab({
  active = true,
  batteryLevel = 100,
  isCharging = false,
  hasBattery = true,
}: PerformanceTabProps) {
  const [stats, setStats] = useState<PerformanceStats>({
    cpu: 0,
    ram_percent: 0,
    ram_used_gb: 0,
    ram_total_gb: 16,
    gpu: 0,
    net_up: 0,
    net_down: 0,
  });

  useEffect(() => {
    if (!active) return;

    invoke<PerformanceStats>("get_performance_stats")
      .then(setStats)
      .catch(() => {});

    const interval = setInterval(() => {
      invoke<PerformanceStats>("get_performance_stats")
        .then(setStats)
        .catch(() => {});
    }, 2000);

    return () => clearInterval(interval);
  }, [active]);

  const cpuVal = Math.round(stats.cpu);
  const ramVal = Math.round(stats.ram_percent);
  const gpuVal = Math.round(stats.gpu);

  return (
    <div className="notch-perf-row">
      <div className="np-card">
        <div className="np-head">
          <Cpu size={13} className="perf-icon cpu" />
          <span>CPU</span>
        </div>
        <div className="np-value">{cpuVal}%</div>
        <div className="np-bar">
          <div className="np-bar-fill cpu" style={{ width: `${Math.min(100, cpuVal)}%` }} />
        </div>
        <div className="np-sub">Vi xử lý</div>
      </div>

      <div className="np-card">
        <div className="np-head">
          <MemoryStick size={13} className="perf-icon ram" />
          <span>RAM</span>
        </div>
        <div className="np-value">{ramVal}%</div>
        <div className="np-bar">
          <div className="np-bar-fill ram" style={{ width: `${Math.min(100, ramVal)}%` }} />
        </div>
        <div className="np-sub">
          {stats.ram_used_gb.toFixed(1)}/{stats.ram_total_gb.toFixed(0)} GB
        </div>
      </div>

      <div className="np-card">
        <div className="np-head">
          <Activity size={13} className="perf-icon gpu" />
          <span>GPU</span>
        </div>
        <div className="np-value">{gpuVal}%</div>
        <div className="np-bar">
          <div className="np-bar-fill gpu" style={{ width: `${Math.min(100, gpuVal)}%` }} />
        </div>
        <div className="np-sub">Đồ họa 3D</div>
      </div>

      {hasBattery ? (
        <div className="np-card">
          <div className="np-head">
            {isCharging ? (
              <BatteryCharging size={13} className="perf-icon net" />
            ) : (
              <Battery size={13} className="perf-icon net" />
            )}
            <span>Pin</span>
          </div>
          <div className="np-value">{batteryLevel}%</div>
          <div className="np-bar">
            <div className="np-bar-fill net" style={{ width: `${Math.min(100, Math.max(0, batteryLevel))}%` }} />
          </div>
          <div className="np-sub">{isCharging ? "Đang sạc" : "Đang dùng pin"}</div>
        </div>
      ) : (
        <div className="np-card">
          <div className="np-head">
            <ArrowDown size={13} className="perf-icon net" />
            <span>Mạng</span>
          </div>
          <div className="np-value np-value-sm">{formatSpeedShort(stats.net_down)}</div>
          <div className="np-sub">Lên: {formatSpeedShort(stats.net_up)}</div>
        </div>
      )}
    </div>
  );
}
