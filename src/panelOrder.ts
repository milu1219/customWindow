export const DEFAULT_PANEL_ORDER = ["command-center", "status", "music", "calendar", "shelf"] as const;

export type PanelId = (typeof DEFAULT_PANEL_ORDER)[number];

export type TopTabId = "Dashboard" | "Media" | "Performance" | "Workspaces";

export const DEFAULT_TAB_ORDER: readonly TopTabId[] = ["Dashboard", "Media", "Performance", "Workspaces"];

export const BENTO_COLS = 8;
export const BENTO_ROWS = 4;

export function parseTopTabOrder(raw: string | null | undefined): TopTabId[] {
  if (!raw) return [...DEFAULT_TAB_ORDER];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_TAB_ORDER];
    const known = parsed.filter((id): id is TopTabId => (DEFAULT_TAB_ORDER as readonly string[]).includes(id));
    const unique = Array.from(new Set(known));
    return [...unique, ...DEFAULT_TAB_ORDER.filter((id) => !unique.includes(id))];
  } catch {
    return [...DEFAULT_TAB_ORDER];
  }
}

export function parsePanelOrder(raw: string | null | undefined): PanelId[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const known = parsed.filter((id): id is PanelId => (DEFAULT_PANEL_ORDER as readonly string[]).includes(id));
    const unique = Array.from(new Set(known));
    return [...unique, ...DEFAULT_PANEL_ORDER.filter((id) => !unique.includes(id))];
  } catch {
    return null;
  }
}

export const CC_TILES = [
  "battery-saver",
  "weather",
  "sysinfo",
  "clock",
  "calendar",
  "sliders",
  "media",
] as const;

export const CC_BUTTONS: readonly string[] = [];
export const CC_SLIDERS: readonly string[] = [];
export const CC_ALL_ITEMS = [...CC_TILES] as const;

export type CcKind = "tiles" | "buttons" | "sliders";
export type CcWidgetSize =
  | "1x1"
  | "2x1"
  | "1x2"
  | "2x2"
  | "3x2"
  | "4x2"
  | "2x3"
  | "3x3"
  | "2x4"
  | "3x4";

export interface CcGridItem {
  id: string;
  col: number; // 0-indexed column within 0..7 (col + w <= 8)
  row: number; // 0-indexed row within 0..3 (row + h <= 4)
  w: number;
  h: number;
  size: CcWidgetSize;
}

export interface CcWidgetMeta {
  kind: CcKind;
  defaultSize: CcWidgetSize;
  minSpan: readonly [number, number];
  maxSpan: readonly [number, number];
  sizes: readonly CcWidgetSize[];
  resizable: boolean;
}

const WIDE_QUICK_TILE_META: CcWidgetMeta = {
  kind: "tiles",
  defaultSize: "2x1",
  minSpan: [1, 1],
  maxSpan: [2, 2],
  sizes: ["1x1", "2x1", "1x2", "2x2"],
  resizable: true,
};

export const CC_WIDGET_META: Record<string, CcWidgetMeta> = {
  "battery-saver": { ...WIDE_QUICK_TILE_META },
  weather: { ...WIDE_QUICK_TILE_META },
  sysinfo: {
    kind: "tiles",
    defaultSize: "3x2",
    minSpan: [3, 2],
    maxSpan: [4, 2],
    sizes: ["3x2", "4x2"],
    resizable: true,
  },
  clock: {
    kind: "tiles",
    defaultSize: "1x2",
    minSpan: [1, 1],
    maxSpan: [2, 2],
    sizes: ["1x2", "2x1", "2x2"],
    resizable: true,
  },
  calendar: {
    kind: "tiles",
    defaultSize: "3x2",
    minSpan: [3, 2],
    maxSpan: [4, 2],
    sizes: ["3x2", "4x2"],
    resizable: true,
  },
  sliders: {
    kind: "tiles",
    defaultSize: "1x2",
    minSpan: [1, 2],
    maxSpan: [1, 2],
    sizes: ["1x2"],
    resizable: false,
  },
  media: {
    kind: "tiles",
    defaultSize: "3x4",
    minSpan: [2, 3],
    maxSpan: [3, 4],
    sizes: ["2x3", "3x3", "2x4", "3x4"],
    resizable: true,
  },
};

