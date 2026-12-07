/** The Inspect lens, which reads every listed layer at the cursor without taking it. */
import type { Map as MapLibreMap } from "maplibre-gl";

import type { SceneTools } from "./scene-tools";
import type { LayerReading, LayerView, ReadoutOptions } from "./types";

/** A view that lists one reading per half, like the blend, instead of a single one. */
export interface LensRows {
  readouts(lng: number, lat: number, options?: ReadoutOptions): LayerReading[];
}

/** One copied row, since a view reuses its own reading on the next read. */
export interface CopiedReading {
  title: string;
  text: string;
  unit: string;
  sourceNote: string | null;
}

/**
 * Copy one row per view into records, growing them only until they fit the widest read.
 * Views reuse their readings on the next read, so callers must show these copies and never keep
 * the returned readings. Returns the row count, which the caller reads as records up to it.
 */
export function copyReadoutRows(
  views: readonly LayerView[],
  lng: number,
  lat: number,
  options: ReadoutOptions | undefined,
  records: CopiedReading[],
): number {
  let count = 0;

  for (const view of views as LensView[]) {
    if (typeof view.readouts === "function") {
      const halves = view.readouts(lng, lat, options);
      for (const half of halves) count = pushReading(records, count, half);
    } else if (typeof view.readout === "function") {
      const reading = view.readout(lng, lat, options);
      if (reading) count = pushReading(records, count, reading);
    }
  }

  return count;
}

function pushReading(records: CopiedReading[], count: number, reading: LayerReading): number {
  let record = records[count];
  if (record === undefined) {
    record = { title: "", text: "", unit: "", sourceNote: null };
    records.push(record);
  }
  record.title = reading.title;
  record.text = reading.text;
  record.unit = reading.unit;
  record.sourceNote = reading.sourceNote;

  return count + 1;
}

/** What the lens needs from the scene around it. */
export interface InspectLensOptions {
  map: MapLibreMap;
  tools: SceneTools;
  /** The views in card order; the lens asks each and skips the ones with nothing. */
  views: () => readonly LayerView[];
  /** The scrubber's step label beside the coordinates, or null for a static scene. */
  stepLabel: () => string | null;
}

/** A mounted lens; refreshing it re-reads the last pointer position for a new step. */
export interface InspectLens {
  readonly element: HTMLElement;
  refresh(): void;
  destroy(): void;
}

type LensView = LayerView & Partial<LensRows>;

// The card sits this far right and below the cursor, flipping at the map edges.
const LENS_OFFSET_PX = 16;
// Coordinates round as marker links do, about 11 m.
const COORDINATE_DECIMALS = 4;
// One delayed re-read covers a mask or paint that arrives just after the pointer stops.
const EMPTY_RECHECK_MS = 200;
const LOADING_TEXT = "Loading";

const OUTSIDE_TEXT = "Outside the area";

/**
 * Mount the Inspect lens, which merges mouse moves per animation frame and hides during drags,
 * zooms and flights and while the pointer is over interface. It stays active only in the
 * Inspect tool and never takes pointer events, so the map keeps every click.
 */
