/** Marker pins with floating windows that read the same rows as the Inspect lens. */
import * as maplibregl from "maplibre-gl";

import {
  MARKER_LABEL_CHARS,
  MAX_MARKERS,
  markerColor,
  markerLetter,
  type Marker,
  type SceneDisplay,
} from "./display-state";
import { copyReadoutRows, type CopiedReading, type LensRows } from "./scene-readout";
import type { SceneStore } from "./scene-store";
import type { SceneTools } from "./scene-tools";
import type { Bbox, LayerView, ReadoutOptions } from "./types";

/** What the markers need from the scene around them. */
export interface SceneMarkerOptions {
  map: maplibregl.Map;
  tools: SceneTools;
  store: SceneStore;
  /** The switched-on views in card order, the same list the lens reads. */
  views: () => readonly LayerView[];
  /** The scrubber's step label beside the coordinates, or null for a static scene. */
  stepLabel: () => string | null;
  bbox: Bbox;
  /** The longitude offset of the scene's drawn world copy, which pins share. */
  shift: number;
  /** The right column and time bar that floating windows stay clear of. */
  column: HTMLElement | null;
  timeBar: HTMLElement | null;
  /** The host for floating windows, defaulting to the document body. */
  host?: HTMLElement | null;
  /** The stack for docked windows, defaulting to the page dock or a created one. */
  dock?: HTMLElement | null;
  /** Build a pin for tests, defaulting to a maplibregl Marker. */
  createPin?: (element: HTMLElement, lng: number, lat: number) => MarkerPin;
}

/** A mounted marker layer; refreshing it re-reads every window for a new step. */
export interface SceneMarkers {
  refresh(): void;
  destroy(): void;
}

/** The map pin behind one marker, hiding whether it is a real Marker or a test double. */
export interface MarkerPin {
  setLngLat(lngLat: [number, number]): void;
  getLngLat(): { lng: number; lat: number };
  setDraggable(isDraggable: boolean): void;
  remove(): void;
  getElement(): HTMLElement;
  onDragEnd(listener: () => void): void;
}

const COORDINATE_DECIMALS = 4; // markers round as links do, about 11 m
const MAX_LATITUDE_DEG = 90;
const DOCK_GAP_PX = 8;
const FLOAT_TOP_PX = 84; // below the toolbar, where the dock stack starts
const CASCADE_STEP_PX = 28; // each new window starts one step down and right
const CASCADE_STEPS = 8; // before the cascade wraps back to the dock top
const FALLBACK_WIDTH_PX = 264; // a window that never laid out still clamps to this
const FALLBACK_HEIGHT_PX = 160;
const WINDOW_Z_BASE = 3;
const OUTSIDE_TEXT = "Outside the area";
const RENAME_TITLE = "Double-click to rename";

/**
 * Mount marker pins and windows for the scene's display, keeping the share link in the store.
 * Pins are maplibregl Markers on the scene's world copy, while windows float over the free map
 * area or dock into a stack under the toolbar. Window positions and dock state stay local.
 */