// Fixed 8-column x 4-row default Dashboard Bento layout (32/32 cells filled).
export const CC_DEFAULT_ITEMS: readonly CcGridItem[] = [
  { id: "weather", col: 0, row: 0, w: 2, h: 1, size: "2x1" },
  { id: "battery-saver", col: 0, row: 1, w: 2, h: 1, size: "2x1" },
  { id: "sysinfo", col: 2, row: 0, w: 3, h: 2, size: "3x2" },
  { id: "clock", col: 0, row: 2, w: 1, h: 2, size: "1x2" },
  { id: "calendar", col: 1, row: 2, w: 3, h: 2, size: "3x2" },
  { id: "sliders", col: 4, row: 2, w: 1, h: 2, size: "1x2" },
  { id: "media", col: 5, row: 0, w: 3, h: 4, size: "3x4" },
];

export const CC_DEFAULTS: Record<CcKind, readonly string[]> = {
  tiles: CC_DEFAULT_ITEMS.map((i) => i.id),
  buttons: [],
  sliders: [],
};

export interface CcLayout {
  version?: 5 | 6;
  items?: CcGridItem[];
  tiles?: string[];
  buttons?: string[];
  sliders?: string[];
}

export interface CcPlacement {
  item: CcGridItem;
  col: number;
  row: number;
  w: number;
  h: number;
}

export function sizeToSpan(size: CcWidgetSize): [number, number] {
  const parts = size.split("x");
  const w = Number.parseInt(parts[0] || "1", 10);
  const h = Number.parseInt(parts[1] || "1", 10);
  return [Number.isFinite(w) && w > 0 ? w : 1, Number.isFinite(h) && h > 0 ? h : 1];
}

export function spanToSize(w: number, h: number): CcWidgetSize {
  return `${w}x${h}` as CcWidgetSize;
}

function clampWidgetSpan(id: string, rawW: number, rawH: number): [number, number] {
  const meta = CC_WIDGET_META[id];
  if (!meta) return [1, 1];
  const [minW, minH] = meta.minSpan;
  const [maxW, maxH] = meta.maxSpan;
  const w = Math.max(minW, Math.min(maxW, Math.round(rawW)));
  const h = Math.max(minH, Math.min(maxH, Math.round(rawH)));
  const candidate = spanToSize(w, h);
  if ((meta.sizes as readonly string[]).includes(candidate)) {
    return [w, h];
  }
  return sizeToSpan(meta.defaultSize);
}

function makeEmptyMatrix(): boolean[][] {
  return Array.from({ length: BENTO_ROWS }, () => new Array<boolean>(BENTO_COLS).fill(false));
}

function canPlaceOnMatrix(
  occupied: boolean[][],
  col: number,
  row: number,
  w: number,
  h: number
): boolean {
  if (col < 0 || row < 0 || col + w > BENTO_COLS || row + h > BENTO_ROWS) return false;
  for (let rr = row; rr < row + h; rr++) {
    for (let cc = col; cc < col + w; cc++) {
      if (occupied[rr][cc]) return false;
    }
  }
  return true;
}

function markOnMatrix(
  occupied: boolean[][],
  col: number,
  row: number,
  w: number,
  h: number
): void {
  for (let rr = row; rr < row + h; rr++) {
    for (let cc = col; cc < col + w; cc++) {
      occupied[rr][cc] = true;
    }
  }
}

