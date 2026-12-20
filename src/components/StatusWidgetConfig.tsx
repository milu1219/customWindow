import { useState, useEffect, useRef } from "react";
import type { ComponentType, PointerEvent as ReactPointerEvent, SVGProps } from "react";
import {
  CloudSun,
  BatteryFull,
  Cpu,
  MemoryStick,
  HardDrive,
  ArrowUpDown,
  X,
  ArrowLeftRight,
  ChevronUp,
  ChevronDown,
} from "lucide-react";
import { useT } from "../i18n";

export interface WidgetConfig {
  left: string[];
  right: string[];
}

interface WidgetDef {
  id: string;
  icon: ComponentType<SVGProps<SVGSVGElement> & { size?: number; strokeWidth?: number }>;
  color: string;
}

const WIDGET_DEFS: WidgetDef[] = [
  { id: "weather", icon: CloudSun, color: "#60a5fa" },
  { id: "battery", icon: BatteryFull, color: "#4ade80" },
  { id: "cpu", icon: Cpu, color: "#f97316" },
  { id: "ram", icon: MemoryStick, color: "#a78bfa" },
  { id: "disk", icon: HardDrive, color: "#38bdf8" },
  { id: "net", icon: ArrowUpDown, color: "#2dd4bf" },
];

const ALLOWED_WIDGET_IDS = new Set(WIDGET_DEFS.map((w) => w.id));

const DEFAULT_CONFIG: WidgetConfig = {
  left: [],
  right: ["battery"],
};

const MAX_PER_ZONE = 2;

/** Strip deprecated IDs (such as duplicate `clock`) and unsupported items from persisted widget configs. */
export function sanitizeStatusWidgetConfig(
  cfg: WidgetConfig | null | undefined,
  hasBattery = true
): WidgetConfig {
  const base = cfg || DEFAULT_CONFIG;
  const seen = new Set<string>();
  const cleanList = (items: unknown): string[] => {
    if (!Array.isArray(items)) return [];
    const out: string[] = [];
    for (const raw of items) {
      if (typeof raw !== "string") continue;
      if (raw === "clock" || !ALLOWED_WIDGET_IDS.has(raw)) continue;
      if (!hasBattery && raw === "battery") continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      out.push(raw);
      if (out.length >= MAX_PER_ZONE) break;
    }
    return out;
  };
  return {
    left: cleanList(base.left),
    right: cleanList(base.right),
  };
}

type DropTarget = "left" | "right" | "pool" | null;

interface DragSession {
  id: string;
  source: "left" | "right" | "pool";
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  overZone: DropTarget;
  overItemId: string | null;
}