export function mountSceneMarkers(options: SceneMarkerOptions): SceneMarkers {
  const { map, tools, store, views, stepLabel, bbox, shift, column, timeBar } = options;
  const host = options.host ?? defaultHost();
  if (!host || typeof host.append !== "function") return { refresh() {}, destroy() {} };

  const doc = host.ownerDocument;
  if (!doc) return { refresh() {}, destroy() {} };

  // The guard above keeps a host, so later closures share this non-null alias.
  const hostBox: HTMLElement = host;
  let dock = options.dock ?? findDock(doc);
  let ownsDock = false;
  if (!dock) {
    dock = doc.createElement("div");
    dock.className = "marker-dock";
    dock.hidden = true;
    hostBox.append(dock);
    ownsDock = true;
  }
  const dockBox = dock;

  const createPin = options.createPin ?? defaultCreatePin(map);
  const windows: WindowState[] = [];
  let isDestroyed = false;
  let cascade = 0;
  let zTop = WINDOW_Z_BASE;
  let lastDisplaySignature = "";

  const stopTool = tools.subscribe(() => {
    if (isDestroyed) return;

    for (const win of windows) win.pin?.setDraggable(tools.tool === "marker");
  });
  const stopStore = store.subscribe(() => {
    if (!isDestroyed) syncFromStore();
  });
  map.on("click", onMapClick);

  const view = doc.defaultView;
  const stopResize = listenResize(view, () => {
    if (!isDestroyed) for (const win of windows) clampRecord(win);
  });

  syncFromStore();

  return { refresh, destroy };

  function refresh() {
    if (isDestroyed) return;

    refreshRows(false);
  }

  function destroy() {
    if (isDestroyed) return;

    isDestroyed = true;
    stopTool();
    stopStore();
    stopResize();
    map.off("click", onMapClick);

    for (const win of windows) destroyRecord(win);
    windows.length = 0;

    if (ownsDock) dockBox.remove();
    else {
      dockBox.replaceChildren();
      dockBox.hidden = true;
    }

    tools.setMarkerFull(false);
  }

  function storeMarkers(): Marker[] {
    return store.getSnapshot().display.markers ?? [];
  }

  function dispatchMarkers(markers: Marker[]) {
    store.dispatch({
      kind: "display",
      update: (next) => {
        next.markers = markers.map((marker) => ({ ...marker }));
      },
    });
  }

  // Layer toggles keep the markers, so every store change still re-reads the rows.
  function syncFromStore() {
    const next = storeMarkers();
    tools.setMarkerFull(next.length >= MAX_MARKERS);

    // Marker edits keep the rows, so only other display changes re-read static views.
    const signature = displaySignature(store.getSnapshot().display);
    const displayChanged = signature !== lastDisplaySignature;
    lastDisplaySignature = signature;

    if (
      next.length === windows.length
      && next.every((marker, index) => markersEqual(marker, windows[index].marker))
    ) {
      refreshRows(displayChanged);
      return;
    }

    if (next.length === windows.length) {
      // A move or rename keeps every window, so its position and dock state stay.
      for (const [index, marker] of next.entries()) setRecordMarker(windows[index], marker, index);
      refreshRows(displayChanged);
      return;
    }

    // An add or delete reuses windows whose markers survive, so their state stays.
    const unmatched = [...windows];
    const ordered: WindowState[] = [];
    for (const marker of next) {
      const at = unmatched.findIndex((win) => markersEqual(win.marker, marker));
      ordered.push(at >= 0 ? unmatched.splice(at, 1)[0] : createRecord(marker));
    }
    for (const win of unmatched) destroyRecord(win);

    windows.length = 0;
    windows.push(...ordered);
    windows.forEach((win, index) => setRecordMarker(win, next[index], index));
    updateDocked();
    refreshRows(displayChanged);
  }

  function onMapClick(event: maplibregl.MapMouseEvent) {
    if (isDestroyed || tools.tool !== "marker") return;
    if (isPinEvent(event)) return;

    const next = storeMarkers();
    if (next.length >= MAX_MARKERS) return;

    const point = event.lngLat;
    if (!point) return;
    const lat = roundCoordinate(point.lat);
    const lng = roundCoordinate(point.lng - shift);
    if (Math.abs(lat) > MAX_LATITUDE_DEG) return;
    if (!isInBbox(lat, lng, bbox)) return;

    dispatchMarkers([...next, { lat, lng, label: "" }]);
  }

  // A drag that leaves the scene bbox snaps back, so the link never names a dropped marker.
  function onPinDragEnd(win: WindowState) {
    if (isDestroyed || !win.pin) return;

    const point = win.pin.getLngLat();
    const lat = roundCoordinate(point.lat);
    const lng = roundCoordinate(point.lng - shift);
    if (Math.abs(lat) > MAX_LATITUDE_DEG || !Number.isFinite(lng) || !isInBbox(lat, lng, bbox)) {
      win.pin.setLngLat([win.marker.lng + shift, win.marker.lat]);
      return;
    }

    const index = windows.indexOf(win);
    if (index < 0) return;
    const next = storeMarkers().map((marker, at) =>
      at === index ? { lat, lng, label: marker.label } : { ...marker },
    );
    dispatchMarkers(next);
  }

  function removeMarker(win: WindowState) {
    const index = windows.indexOf(win);
    if (index < 0) return;

    dispatchMarkers(storeMarkers().filter((_, at) => at !== index));
  }

  function renameMarker(win: WindowState, label: string) {
    const index = windows.indexOf(win);
    if (index < 0) return;

    dispatchMarkers(
      storeMarkers().map((marker, at) => (at === index ? { ...marker, label } : { ...marker })),
    );
  }

  function createRecord(marker: Marker): WindowState {
    // One options object per window, so late tiles deduplicate their ready callback.
    const win = buildRecord(doc, { ...marker }, () => {
      if (!isDestroyed && !win.destroyed) refreshRecord(win, true);
    });
    cascade += 1;

    try {
      const pin = createPin(win.pinElement, marker.lng + shift, marker.lat);
      pin.setDraggable(tools.tool === "marker");
      pin.onDragEnd(() => onPinDragEnd(win));
      pin.getElement().addEventListener("mouseenter", () => setHighlight(win, true));
      pin.getElement().addEventListener("mouseleave", () => setHighlight(win, false));
      pin.getElement().addEventListener("click", (event) => {
        event.stopPropagation();
        if (!isDestroyed && tools.tool === "pointer") {
          setCollapsed(win, false);
          bringToFront(win);
        }
      });
      win.pin = pin;
    } catch {
      // Windows stay usable when the map cannot take a pin, as in controller tests.
      win.pin = null;
    }

    wireRecord(win);
    observeSize(win);
    placeRecord(win, cascade);
    hostBox.append(win.element);

    return win;
  }

  // Native CSS resizing never fires a window event, so each window watches its own size.
  function observeSize(win: WindowState) {
    if (typeof ResizeObserver === "undefined") return;

    try {
      const observer = new ResizeObserver(() => {
        if (!win.destroyed) clampRecord(win);
      });
      observer.observe(win.element);
      win.sizeObserver = observer;
    } catch {
      // Drags and viewport resizes still clamp without size observation.
    }
  }

  function wireRecord(win: WindowState) {
    win.element.addEventListener("mouseenter", () => setHighlight(win, true));
    win.element.addEventListener("mouseleave", () => setHighlight(win, false));
    win.element.addEventListener("keydown", (event) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (isTypingTarget(event.target)) return;

      removeMarker(win);
    });
    win.head.addEventListener("mousedown", (event) => startDrag(win, event));
    win.nameBox.addEventListener("dblclick", () => startRename(win));
    win.dockButton.addEventListener("click", () => setDocked(win, !win.docked));
    win.collapseButton.addEventListener("click", () => setCollapsed(win, !win.collapsed));
    win.deleteButton.addEventListener("click", () => removeMarker(win));
  }

  function setRecordMarker(win: WindowState, marker: Marker, index: number) {
    win.marker = { ...marker };
    win.index = index;

    const letter = markerLetter(index) ?? "";
    const color = markerColor(index) ?? "#333333";
    const name = marker.label === "" ? letter : marker.label;

    if (win.pin) {
      win.pin.setLngLat([marker.lng + shift, marker.lat]);
      win.pin.setDraggable(tools.tool === "marker");
    }

    const pinElement = win.pin?.getElement();
    if (pinElement) {
      pinElement.textContent = letter;
      pinElement.style.backgroundColor = color;
      pinElement.title = name;
    }

    if (!win.renaming) win.nameBox.textContent = name;
    win.head.style.backgroundColor = color;
    win.nameBox.title = RENAME_TITLE;
  }
  function refreshRows(rereadStatic: boolean) {
    for (const win of windows) refreshRecord(win, rereadStatic);
  }

  // Readouts take the drawn world longitude, so the stored frame shifts back for the read.
  // Static views read once per pin position, while series views re-read every step.
  function refreshRecord(win: WindowState, rereadStatic: boolean) {
    if (win.destroyed) return;

    const all = views();
    for (const view of [...win.viewCaches.keys()]) {
      if (!all.includes(view)) win.viewCaches.delete(view);
    }

    const positionKey = `${win.marker.lat}:${win.marker.lng}`;
    const displayedLng = win.marker.lng + shift;
    const entries = all.map((view) => {
      let entry = win.viewCaches.get(view);
      if (!entry) {
        entry = { rows: [], count: 0, key: null };
        win.viewCaches.set(view, entry);
      }
      if (!isStaticView(view) || rereadStatic || entry.key !== positionKey) {
        entry.count = copyReadoutRows(
          [view],
          displayedLng,
          win.marker.lat,
          win.options,
          entry.rows,
        );
        entry.key = positionKey;
      }
      return entry;
    });

    let total = 0;
    for (const entry of entries) total += entry.count;

    while (win.rowPool.length < total) {
      const row = doc.createElement("div");
      row.className = "marker-row";
      const field = doc.createElement("span");
      field.className = "marker-field";
      const value = doc.createElement("span");
      value.className = "marker-value";
      const note = doc.createElement("span");
      note.className = "marker-note";
      row.append(field, value, note);
      win.rowsBox.append(row);
      win.rowPool.push({ row, field, value, note });
    }

    let at = 0;
    for (const entry of entries) {
      for (let index = 0; index < entry.count; index++) {
        const record = entry.rows[index];
        const slot = win.rowPool[at];
        if (record === undefined || slot === undefined) continue;
        at += 1;

        slot.row.hidden = false;
        slot.field.textContent = record.title;
        slot.value.textContent = record.unit === "" ? record.text : `${record.text} ${record.unit}`;
        slot.note.textContent = record.sourceNote ?? "";
        slot.note.hidden = record.sourceNote === null;
      }
    }

    for (let index = at; index < win.rowPool.length; index++) {
      const slot = win.rowPool[index];
      if (slot) slot.row.hidden = true;
    }

    win.coordsBox.textContent = `${formatCoordinate(win.marker.lat)}, ${formatCoordinate(win.marker.lng)}`;
    const label = stepLabel();
    win.stepBox.textContent = label ?? "";
    win.stepBox.hidden = label === null;

    win.rowsBox.hidden = total === 0;
    win.emptyBox.hidden = total > 0;
  }

  function setDocked(win: WindowState, docked: boolean) {
    win.docked = docked;
    win.element.classList.toggle("marker-docked", docked);
    win.dockButton.textContent = docked ? "Undock" : "Dock";
    win.dockButton.setAttribute("aria-pressed", String(docked));

    if (docked) dockBox.append(win.element);
    else {
      hostBox.append(win.element);
      bringToFront(win);
    }

    clampRecord(win);
    updateDocked();
  }

  function setCollapsed(win: WindowState, collapsed: boolean) {
    win.collapsed = collapsed;
    win.bodyBox.hidden = collapsed;
    win.collapseButton.textContent = collapsed ? "Expand" : "Collapse";
    win.collapseButton.setAttribute("aria-expanded", String(!collapsed));
  }

  function setHighlight(win: WindowState, highlighted: boolean) {
    win.element.classList.toggle("marker-highlight", highlighted);
    win.pin?.getElement().classList.toggle("marker-highlight", highlighted);
  }

  function bringToFront(win: WindowState) {
    zTop += 1;
    win.element.style.zIndex = String(zTop);
  }

  function updateDocked() {
    dockBox.hidden = !windows.some((win) => win.docked);
  }

  function placeRecord(win: WindowState, count: number) {
    const step = (count - 1) % CASCADE_STEPS;
    win.left = DOCK_GAP_PX + step * CASCADE_STEP_PX;
    win.top = FLOAT_TOP_PX + step * CASCADE_STEP_PX;
    win.element.style.left = `${win.left}px`;
    win.element.style.top = `${win.top}px`;
    win.element.style.zIndex = String(zTop);
    clampRecord(win);
  }

  // Docked windows stack, so only floating ones clamp into the free map area.
  function clampRecord(win: WindowState) {
    if (win.docked) return;

    const width = win.element.offsetWidth || FALLBACK_WIDTH_PX;
    const height = win.element.offsetHeight || FALLBACK_HEIGHT_PX;
    const bounds = freeBounds(width, height);
    win.left = Math.min(Math.max(bounds.minLeft, win.left), bounds.maxLeft);
    win.top = Math.min(Math.max(bounds.minTop, win.top), bounds.maxTop);
    win.element.style.left = `${win.left}px`;
    win.element.style.top = `${win.top}px`;
  }

  function freeBounds(width: number, height: number) {
    const view = doc.defaultView;
    const innerWidth = view?.innerWidth ?? 1024;
    const innerHeight = view?.innerHeight ?? 768;

    let right = innerWidth;
    const columnRect = column?.getBoundingClientRect?.();
    if (columnRect && columnRect.width > 0 && columnRect.left > 0) right = columnRect.left;

    let bottom = innerHeight;
    const barRect = timeBar?.getBoundingClientRect?.();
    if (barRect && barRect.width > 0 && barRect.height > 0 && barRect.top > 0) {
      bottom = Math.min(bottom, barRect.top);
    }

    let top = FLOAT_TOP_PX;
    const toolbar = doc.getElementById?.("scene-tools");
    const toolRect = toolbar?.getBoundingClientRect?.();
    if (toolRect && toolRect.height > 0 && toolRect.bottom > 0) {
      top = Math.max(top, toolRect.bottom + DOCK_GAP_PX);
    }

    return {
      minLeft: DOCK_GAP_PX,
      maxLeft: Math.max(DOCK_GAP_PX, right - width - DOCK_GAP_PX),
      minTop: top,
      maxTop: Math.max(top, bottom - height - DOCK_GAP_PX),
    };
  }

  // A drag on a docked title undocks first, so every drag ends in the free area.
  function startDrag(win: WindowState, event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "BUTTON" || target.tagName === "INPUT")) return;
    if (event.button !== 0) return;

    event.preventDefault();
    if (win.docked) setDocked(win, false);

    // An earlier drag left its handlers behind, so it ends before this one starts.
    win.cancelDrag?.();

    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = win.left;
    const startTop = win.top;
    bringToFront(win);

    const owner = win.element.ownerDocument;
    const onMove = (move: MouseEvent) => {
      if (win.destroyed || isDestroyed) {
        cleanup();
        return;
      }
      win.left = startLeft + move.clientX - startX;
      win.top = startTop + move.clientY - startY;
      win.element.style.left = `${win.left}px`;
      win.element.style.top = `${win.top}px`;
      clampRecord(win);
    };
    const onUp = () => cleanup();
    const cleanup = () => {
      owner.removeEventListener("mousemove", onMove);
      owner.removeEventListener("mouseup", onUp);
      if (win.cancelDrag === cleanup) win.cancelDrag = null;
    };
    win.cancelDrag = cleanup;
    owner.addEventListener("mousemove", onMove);
    owner.addEventListener("mouseup", onUp);
  }

  function startRename(win: WindowState) {
    if (win.renaming) return;

    win.renaming = true;
    const input = doc.createElement("input");
    input.className = "marker-rename";
    input.value = displayName(win);
    input.setAttribute("aria-label", "Marker name");
    win.nameBox.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      win.renaming = false;
      input.replaceWith(win.nameBox);

      if (commit) renameMarker(win, cleanLabel(input.value));
      else win.nameBox.textContent = displayName(win);
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") finish(true);
      else if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }

  function destroyRecord(win: WindowState) {
    win.destroyed = true;
    win.cancelDrag?.();
    win.sizeObserver?.disconnect();
    win.sizeObserver = null;
    try {
      win.pin?.remove();
    } catch {
      // A failed pin must not block the window's teardown.
    }
    win.element.remove();
  }
}