function buildMatrix(items: readonly CcGridItem[], excludeIds?: Set<string>): boolean[][] {
  const occupied = makeEmptyMatrix();
  for (const it of items) {
    if (excludeIds?.has(it.id)) continue;
    if (canPlaceOnMatrix(occupied, it.col, it.row, it.w, it.h)) {
      markOnMatrix(occupied, it.col, it.row, it.w, it.h);
    }
  }
  return occupied;
}

function rectsOverlap(
  a: { col: number; row: number; w: number; h: number },
  b: { col: number; row: number; w: number; h: number }
): boolean {
  return (
    a.col < b.col + b.w &&
    a.col + a.w > b.col &&
    a.row < b.row + b.h &&
    a.row + a.h > b.row
  );
}

export function findNearestFreeSlot(
  occupied: boolean[][],
  w: number,
  h: number,
  preferCol = 0,
  preferRow = 0
): { col: number; row: number } | null {
  let best: { col: number; row: number } | null = null;
  let bestScore = Infinity;

  for (let r = 0; r <= BENTO_ROWS - h; r++) {
    for (let c = 0; c <= BENTO_COLS - w; c++) {
      if (!canPlaceOnMatrix(occupied, c, r, w, h)) continue;
      const dist = Math.abs(c - preferCol) + Math.abs(r - preferRow) * 1.15;
      if (dist < bestScore) {
        bestScore = dist;
        best = { col: c, row: r };
      }
    }
  }
  return best;
}

function normalizeGridItems(rawItems: readonly CcGridItem[]): CcGridItem[] {
  const seen = new Set<string>();
  const occupied = makeEmptyMatrix();
  const placed: CcGridItem[] = [];
  const deferred: CcGridItem[] = [];

  for (const raw of rawItems) {
    if (!(raw.id in CC_WIDGET_META) || seen.has(raw.id)) continue;
    seen.add(raw.id);
    const [w, h] = clampWidgetSpan(raw.id, raw.w, raw.h);
    const col = Math.max(0, Math.min(BENTO_COLS - w, Math.round(raw.col)));
    const row = Math.max(0, Math.min(BENTO_ROWS - h, Math.round(raw.row)));
    const normalized: CcGridItem = { id: raw.id, col, row, w, h, size: spanToSize(w, h) };
    if (canPlaceOnMatrix(occupied, col, row, w, h)) {
      markOnMatrix(occupied, col, row, w, h);
      placed.push(normalized);
    } else {
      deferred.push(normalized);
    }
  }

  for (const item of deferred) {
    const slot = findNearestFreeSlot(occupied, item.w, item.h, item.col, item.row);
    if (slot) {
      markOnMatrix(occupied, slot.col, slot.row, item.w, item.h);
      placed.push({ ...item, col: slot.col, row: slot.row });
    }
  }

  return placed;
}

function parseGridItems(saved: unknown): CcGridItem[] | undefined {
  if (!Array.isArray(saved)) return undefined;
  const parsed: CcGridItem[] = [];
  for (const entry of saved) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as {
      id?: unknown;
      col?: unknown;
      row?: unknown;
      w?: unknown;
      h?: unknown;
      size?: unknown;
    };
    if (typeof rec.id !== "string" || !(rec.id in CC_WIDGET_META)) continue;
    const meta = CC_WIDGET_META[rec.id];
    const [defW, defH] = sizeToSpan(meta.defaultSize);
    const rawW =
      typeof rec.w === "number"
        ? rec.w
        : typeof rec.size === "string"
        ? sizeToSpan(rec.size as CcWidgetSize)[0]
        : defW;
    const rawH =
      typeof rec.h === "number"
        ? rec.h
        : typeof rec.size === "string"
        ? sizeToSpan(rec.size as CcWidgetSize)[1]
        : defH;
    const [w, h] = clampWidgetSpan(rec.id, rawW, rawH);
    const col = typeof rec.col === "number" && Number.isFinite(rec.col) ? rec.col : 0;
    const row = typeof rec.row === "number" && Number.isFinite(rec.row) ? rec.row : 0;
    parsed.push({ id: rec.id, col, row, w, h, size: spanToSize(w, h) });
  }
  return normalizeGridItems(parsed);
}

