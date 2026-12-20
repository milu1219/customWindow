import { useState, type ComponentType } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  BatteryCharging,
  Bluetooth,
  CalendarDays,
  Clock,
  CloudSun,
  Laptop,
  Music,
  RotateCcw,
  SlidersVertical,
  Wifi,
  X,
} from "lucide-react";
import {
  CC_WIDGET_META,
  isCcLayoutCustomized,
  resolveCcLayout,
  sizeToSpan,
  syncCcLayoutFromItems,
  tryAddGridItem,
  tryMoveGridItem,
  tryResizeGridItem,
  type CcGridItem,
  type CcLayout,
  type CcWidgetSize,
} from "../panelOrder";
import { useT } from "../i18n";

type Icon = ComponentType<{ size?: number; strokeWidth?: number }>;

const ICONS: Record<string, Icon> = {
  network: Wifi,
  "battery-saver": BatteryCharging,
  weather: CloudSun,
  sysinfo: Laptop,
  clock: Clock,
  calendar: CalendarDays,
  sliders: SlidersVertical,
  bluetooth: Bluetooth,
  media: Music,
};

function PoolChip({ id, onAdd }: { id: string; onAdd: (id: string) => void }) {
  const t = useT();
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id });
  const Icon = ICONS[id] ?? Wifi;
  return (
    <div
      ref={setNodeRef}
      className={`widget-pill widget-pill--available ${isDragging ? "dragging" : ""}`}
      onClick={() => onAdd(id)}
      {...listeners}
      {...attributes}
    >
      <Icon size={12} strokeWidth={2} />
      <span>{t(`cc.layout.${id}`)}</span>
    </div>
  );
}

function PlacedChip({
  item,
  onRemove,
  onCycleSize,
}: {
  item: CcGridItem;
  onRemove: (id: string) => void;
  onCycleSize: (id: string) => void;
}) {
  const t = useT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.id });
  const Icon = ICONS[item.id] ?? Wifi;
  const meta = CC_WIDGET_META[item.id];
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 50 : ("auto" as const),
  };
  return (
    <div ref={setNodeRef} style={style} className={`widget-pill widget-pill--placed ${isDragging ? "dragging" : ""}`}>
      <div {...attributes} {...listeners} className="widget-pill-drag-handle">
        <Icon size={12} strokeWidth={2} />
        <span>{t(`cc.layout.${item.id}`)}</span>
      </div>
      <div className="widget-pill-btns">
        {meta?.resizable && (
          <button
            type="button"
            className="widget-pill-btn widget-pill-btn--size"
            title={t("cc.resizeHint")}
            onClick={(e) => {
              e.stopPropagation();
              onCycleSize(item.id);
            }}
          >
            {item.size.replace("x", "×")}
          </button>
        )}
        <button
          type="button"
          className="widget-pill-btn widget-pill-btn--x"
          title={t("widgets.remove")}
          onClick={() => onRemove(item.id)}
        >
          <X size={10} />
        </button>
      </div>
    </div>
  );
}

function TilesZone({
  items,
  onRemove,
  onCycleSize,
}: {
  items: CcGridItem[];
  onRemove: (id: string) => void;
  onCycleSize: (id: string) => void;
}) {
  const t = useT();
  const { setNodeRef, isOver } = useDroppable({ id: "zone-tiles" });
  return (
    <div ref={setNodeRef} id="zone-tiles" className={`widget-config-zone ${isOver ? "widget-config-zone--over" : ""}`}>
      <span className="widget-config-side">{t("notch.ccTiles")}</span>
      <div className="widget-config-chips">
        <SortableContext items={items.map((i) => i.id)} strategy={horizontalListSortingStrategy}>
          {items.length > 0 ? (
            items.map((it) => (
              <PlacedChip key={it.id} item={it} onRemove={onRemove} onCycleSize={onCycleSize} />
            ))
          ) : (
            <span className="widget-config-empty">{t("widgets.drop")}</span>
          )}
        </SortableContext>
      </div>
    </div>
  );
}

type Props = {
  value: CcLayout;
  onChange: (layout: CcLayout) => void;
  onReset: () => void;
  customized?: boolean;
};

export function ControlCenterConfig({ value, onChange, onReset }: Props) {
  const t = useT();
  const resolved = resolveCcLayout(value);
  const [activeId, setActiveId] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const placedIds = new Set(resolved.items.map((i) => i.id));
  const pool = Object.keys(CC_WIDGET_META).filter((id) => !placedIds.has(id));
  const customized = isCcLayoutCustomized(value);

  const commit = (nextItems: CcGridItem[]) => {
    onChange(syncCcLayoutFromItems(nextItems));
  };

  const add = (id: string) => {
    const res = tryAddGridItem(resolved.items, id);
    if (res.ok) commit(res.items);
  };

  const remove = (id: string) => {
    commit(resolved.items.filter((x) => x.id !== id));
  };

  const cycleSize = (id: string) => {
    const meta = CC_WIDGET_META[id];
    const cur = resolved.items.find((x) => x.id === id);
    if (!meta || !meta.resizable || !cur) return;
    const idx = meta.sizes.indexOf(cur.size);
    for (let step = 1; step < meta.sizes.length; step++) {
      const nextSize: CcWidgetSize = meta.sizes[(idx + step) % meta.sizes.length];
      const [w, h] = sizeToSpan(nextSize);
      const res = tryResizeGridItem(resolved.items, id, w, h);
      if (res.ok) {
        commit(res.items);
        return;
      }
    }
  };

  const onDragStart = (event: DragStartEvent) => setActiveId(String(event.active.id));

  const onDragEnd = (event: DragEndEvent) => {
    setActiveId(null);
    const { active, over } = event;
    if (!over) return;
    const id = String(active.id);
    const overId = String(over.id);

    if (pool.includes(id)) {
      const res = tryAddGridItem(resolved.items, id);
      if (res.ok) commit(res.items);
      return;
    }

    const target = resolved.items.find((x) => x.id === overId);
    if (!target || target.id === id) return;
    const res = tryMoveGridItem(resolved.items, id, target.col, target.row, target.id);
    if (res.ok) commit(res.items);
  };

  const ActiveIcon = activeId ? ICONS[activeId] : null;

  return (
    <DndContext sensors={sensors} collisionDetection={rectIntersection} onDragStart={onDragStart} onDragEnd={onDragEnd}>
      <div className="widget-config widget-config--control-center">
        <TilesZone
          items={resolved.items}
          onRemove={remove}
          onCycleSize={cycleSize}
        />
        {pool.length > 0 && (
          <div className="widget-config-pool">
            <span className="widget-config-side">{t("cc.layout.available")}</span>
            <div className="widget-config-pool-chips">
              {pool.map((id) => (
                <PoolChip key={id} id={id} onAdd={add} />
              ))}
            </div>
          </div>
        )}
        {customized && (
          <div className="cc-config-footer">
            <button type="button" className="panel-order-reset" onClick={onReset}>
              <RotateCcw size={12} />
              {t("notch.panelOrder.reset")}
            </button>
          </div>
        )}
      </div>
      <DragOverlay>
        {ActiveIcon && activeId ? (
          <div className="widget-pill widget-pill--dragging">
            <ActiveIcon size={12} strokeWidth={2} />
            <span>{t(`cc.layout.${activeId}`)}</span>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