/** One marker window with its pin, holding copies of the latest rows. */
interface WindowState {
  marker: Marker;
  index: number;
  pin: MarkerPin | null;
  pinElement: HTMLElement;
  element: HTMLElement;
  head: HTMLElement;
  nameBox: HTMLElement;
  dockButton: HTMLButtonElement;
  collapseButton: HTMLButtonElement;
  deleteButton: HTMLButtonElement;
  bodyBox: HTMLElement;
  coordsBox: HTMLElement;
  stepBox: HTMLElement;
  rowsBox: HTMLElement;
  emptyBox: HTMLElement;
  rowPool: { row: HTMLElement; field: HTMLElement; value: HTMLElement; note: HTMLElement }[];
  /** Rows by view, so static views cache one position while series views re-read. */
  viewCaches: Map<LayerView, ViewCache>;
  /** One options object per window, so late tiles deduplicate their ready callback. */
  options: ReadoutOptions;
  sizeObserver: ResizeObserver | null;
  cancelDrag: (() => void) | null;
  docked: boolean;
  collapsed: boolean;
  renaming: boolean;
  destroyed: boolean;
  left: number;
  top: number;
}

/** Copied rows of one view with the position they were read at. */
interface ViewCache {
  rows: CopiedReading[];
  count: number;
  key: string | null;
}