export function syncCcLayoutFromItems(items: CcGridItem[]): CcLayout {
  const clean = normalizeGridItems(items);
  return {
    version: 6,
    items: clean,
    tiles: clean.map((i) => i.id),
  };
}

export function createDefaultCcLayout(): CcLayout {
  return syncCcLayoutFromItems(CC_DEFAULT_ITEMS.map((i) => ({ ...i })));
}

export function parseCcLayout(raw: string | null | undefined): CcLayout {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 6) {
      return {};
    }
    const items = parseGridItems(parsed?.items);
    if (items) {
      return {
        version: 6,
        items,
        tiles: items.map((i) => i.id),
      };
    }
    return {};
  } catch {
    return {};
  }
}

export function resolveCcLayout(layout: CcLayout): {
  items: CcGridItem[];
  tiles: string[];
  buttons: string[];
  sliders: string[];
} {
  if (layout.version === 6 && layout.items) {
    const clean = parseGridItems(layout.items) ?? CC_DEFAULT_ITEMS.map((i) => ({ ...i }));
    return {
      items: clean,
      tiles: clean.map((i) => i.id),
      buttons: [],
      sliders: [],
    };
  }
  const items = CC_DEFAULT_ITEMS.map((i) => ({ ...i }));
  return {
    items,
    tiles: items.map((i) => i.id),
    buttons: [],
    sliders: [],
  };
}

export function isCcLayoutCustomized(layout: CcLayout): boolean {
  if (layout.version !== 6 || !layout.items) return false;
  if (layout.items.length !== CC_DEFAULT_ITEMS.length) return true;
  const byId = new Map(layout.items.map((it) => [it.id, it]));
  return CC_DEFAULT_ITEMS.some((def) => {
    const cur = byId.get(def.id);
    return (
      !cur ||
      cur.col !== def.col ||
      cur.row !== def.row ||
      cur.w !== def.w ||
      cur.h !== def.h
    );
  });
}

export function packCcGrid(
  items: CcGridItem[],
  _cols = BENTO_COLS
): { placements: CcPlacement[]; rowCount: number; occupied: boolean[][] } {
  const occupied = makeEmptyMatrix();
  const placements: CcPlacement[] = [];

  for (const item of items) {
    const [w, h] = clampWidgetSpan(item.id, item.w, item.h);
    const col = Math.max(0, Math.min(BENTO_COLS - w, item.col));
    const row = Math.max(0, Math.min(BENTO_ROWS - h, item.row));
    if (canPlaceOnMatrix(occupied, col, row, w, h)) {
      markOnMatrix(occupied, col, row, w, h);
      placements.push({
        item: { ...item, col, row, w, h, size: spanToSize(w, h) },
        col,
        row,
        w,
        h,
      });
    }
  }

  return { placements, rowCount: BENTO_ROWS, occupied };
}

