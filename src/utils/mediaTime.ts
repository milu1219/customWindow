/**
 * Format a playback timestamp in ms.
 * Uses `H:MM:SS` when total duration >= 1 hour (or position >= 1 hour),
 * otherwise `MM:SS` with 2-digit zero-padded minutes and seconds.
 */
export function formatMediaTime(ms: number, totalDurationMs?: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hasLongTotal = typeof totalDurationMs === "number" && Number.isFinite(totalDurationMs) && totalDurationMs >= 3_600_000;

  if (hasLongTotal || totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${hours}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * Format total media duration in ms, or `--:--` when unavailable / livestream (`<= 0`).
 */
export function formatMediaDuration(durationMs?: number): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "--:--";
  }
  return formatMediaTime(durationMs, durationMs);
}

/**
 * Format remaining media duration (`-MM:SS` or `-H:MM:SS`).
 */
export function formatMediaRemaining(elapsedMs: number, durationMs: number): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "--:--";
  }
  const remaining = Math.max(0, durationMs - Math.max(0, elapsedMs));
  return `-${formatMediaTime(remaining, durationMs)}`;
}