function buildRecord(doc: Document, marker: Marker, onReady: () => void): WindowState {
  const element = doc.createElement("section");
  element.className = "marker-window";
  element.tabIndex = -1;

  const head = doc.createElement("header");
  head.className = "marker-head";
  const nameBox = doc.createElement("span");
  nameBox.className = "marker-name";
  const dockButton = doc.createElement("button");
  dockButton.type = "button";
  dockButton.textContent = "Dock";
  const collapseButton = doc.createElement("button");
  collapseButton.type = "button";
  collapseButton.textContent = "Collapse";
  const deleteButton = doc.createElement("button");
  deleteButton.type = "button";
  deleteButton.textContent = "Delete";
  head.append(nameBox, dockButton, collapseButton, deleteButton);

  const bodyBox = doc.createElement("div");
  bodyBox.className = "marker-body";
  const coordsBox = doc.createElement("div");
  coordsBox.className = "marker-coords";
  const stepBox = doc.createElement("div");
  stepBox.className = "marker-step";
  const rowsBox = doc.createElement("div");
  rowsBox.className = "marker-rows";
  const emptyBox = doc.createElement("div");
  emptyBox.className = "marker-empty";
  emptyBox.textContent = OUTSIDE_TEXT;
  emptyBox.hidden = true;
  bodyBox.append(coordsBox, stepBox, rowsBox, emptyBox);
  element.append(head, bodyBox);

  const pinElement = doc.createElement("div");
  pinElement.className = "marker-pin";

  return {
    marker,
    index: 0,
    pin: null,
    pinElement,
    element,
    head,
    nameBox,
    dockButton,
    collapseButton,
    deleteButton,
    bodyBox,
    coordsBox,
    stepBox,
    rowsBox,
    emptyBox,
    rowPool: [],
    viewCaches: new Map(),
    options: { detail: "finest", onReady },
    sizeObserver: null,
    cancelDrag: null,
    docked: false,
    collapsed: false,
    renaming: false,
    destroyed: false,
    left: 0,
    top: 0,
  };
}