function relocateColliders(
  baseItems: CcGridItem[],
  fixedItem: CcGridItem,
  colliders: CcGridItem[],
  vacatedCol: number,
  vacatedRow: number
): CcGridItem[] | null {
  // Try natural order first, then largest-first for tight 8x4 packs.
  const orderings: CcGridItem[][] = [
    colliders,
    [...colliders].sort((a, b) => b.w * b.h - a.w * a.h),
  ];

  for (const order of orderings) {
    const excludeIds = new Set([fixedItem.id, ...colliders.map((c) => c.id)]);
    const occupied = buildMatrix(baseItems, excludeIds);
    markOnMatrix(occupied, fixedItem.col, fixedItem.row, fixedItem.w, fixedItem.h);

    const relocated = new Map<string, CcGridItem>();
    let allFit = true;

    for (const c of order) {
      const preferCol = colliders.length === 1 ? vacatedCol : c.col;
      const preferRow = colliders.length === 1 ? vacatedRow : c.row;
      let slot: { col: number; row: number } | null = null;
      if (canPlaceOnMatrix(occupied, preferCol, preferRow, c.w, c.h)) {
        slot = { col: preferCol, row: preferRow };
      } else {
        slot = findNearestFreeSlot(occupied, c.w, c.h, preferCol, preferRow);
      }
      if (!slot) {
        allFit = false;
        break;
      }
      markOnMatrix(occupied, slot.col, slot.row, c.w, c.h);
      relocated.set(c.id, { ...c, col: slot.col, row: slot.row });
    }

    if (allFit) {
      return baseItems.map((it) => {
        if (it.id === fixedItem.id) return fixedItem;
        return relocated.get(it.id) ?? it;
      });
    }
  }

  // Fallback smart reflow: pin fixedItem and pack other widgets near their current slots.
  const totalArea = baseItems.reduce(
    (sum, it) => sum + (it.id === fixedItem.id ? fixedItem.w * fixedItem.h : it.w * it.h),
    0
  );
  if (totalArea <= BENTO_COLS * BENTO_ROWS) {
    const others = baseItems.filter((it) => it.id !== fixedItem.id);
    const othersLargest = [...others].sort((a, b) => b.w * b.h - a.w * a.h);
    const occupied = makeEmptyMatrix();
    markOnMatrix(occupied, fixedItem.col, fixedItem.row, fixedItem.w, fixedItem.h);
    const repacked = new Map<string, CcGridItem>();
    let fitAll = true;
    for (const it of othersLargest) {
      const slot = findNearestFreeSlot(occupied, it.w, it.h, it.col, it.row);
      if (!slot) {
        fitAll = false;
        break;
      }
      markOnMatrix(occupied, slot.col, slot.row, it.w, it.h);
      repacked.set(it.id, { ...it, col: slot.col, row: slot.row });
    }
    if (fitAll) {
      return baseItems.map((it) => (it.id === fixedItem.id ? fixedItem : repacked.get(it.id) ?? it));
    }
  }

  return null;
}

/** Move a widget inside the fixed 8x4 grid, preserving sizes and swapping/pushing colliders. */
export function tryMoveGridItem(
  items: CcGridItem[],
  dragId: string,
  targetCol: number,
  targetRow: number,
  hoverItemId?: string | null
): { ok: boolean; items: CcGridItem[]; col: number; row: number; w: number; h: number } {
  const dragItem = items.find((it) => it.id === dragId);
  if (!dragItem) {
    return { ok: false, items, col: 0, row: 0, w: 1, h: 1 };
  }

  let col = Math.max(0, Math.min(BENTO_COLS - dragItem.w, Math.round(targetCol)));
  let row = Math.max(0, Math.min(BENTO_ROWS - dragItem.h, Math.round(targetRow)));

  if (hoverItemId && hoverItemId !== dragId) {
    const hoverItem = items.find((it) => it.id === hoverItemId);
    if (hoverItem && hoverItem.w === dragItem.w && hoverItem.h === dragItem.h) {
      col = hoverItem.col;
      row = hoverItem.row;
    }
  }

  if (col === dragItem.col && row === dragItem.row) {
    return { ok: true, items, col, row, w: dragItem.w, h: dragItem.h };
  }

  const movedBox = { ...dragItem, col, row };
  const colliders = items.filter((it) => it.id !== dragId && rectsOverlap(movedBox, it));

  if (colliders.length === 0) {
    return {
      ok: true,
      items: items.map((it) => (it.id === dragId ? movedBox : it)),
      col,
      row,
      w: dragItem.w,
      h: dragItem.h,
    };
  }

  const next = relocateColliders(items, movedBox, colliders, dragItem.col, dragItem.row);
  if (next) {
    return { ok: true, items: next, col, row, w: dragItem.w, h: dragItem.h };
  }

  return { ok: false, items, col, row, w: dragItem.w, h: dragItem.h };
}