export function mountInspectLens(
  container: HTMLElement,
  { map, tools, views, stepLabel }: InspectLensOptions,
): InspectLens {
  const doc = container.ownerDocument;
  const element = doc.createElement("div");
  element.className = "inspect-lens";
  element.hidden = true;
  container.append(element);

  const coordsBox = doc.createElement("div");
  coordsBox.className = "inspect-coords";
  const stepBox = doc.createElement("div");
  stepBox.className = "inspect-step";
  const rowsBox = doc.createElement("div");
  rowsBox.className = "inspect-rows";
  const emptyBox = doc.createElement("div");
  emptyBox.className = "inspect-empty";
  emptyBox.textContent = OUTSIDE_TEXT;
  emptyBox.hidden = true;
  element.append(coordsBox, stepBox, rowsBox, emptyBox);

  const rowPool: { row: HTMLElement; title: HTMLElement; value: HTMLElement; note: HTMLElement }[] =
    [];
  // One mutable pointer shared by every move in a frame, so moves never allocate.
  const pointer = { x: 0, y: 0 };
  let hasPointer = false;
  // One retry position for an empty result, so a late mask or paint re-reads once.
  const rechecked = { x: 0, y: 0 };
  let hasRechecked = false;
  let isOverMap = false;
  let isMoving = false;
  let isDestroyed = false;
  let isScheduled = false;
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  // One options object shared by every view, since terrain deduplicates the callback itself.
  const readoutOptions: ReadoutOptions = { onReady: onViewReady };
  // The same object with hidden reads on, reused so pointer moves never allocate.
  const hiddenOptions: ReadoutOptions = { onReady: onViewReady, showHidden: true };
  // One screen point reused by every unproject call.
  const screenPoint: [number, number] = [0, 0];
  // Reusable row records grow once and are overwritten by every read.
  const rowRecords: CopiedReading[] = [];
  let rowCount = 0;
  // Views that read nothing in a frame, reused so the frame itself never allocates.
  const silentViews: LayerView[] = [];

  const stopTool = tools.subscribe((tool) => {
    if (isDestroyed) return;

    if (tool === "inspect") refresh();
    else hide();
  });
  const stopOptions = tools.subscribeOptions(() => {
    if (!isDestroyed) refresh();
  });
  doc.addEventListener("mousemove", onDocumentMove);
  map.on("movestart", onMoveStart);
  map.on("moveend", onMoveEnd);
  map.on("zoomstart", onMoveStart);
  map.on("zoomend", onMoveEnd);

  return { element, refresh, destroy };

  function refresh() {
    if (isDestroyed || tools.tool !== "inspect" || isMoving || !isOverMap || !hasPointer) return;

    scheduleRead();
  }

  function destroy() {
    if (isDestroyed) return;

    isDestroyed = true;
    stopTool();
    stopOptions();
    doc.removeEventListener("mousemove", onDocumentMove);
    map.off("movestart", onMoveStart);
    map.off("moveend", onMoveEnd);
    map.off("zoomstart", onMoveStart);
    map.off("zoomend", onMoveEnd);
    if (recheckTimer !== null) {
      clearTimeout(recheckTimer);
      recheckTimer = null;
    }
    element.remove();
  }

  function onDocumentMove(event: MouseEvent) {
    if (isDestroyed) return;

    if (event.target === map.getCanvas()) {
      isOverMap = true;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      hasPointer = true;
      hasRechecked = false;

      if (tools.tool === "inspect" && !isMoving) scheduleRead();
    } else {
      isOverMap = false;
      hide();
    }
  }

  function onMoveStart() {
    isMoving = true;
    hide();
  }

  function onMoveEnd() {
    if (isDestroyed) return;

    isMoving = false;
    refresh();
  }

  function hide() {
    element.hidden = true;
    isScheduled = false;
    if (recheckTimer !== null) {
      clearTimeout(recheckTimer);
      recheckTimer = null;
    }
  }

  // Mouse moves within one frame share a single unproject and a single read of every view.
  function scheduleRead() {
    if (isScheduled) return;

    isScheduled = true;
    nextFrame(onFrame);
  }

  // A shared callback keeps mousemove handling free of per-move closures.
  function onFrame() {
    isScheduled = false;
    if (isDestroyed || tools.tool !== "inspect" || isMoving || !hasPointer) return;

    read();
  }

  // Shared records let silent views list as loading while hidden layers decode.
  function read() {
    const rect = map.getContainer().getBoundingClientRect();
    screenPoint[0] = pointer.x - rect.left;
    screenPoint[1] = pointer.y - rect.top;
    const projected = map.unproject(screenPoint);
    const listed = views();
    const showAll = tools.showAllLayers;

    if (!showAll) {
      rowCount = copyReadoutRows(listed, projected.lng, projected.lat, readoutOptions, rowRecords);
    } else {
      rowCount = readAllInto(listed, projected.lng, projected.lat);
    }

    coordsBox.textContent = `${formatCoordinate(projected.lat)}, ${formatCoordinate(projected.lng)}`;
    const label = stepLabel();
    stepBox.textContent = label ?? "";
    stepBox.hidden = label === null;

    showRows();
    place();

    if (rowCount === 0 && listed.length > 0 && !samePoint(rechecked, pointer, hasRechecked)) {
      rechecked.x = pointer.x;
      rechecked.y = pointer.y;
      hasRechecked = true;

      if (recheckTimer !== null) clearTimeout(recheckTimer);
      recheckTimer = setTimeout(() => {
        recheckTimer = null;
        refresh();
      }, EMPTY_RECHECK_MS);
    }
  }

  function showRows() {
    while (rowPool.length < rowCount) {
      const row = doc.createElement("div");
      row.className = "inspect-row";
      const title = doc.createElement("span");
      title.className = "inspect-title";
      const value = doc.createElement("span");
      value.className = "inspect-value";
      const note = doc.createElement("span");
      note.className = "inspect-note";
      row.append(title, value, note);
      rowsBox.append(row);
      rowPool.push({ row, title, value, note });
    }

    for (let index = 0; index < rowPool.length; index++) {
      const slot = rowPool[index];
      const reading = rowRecords[index];

      if (index >= rowCount || reading === undefined) {
        slot.row.hidden = true;
        continue;
      }

      slot.row.hidden = false;
      slot.title.textContent = reading.title;
      slot.value.textContent =
        reading.unit === "" ? reading.text : `${reading.text} ${reading.unit}`;
      slot.note.textContent = reading.sourceNote ?? "";
      slot.note.hidden = reading.sourceNote === null;
    }

    rowsBox.hidden = rowCount === 0;
    emptyBox.hidden = rowCount > 0;
    element.hidden = false;
  }

  // Views without on-demand support still list as loading once another view reads.
  function readAllInto(listed: readonly LayerView[], lng: number, lat: number): number {
    let count = 0;
    silentViews.length = 0;

    for (const view of listed as (LayerView & Partial<LensRows>)[]) {
      const before = count;
      if (typeof view.readouts === "function") {
        for (const half of view.readouts(lng, lat, hiddenOptions)) {
          count = pushRecord(count, half);
        }
      } else if (typeof view.readout === "function") {
        const reading = view.readout(lng, lat, hiddenOptions);
        if (reading) count = pushRecord(count, reading);
      } else {
        continue;
      }

      if (count === before) silentViews.push(view);
    }

    if (count > 0) {
      for (const view of silentViews) {
        if (
          typeof view.readout !== "function"
          && typeof (view as Partial<LensRows>).readouts !== "function"
        ) {
          continue;
        }
        count = pushLoading(count, view.parts[0]?.label ?? "Layer");
      }
    }

    return count;
  }

  // Loading rows reuse the shared records too, so even the fallback never allocates.
  function pushLoading(count: number, title: string): number {
    let record = rowRecords[count];
    if (record === undefined) {
      record = { title: "", text: "", unit: "", sourceNote: null };
      rowRecords.push(record);
    }
    record.title = title;
    record.text = LOADING_TEXT;
    record.unit = "";
    record.sourceNote = null;

    return count + 1;
  }

  function pushRecord(count: number, reading: LayerReading): number {
    let record = rowRecords[count];
    if (record === undefined) {
      record = { title: "", text: "", unit: "", sourceNote: null };
      rowRecords.push(record);
    }
    record.title = reading.title;
    record.text = reading.text;
    record.unit = reading.unit;
    record.sourceNote = reading.sourceNote;

    return count + 1;
  }

  function place() {
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const maxWidth = doc.defaultView?.innerWidth ?? Number.POSITIVE_INFINITY;
    const maxHeight = doc.defaultView?.innerHeight ?? Number.POSITIVE_INFINITY;
    let left = pointer.x + LENS_OFFSET_PX;
    let top = pointer.y + LENS_OFFSET_PX;

    if (left + width > maxWidth) left = pointer.x - LENS_OFFSET_PX - width;
    if (top + height > maxHeight) top = pointer.y - LENS_OFFSET_PX - height;

    element.style.left = `${Math.max(0, left)}px`;
    element.style.top = `${Math.max(0, top)}px`;
  }

  // A late tile or mask re-reads at the last pointer position once it arrives.
  function onViewReady() {
    refresh();
  }
}

function formatCoordinate(value: number) {
  return value.toFixed(COORDINATE_DECIMALS);
}

function samePoint(
  first: { x: number; y: number },
  second: { x: number; y: number },
  hasFirst: boolean,
): boolean {
  return hasFirst && first.x === second.x && first.y === second.y;
}

function nextFrame(callback: () => void) {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(callback);
    return;
  }

  setTimeout(callback, 0);
}