// Static views hold one position, except the blend, which lists per-step halves.
function isStaticView(view: LayerView): boolean {
  return view.time === null && typeof (view as Partial<LensRows>).readouts !== "function";
}

// Marker edits keep the rows, so only other display changes re-read static views.
function displaySignature(display: SceneDisplay): string {
  return JSON.stringify({
    layers: display.layers,
    off: [...display.off],
    showAs: display.showAs,
    outline: display.outline,
  });
}

function defaultHost(): HTMLElement | null {
  try {
    if (typeof document === "undefined") return null;
    return document.body ?? null;
  } catch {
    return null;
  }
}

function findDock(doc: Document): HTMLElement | null {
  try {
    return doc.getElementById?.("marker-dock") ?? null;
  } catch {
    return null;
  }
}

function defaultCreatePin(map: maplibregl.Map) {
  return (element: HTMLElement, lng: number, lat: number): MarkerPin => {
    // A namespace import tolerates test doubles that mock only some maplibre-gl exports.
    const marker = new maplibregl.Marker({ element, draggable: false });
    marker.setLngLat([lng, lat]).addTo(map);

    return {
      setLngLat: ([nextLng, nextLat]) => void marker.setLngLat([nextLng, nextLat]),
      getLngLat: () => marker.getLngLat(),
      setDraggable: (isDraggable) => void marker.setDraggable(isDraggable),
      remove: () => void marker.remove(),
      getElement: () => element,
      onDragEnd: (listener) => void marker.on("dragend", listener),
    };
  };
}