function reorderArray(arr: string[], from: number, to: number): string[] {
  const next = [...arr];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

interface StatusWidgetConfigProps {
  value: WidgetConfig;
  onChange: (config: WidgetConfig) => void;
  hasBattery?: boolean;
}

/**
 * Configure top-bar left/right status widgets with WebView2-safe Pointer Events drag-and-drop.
 */
export function StatusWidgetConfig({ value, onChange, hasBattery = true }: StatusWidgetConfigProps) {
  const t = useT();
  const availableDefs = hasBattery ? WIDGET_DEFS : WIDGET_DEFS.filter((w) => w.id !== "battery");

  const [config, setConfig] = useState<WidgetConfig>(() => sanitizeStatusWidgetConfig(value, hasBattery));
  const [drag, setDrag] = useState<DragSession | null>(null);

  const configRef = useRef(config);
  configRef.current = config;
  const dragRef = useRef<DragSession | null>(null);
  const leftZoneRef = useRef<HTMLDivElement>(null);
  const rightZoneRef = useRef<HTMLDivElement>(null);
  const poolZoneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const next = sanitizeStatusWidgetConfig(value, hasBattery);
    setConfig(next);
    const changed =
      !value ||
      next.left.length !== value.left.length ||
      next.right.length !== value.right.length ||
      next.left.some((id, idx) => value.left[idx] !== id) ||
      next.right.some((id, idx) => value.right[idx] !== id);
    if (changed) {
      onChange(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, hasBattery]);

  const allPlaced = new Set([...config.left, ...config.right]);
  const pool = availableDefs.filter((w) => !allPlaced.has(w.id)).map((w) => w.id);

  const emit = (next: WidgetConfig) => {
    setConfig(next);
    onChange(next);
  };

  const remove = (id: string) => {
    const cur = configRef.current;
    emit({
      left: cur.left.filter((x) => x !== id),
      right: cur.right.filter((x) => x !== id),
    });
  };

  const swapSide = (id: string) => {
    const cur = configRef.current;
    if (cur.left.includes(id)) {
      if (cur.right.length < MAX_PER_ZONE) {
        emit({ left: cur.left.filter((x) => x !== id), right: [...cur.right, id] });
      } else if (cur.right.length > 0) {
        const displaced = cur.right[cur.right.length - 1];
        emit({
          left: cur.left.map((x) => (x === id ? displaced : x)),
          right: [...cur.right.slice(0, -1), id],
        });
      }
    } else if (cur.right.includes(id)) {
      if (cur.left.length < MAX_PER_ZONE) {
        emit({ right: cur.right.filter((x) => x !== id), left: [...cur.left, id] });
      } else if (cur.left.length > 0) {
        const displaced = cur.left[cur.left.length - 1];
        emit({
          right: cur.right.map((x) => (x === id ? displaced : x)),
          left: [...cur.left.slice(0, -1), id],
        });
      }
    }
  };

  const moveInSide = (id: string, dir: -1 | 1) => {
    const cur = configRef.current;
    for (const side of ["left", "right"] as const) {
      const arr = cur[side];
      const idx = arr.indexOf(id);
      if (idx === -1) continue;
      const targetIdx = idx + dir;
      if (targetIdx < 0 || targetIdx >= arr.length) return;
      emit({ ...cur, [side]: reorderArray(arr, idx, targetIdx) });
      return;
    }
  };

  const hitTestDropTarget = (x: number, y: number): { overZone: DropTarget; overItemId: string | null } => {
    const zoneEntries: Array<{ zone: "left" | "right" | "pool"; el: HTMLDivElement | null }> = [
      { zone: "left", el: leftZoneRef.current },
      { zone: "right", el: rightZoneRef.current },
      { zone: "pool", el: poolZoneRef.current },
    ];

    let overZone: DropTarget = null;
    for (const entry of zoneEntries) {
      if (!entry.el) continue;
      const r = entry.el.getBoundingClientRect();
      if (x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 6 && y <= r.bottom + 6) {
        overZone = entry.zone;
        break;
      }
    }

    let overItemId: string | null = null;
    if (overZone === "left" || overZone === "right") {
      const container = overZone === "left" ? leftZoneRef.current : rightZoneRef.current;
      const chips = container?.querySelectorAll<HTMLElement>("[data-widget-chip-id]");
      if (chips) {
        chips.forEach((chip) => {
          const r = chip.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
            overItemId = chip.dataset.widgetChipId || null;
          }
        });
      }
    }

    return { overZone, overItemId };
  };

  const applyDrop = (session: DragSession) => {
    const { id, source, overZone, overItemId } = session;
    const cur = configRef.current;

    if (!overZone) return;

    if (overZone === "pool") {
      if (source !== "pool") {
        emit({
          left: cur.left.filter((x) => x !== id),
          right: cur.right.filter((x) => x !== id),
        });
      }
      return;
    }

    const targetSide = overZone;
    if (source === "pool") {
      if (cur[targetSide].includes(id)) return;
      if (cur[targetSide].length < MAX_PER_ZONE) {
        const nextTarget = [...cur[targetSide]];
        const insertIdx = overItemId ? nextTarget.indexOf(overItemId) : -1;
        if (insertIdx >= 0) nextTarget.splice(insertIdx, 0, id);
        else nextTarget.push(id);
        emit({ ...cur, [targetSide]: nextTarget });
      } else if (overItemId && cur[targetSide].includes(overItemId)) {
        emit({
          ...cur,
          [targetSide]: cur[targetSide].map((x) => (x === overItemId ? id : x)),
        });
      }
      return;
    }

    if (source === targetSide) {
      const arr = cur[source];
      const oldIdx = arr.indexOf(id);
      if (oldIdx === -1) return;
      let newIdx = overItemId ? arr.indexOf(overItemId) : -1;
      if (newIdx === -1 && arr.length > 1) {
        newIdx = oldIdx === 0 ? arr.length - 1 : 0;
      }
      if (newIdx !== -1 && newIdx !== oldIdx) {
        emit({ ...cur, [source]: reorderArray(arr, oldIdx, newIdx) });
      }
      return;
    }

    // Move across zones: left <-> right
    const newSource = cur[source].filter((x) => x !== id);
    const targetArr = [...cur[targetSide]];
    if (targetArr.length < MAX_PER_ZONE) {
      const insertIdx = overItemId ? targetArr.indexOf(overItemId) : -1;
      if (insertIdx >= 0) targetArr.splice(insertIdx, 0, id);
      else targetArr.push(id);
      emit({ ...cur, [source]: newSource, [targetSide]: targetArr });
    } else if (targetArr.length > 0) {
      const swapTargetId = overItemId && targetArr.includes(overItemId)
        ? overItemId
        : targetArr[targetArr.length - 1];
      emit({
        ...cur,
        [source]: [...newSource, swapTargetId],
        [targetSide]: targetArr.map((x) => (x === swapTargetId ? id : x)),
      });
    }
  };

  useEffect(() => {
    const onPointerMove = (e: globalThis.PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const dist = Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY);
      const active = cur.active || dist >= 4;
      const hit = active ? hitTestDropTarget(e.clientX, e.clientY) : { overZone: null as DropTarget, overItemId: null };
      const next: DragSession = {
        ...cur,
        x: e.clientX,
        y: e.clientY,
        active,
        overZone: hit.overZone,
        overItemId: hit.overItemId,
      };
      dragRef.current = next;
      setDrag(next);
    };

    const onPointerUp = (e: globalThis.PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      if (cur.active) {
        const hit = hitTestDropTarget(e.clientX, e.clientY);
        applyDrop({ ...cur, x: e.clientX, y: e.clientY, overZone: hit.overZone, overItemId: hit.overItemId });
      }
      dragRef.current = null;
      setDrag(null);
      document.body.style.userSelect = "";
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      document.body.style.userSelect = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const beginPointerDrag = (
    e: ReactPointerEvent<HTMLElement>,
    id: string,
    source: "left" | "right" | "pool"
  ) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    document.body.style.userSelect = "none";
    const session: DragSession = {
      id,
      source,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
      overZone: null,
      overItemId: null,
    };
    dragRef.current = session;
    setDrag(session);
  };

  const quickAddFromPool = (id: string) => {
    const cur = configRef.current;
    if (cur.left.length < MAX_PER_ZONE) {
      emit({ ...cur, left: [...cur.left, id] });
    } else if (cur.right.length < MAX_PER_ZONE) {
      emit({ ...cur, right: [...cur.right, id] });
    }
  };

  const draggingId = drag?.active ? drag.id : null;
  const draggingDef = draggingId ? WIDGET_DEFS.find((w) => w.id === draggingId) : null;

  const renderZone = (side: "left" | "right", items: string[], zoneRef: React.RefObject<HTMLDivElement | null>) => {
    const isOver = Boolean(drag?.active && drag.overZone === side);
    return (
      <div
        ref={zoneRef}
        id={`zone-${side}`}
        className={`widget-config-zone ${isOver ? "widget-config-zone--over" : ""}`}
      >
        <span className="widget-config-side">{side === "left" ? t("widgets.left") : t("widgets.right")}</span>
        <div className="widget-config-chips">
          {items.length > 0 ? (
            items.map((itemId, i) => {
              const def = WIDGET_DEFS.find((w) => w.id === itemId);
              if (!def) return null;
              const Icon = def.icon;
              const isDraggingThis = draggingId === itemId;
              return (
                <div
                  key={itemId}
                  data-widget-chip-id={itemId}
                  className={`widget-pill widget-pill--placed ${isDraggingThis ? "widget-pill--dragging" : ""}`}
                >
                  <div
                    className="widget-pill-drag-handle"
                    onPointerDown={(e) => beginPointerDrag(e, itemId, side)}
                    style={{ touchAction: "none" }}
                  >
                    <Icon size={12} strokeWidth={2} style={{ color: def.color }} />
                    <span>{t(`widgets.${def.id}`)}</span>
                  </div>
                  <div
                    className="widget-pill-btns"
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    {i > 0 && (
                      <button
                        type="button"
                        className="widget-pill-btn"
                        onClick={() => moveInSide(itemId, -1)}
                      >
                        <ChevronUp size={9} />
                      </button>
                    )}
                    {i < items.length - 1 && (
                      <button
                        type="button"
                        className="widget-pill-btn"
                        onClick={() => moveInSide(itemId, 1)}
                      >
                        <ChevronDown size={9} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="widget-pill-btn"
                      title={t("widgets.swap")}
                      onClick={() => swapSide(itemId)}
                    >
                      <ArrowLeftRight size={9} />
                    </button>
                    <button
                      type="button"
                      className="widget-pill-btn widget-pill-btn--x"
                      title={t("widgets.remove")}
                      onClick={() => remove(itemId)}
                    >
                      <X size={10} />
                    </button>
                  </div>
                </div>
              );
            })
          ) : (
            <span className="widget-config-empty">{t("widgets.drop")}</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="widget-config">
      {renderZone("left", config.left, leftZoneRef)}
      {renderZone("right", config.right, rightZoneRef)}

      <div
        ref={poolZoneRef}
        className={`widget-config-pool ${drag?.active && drag.overZone === "pool" && drag.source !== "pool" ? "widget-config-zone--over" : ""}`}
      >
        {pool.length > 0 ? (
          <div className="widget-config-pool-chips">
            {pool.map((id) => {
              const def = WIDGET_DEFS.find((w) => w.id === id);
              if (!def) return null;
              const Icon = def.icon;
              const isDraggingThis = draggingId === id;
              return (
                <div
                  key={id}
                  className={`widget-pill widget-pill--available ${isDraggingThis ? "widget-pill--dragging" : ""}`}
                  onPointerDown={(e) => beginPointerDrag(e, id, "pool")}
                  onDoubleClick={() => quickAddFromPool(id)}
                  style={{ touchAction: "none" }}
                >
                  <Icon size={12} strokeWidth={2} style={{ color: def.color }} />
                  <span>{t(`widgets.${def.id}`)}</span>
                </div>
              );
            })}
          </div>
        ) : (
          drag?.active && drag.source !== "pool" && (
            <span className="widget-config-empty">{t("widgets.remove")}</span>
          )
        )}
      </div>

      {drag?.active && draggingDef && (
        <div
          className="widget-pill widget-pill--dragging"
          style={{
            position: "fixed",
            left: drag.x,
            top: drag.y,
            transform: "translate(-50%, -50%) scale(1.04)",
            pointerEvents: "none",
            zIndex: 99999,
            opacity: 0.96,
            boxShadow: "0 8px 20px rgba(0, 0, 0, 0.45)",
          }}
        >
          <draggingDef.icon size={12} strokeWidth={2} style={{ color: draggingDef.color }} />
          <span>{t(`widgets.${draggingDef.id}`)}</span>
        </div>
      )}
    </div>
  );
}