/** Resize a widget within its allowed sizes inside the fixed 8x4 grid, reflowing neighbors if space allows. */
export function tryResizeGridItem(
  items: CcGridItem[],
  resizeId: string,
  targetW: number,
  targetH: number
): { ok: boolean; items: CcGridItem[]; col: number; row: number; w: number; h: number } {
  const item = items.find((it) => it.id === resizeId);
  const meta = CC_WIDGET_META[resizeId];
  if (!item || !meta || !meta.resizable) {
    return { ok: false, items, col: item?.col ?? 0, row: item?.row ?? 0, w: item?.w ?? 1, h: item?.h ?? 1 };
  }

  const [w, h] = clampWidgetSpan(resizeId, targetW, targetH);
  const maxCol = BENTO_COLS - w;
  const maxRow = BENTO_ROWS - h;
  const baseCol = Math.max(0, Math.min(maxCol, item.col));
  const baseRow = Math.max(0, Math.min(maxRow, item.row));

  if (w === item.w && h === item.h) {
    return { ok: true, items, col: baseCol, row: baseRow, w, h };
  }

  // Try exact anchored slot first, then adjacent overlap-preserving shifts (e.g. expanding left/up into free slots).
  const minCandCol = Math.max(0, item.col - Math.max(0, w - item.w));
  const minCandRow = Math.max(0, item.row - Math.max(0, h - item.h));
  const candidates: Array<{ col: number; row: number; dist: number }> = [];
  for (let r = minCandRow; r <= baseRow; r++) {
    for (let c = minCandCol; c <= baseCol; c++) {
      candidates.push({ col: c, row: r, dist: Math.abs(c - baseCol) + Math.abs(r - baseRow) * 1.1 });
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);

  // Pass 1: zero-collision candidate
  for (const cand of candidates) {
    const resizedBox: CcGridItem = { ...item, col: cand.col, row: cand.row, w, h, size: spanToSize(w, h) };
    const colliders = items.filter((it) => it.id !== resizeId && rectsOverlap(resizedBox, it));
    if (colliders.length === 0) {
      return {
        ok: true,
        items: items.map((it) => (it.id === resizeId ? resizedBox : it)),
        col: cand.col,
        row: cand.row,
        w,
        h,
      };
    }
  }

  // Pass 2: smart reflow of colliders into free slots anywhere in 8x4
  for (const cand of candidates) {
    const resizedBox: CcGridItem = { ...item, col: cand.col, row: cand.row, w, h, size: spanToSize(w, h) };
    const colliders = items.filter((it) => it.id !== resizeId && rectsOverlap(resizedBox, it));
    const next = relocateColliders(items, resizedBox, colliders, item.col, item.row);
    if (next) {
      return { ok: true, items: next, col: cand.col, row: cand.row, w, h };
    }
  }

  return { ok: false, items, col: baseCol, row: baseRow, w, h };
}

/** Add a widget to the nearest free slot inside the fixed 8x4 grid. */
export function tryAddGridItem(
  items: CcGridItem[],
  id: string
): { ok: boolean; items: CcGridItem[] } {
  if (items.some((it) => it.id === id)) return { ok: false, items };
  const meta = CC_WIDGET_META[id];
  if (!meta) return { ok: false, items };

  const [w, h] = sizeToSpan(meta.defaultSize);
  const occupied = buildMatrix(items);
  const slot = findNearestFreeSlot(occupied, w, h, 0, 0);
  if (!slot) {
    return { ok: false, items };
  }

  const newItem: CcGridItem = {
    id,
    col: slot.col,
    row: slot.row,
    w,
    h,
    size: meta.defaultSize,
  };
  return { ok: true, items: [...items, newItem] };
}