function listenResize(view: Window | null | undefined, onResize: () => void): () => void {
  try {
    view?.addEventListener("resize", onResize);

    return () => view?.removeEventListener("resize", onResize);
  } catch {
    return () => {};
  }
}

function isPinEvent(event: maplibregl.MapMouseEvent): boolean {
  try {
    const target = event.originalEvent?.target as Element | null;

    return Boolean(target && typeof target.closest === "function" && target.closest(".marker-pin"));
  } catch {
    return false;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as { tagName?: unknown } | null;
  if (!element || typeof element !== "object" || typeof element.tagName !== "string") return false;

  return ["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName);
}

function displayName(win: WindowState): string {
  const letter = markerLetter(win.index) ?? "";

  return win.marker.label === "" ? letter : win.marker.label;
}

/** Labels keep 32 full characters, since truncation counts characters and never splits one. */
function cleanLabel(text: string): string {
  let kept = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 32;
    if (code >= 32 && code !== 127) kept += char;
  }

  return Array.from(kept.trim()).slice(0, MARKER_LABEL_CHARS).join("");
}

function markersEqual(first: Marker, second: Marker): boolean {
  return first.lat === second.lat && first.lng === second.lng && first.label === second.label;
}

function roundCoordinate(value: number): number {
  const rounded = Number(value.toFixed(COORDINATE_DECIMALS));

  return rounded === 0 ? 0 : rounded;
}

function isInBbox(lat: number, lng: number, bbox: Bbox): boolean {
  const [west, south, east, north] = bbox;

  return lat >= south && lat <= north && lng >= west && lng <= east;
}

function formatCoordinate(value: number) {
  return value.toFixed(COORDINATE_DECIMALS);
}
