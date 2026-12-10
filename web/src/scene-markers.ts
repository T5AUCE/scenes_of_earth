/** Marker pins with floating windows that read the same rows as the Inspect lens. */
import * as maplibregl from "maplibre-gl";

import {
  MARKER_LABEL_CHARS,
  MAX_MARKERS,
  lowestFreeLetter,
  markerColor,
  markerLetterIndex,
  sortByLetter,
  type Marker,
  type SceneDisplay,
} from "./display-state";
import { prefersReducedMotion } from "./reduced-motion";
import { copyReadoutRows, type CopiedReading, type LensRows } from "./scene-readout";
import type { SceneStore } from "./scene-store";
import type { SceneTools } from "./scene-tools";
import type { Bbox, LayerView, ReadoutOptions } from "./types";

/** What the markers need from the scene around them. */
export interface SceneMarkerOptions {
  map: maplibregl.Map;
  tools: SceneTools;
  store: SceneStore;
  /** The views in card order, the same list the lens reads. */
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

/**
 * Find the dock slot for a drop at a client height, given the top and bottom of every
 * docked card in order. The slot sits before the first card whose middle is below the
 * pointer, so drops land between cards and at the top or bottom ends.
 */
export function insertionIndex(
  rects: readonly { top: number; bottom: number }[],
  y: number,
): number {
  for (let index = 0; index < rects.length; index++) {
    const rect = rects[index];
    if (!rect) continue;
    const middle = (rect.top + rect.bottom) / 2;
    if (y < middle) return index;
  }

  return rects.length;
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
const RENAME_TITLE = "Click to rename";
const BASE_WIDTH_PX = 264; // the width card text is designed for, so scaling starts here
const MIN_SCALE = 0.8; // narrow cards stay readable instead of shrinking further
const MAX_SCALE = 1.6; // wide cards grow text instead of leaving empty space
const DOCK_DROP_ZONE_PX = 340; // the left strip whose cards dock on drop
const DOCK_EDGE_GRACE_MULTIPLE = 4; // how many gaps the dock hover extends past its edge
const RESIZE_CORNER_PX = 16; // the bottom right square the browser keeps for resizing
const DRAG_START_PX = 4; // smaller moves stay a click, so selecting a card never lifts it
const LOADING_TEXT = "Loading";
const TITLE_DASH = "\u2013"; // between the letter and the name in a card title
const USER_SCROLL_PAUSE_MS = 2 * 1000; // how long the dock stops following after the user scrolls it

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
  let rowsVersion = 0; // bumps when the layer display changes, so cards list their rows again
  let selected: WindowState | null = null;
  let pendingSelect: Marker | null = null;
  let dragActive = false;
  let followPausedUntilMs = 0;
  let isOwnScroll = false; // true from our own scroll until the next frame, so it is not the user's

  const showAll = () => tools.showAllLayers;
  const stopTool = tools.subscribe(() => {
    if (isDestroyed) return;

    for (const win of windows) win.pin?.setDraggable(tools.tool === "marker");
  });
  const stopOptions = tools.subscribeOptions(() => {
    if (isDestroyed) return;

    rowsVersion += 1;
    refreshRows(true);
  });
  const stopStore = store.subscribe(() => {
    if (!isDestroyed) syncFromStore();
  });
  map.on("click", onMapClick);
  dockBox.addEventListener("scroll", onDockScroll);

  const view = doc.defaultView;
  const stopResize = listenResize(view, () => {
    if (!isDestroyed) for (const win of windows) clampRecord(win);
  });

  syncFromStore();

  return { refresh, destroy };

  function refresh() {
    if (isDestroyed) return;

    refreshRows(false);
    keepSelectedInView();
  }

  function destroy() {
    if (isDestroyed) return;

    isDestroyed = true;
    stopTool();
    stopOptions();
    stopStore();
    stopResize();
    map.off("click", onMapClick);
    dockBox.removeEventListener("scroll", onDockScroll);

    selected = null;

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
    if (displayChanged) rowsVersion += 1;

    if (
      next.length === windows.length
      && next.every((marker, index) => markersEqual(marker, windows[index].marker))
    ) {
      refreshRows(displayChanged);
      return;
    }

    if (next.length === windows.length) {
      // A move or rename keeps every window, so its position and dock state stay.
      for (const [index, marker] of next.entries()) setRecordMarker(windows[index], marker);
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
    windows.forEach((win, index) => setRecordMarker(win, next[index]));
    updateDocked();
    refreshRows(displayChanged);

    if (pendingSelect) {
      const at = next.findIndex((marker) => markersEqual(marker, pendingSelect!));
      pendingSelect = null;
      if (at >= 0 && windows[at]) setSelected(windows[at]);
    }
  }

  function onMapClick(event: maplibregl.MapMouseEvent) {
    if (isDestroyed) return;
    if (isPinEvent(event)) return;

    if (tools.tool !== "marker") {
      setSelected(null);
      return;
    }

    const next = storeMarkers();
    if (next.length >= MAX_MARKERS) return;

    const point = event.lngLat;
    if (!point) return;
    const lat = roundCoordinate(point.lat);
    const lng = roundCoordinate(point.lng - shift);
    if (Math.abs(lat) > MAX_LATITUDE_DEG) return;
    if (!isInBbox(lat, lng, bbox)) return;

    const letter = lowestFreeLetter(next);
    if (!letter) return;

    const marker = { letter, lat, lng, label: "" };
    pendingSelect = marker;
    dispatchMarkers(sortByLetter([...next, marker]));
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
      at === index ? { ...marker, lat, lng } : { ...marker },
    );
    dispatchMarkers(next);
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
        if (!isDestroyed && !win.destroyed) setSelected(win);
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
    updateScale(win);

    return win;
  }

  // Floating windows watch their own size, since CSS resizing fires no window event.
  function observeSize(win: WindowState) {
    if (typeof ResizeObserver === "undefined") return;

    try {
      const observer = new ResizeObserver(() => {
        if (win.destroyed || isDestroyed || win.docked) return;
        updateScale(win);
        // Content updates change the height, so only the user's own resizing may move the card.
        if (win.isUserResizing) clampRecord(win);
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
    win.element.addEventListener("click", () => {
      if (!isDestroyed && !win.destroyed) setSelected(win);
    });
    win.element.addEventListener("keydown", (event) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (isTypingTarget(event.target)) return;

      removeMarker(win);
    });
    win.element.addEventListener("pointerdown", (event) => {
      watchUserResize(win, event);
      startDrag(win, event);
    });
    win.nameBox.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== "F2") return;

      event.stopPropagation();
      startRename(win);
    });
    win.dockButton.addEventListener("click", (event) => {
      event.stopPropagation();
      if (win.docked) setDocked(win, false);
      else dockAt(win, null);
      setSelected(win);
    });
    win.collapseButton.addEventListener("click", (event) => {
      event.stopPropagation();
      setCollapsed(win, !win.collapsed);
    });
    win.deleteButton.addEventListener("click", (event) => {
      event.stopPropagation();
      removeMarker(win);
    });
  }

  function setRecordMarker(win: WindowState, marker: Marker) {
    win.marker = { ...marker };

    const { letter } = marker;
    const color = markerColor(markerLetterIndex(letter)) ?? "#333333";
    const name = displayName(marker);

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
    win.nameBox.classList.toggle("marker-unnamed", marker.label === "");
    win.head.style.backgroundColor = color;
    win.element.style.setProperty("--marker-color", color);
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
    const viewOptions = showAll() ? win.hiddenOptions : win.options;
    const entries = all.map((view) => {
      let entry = win.viewCaches.get(view);
      if (!entry) {
        entry = { reads: [], key: null, rowsVersion, slots: [] };
        win.viewCaches.set(view, entry);
      }
      // A moved pin or a display change may list other rows, so the remembered rows start over.
      if (entry.key !== positionKey || entry.rowsVersion !== rowsVersion) {
        entry.slots.length = 0;
        entry.rowsVersion = rowsVersion;
      }
      // Every configured layer or blend input owns a row before it reads anything.
      while (entry.slots.length < configuredSlots(view)) entry.slots.push(placeholderSlot(view));
      if (!isStaticView(view) || rereadStatic || entry.key !== positionKey) {
        const count = copyReadoutRows(
          [view],
          displayedLng,
          win.marker.lat,
          viewOptions,
          entry.reads,
        );
        mergeReads(entry, count);
        entry.key = positionKey;
      }
      return { view, entry };
    });

    // Until one row has read something the pin may lie outside the area, so no row is listed.
    const hasReading = entries.some(({ entry }) => entry.slots.some((slot) => slot.hasRead));
    const rows: RowSlot[] = [];
    if (hasReading) for (const { entry } of entries) rows.push(...entry.slots);

    while (win.rowPool.length < rows.length) {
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

    rows.forEach((record, index) => {
      const slot = win.rowPool[index];
      if (slot === undefined) return;

      const valueText = record.unit === "" ? record.text : `${record.text} ${record.unit}`;
      slot.row.hidden = false;
      slot.field.textContent = record.title;
      slot.field.title = record.title;
      slot.value.textContent = valueText;
      slot.value.title = valueText;
      slot.note.textContent = record.sourceNote ?? "";
      slot.note.title = record.sourceNote ?? "";
    });

    for (let index = rows.length; index < win.rowPool.length; index++) {
      const slot = win.rowPool[index];
      if (slot) slot.row.hidden = true;
    }

    win.coordsBox.textContent = `${formatCoordinate(win.marker.lat)}, ${formatCoordinate(win.marker.lng)}`;
    const label = stepLabel();
    win.stepBox.textContent = label ?? "";
    win.stepBox.hidden = label === null;

    win.rowsBox.hidden = rows.length === 0;
    win.emptyBox.hidden = rows.length > 0;
  }

  function setDocked(win: WindowState, docked: boolean) {
    dockAt(win, docked ? null : undefined);
  }

  // Inline sizes stay clear, so docking keeps the fixed width and undocking restores the default.
  function dockAt(win: WindowState, index: number | null | undefined) {
    if (index === undefined) {
      if (!win.docked) return;

      win.docked = false;
      win.element.classList.remove("marker-docked");
      win.dockButton.textContent = "Dock";
      win.dockButton.setAttribute("aria-pressed", "false");
      win.element.style.width = "";
      win.element.style.height = "";
      hostBox.append(win.element);
      bringToFront(win);
      updateScale(win);
      clampRecord(win);
      updateDocked();
      return;
    }

    win.docked = true;
    win.element.classList.add("marker-docked");
    win.dockButton.textContent = "Undock";
    win.dockButton.setAttribute("aria-pressed", "true");
    win.element.style.width = "";
    win.element.style.height = "";
    updateScale(win);

    const siblings = [...dockBox.children].filter((child) => child !== win.element);
    if (index === null || index >= siblings.length) dockBox.append(win.element);
    else {
      const before = siblings[index];
      if (before) dockBox.insertBefore(win.element, before);
      else dockBox.append(win.element);
    }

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

  // The selected card reads above the rest, with its pin in the same marker colour.
  function setSelected(win: WindowState | null) {
    if (selected === win) {
      if (win && !win.destroyed) {
        setCollapsed(win, false);
        if (win.docked) scrollSelected(win);
        else bringToFront(win);
        pulseSelected(win);
      }
      return;
    }

    if (selected && !selected.destroyed) {
      selected.element.classList.remove("marker-selected");
      selected.pin?.getElement().classList.remove("marker-selected");
    }
    selected = win;

    if (!win || win.destroyed) {
      selected = null;
      return;
    }

    win.element.classList.add("marker-selected");
    win.pin?.getElement().classList.add("marker-selected");
    setCollapsed(win, false);

    if (win.docked) scrollSelected(win);
    else bringToFront(win);
    pulseSelected(win);
  }

  // The card is measured as soon as its layout changed, then once more after the next frame.
  function scrollSelected(win: WindowState) {
    revealCard(win);
    const pausedUntilMs = followPausedUntilMs;
    requestFrame(() => {
      const stillFollowing =
        selected === win
        && !win.destroyed
        && !isDestroyed
        && win.docked
        && dockBox.contains(win.element)
        && !dragActive
        && followPausedUntilMs === pausedUntilMs;
      if (stillFollowing) revealCard(win);
    });
  }

  // The reveal margin must not move a card that is already visible.
  function revealCard(win: WindowState) {
    const top = win.element.offsetTop;
    const bottom = top + win.element.offsetHeight;
    const viewTop = dockBox.scrollTop;
    const viewHeight = dockBox.clientHeight;
    const viewBottom = viewTop + viewHeight;
    if (top >= viewTop && bottom <= viewBottom) return;
    if (top <= viewTop && bottom >= viewBottom) return;

    const cardTop = top - DOCK_GAP_PX;
    const cardHeight = bottom - top + 2 * DOCK_GAP_PX;
    const isTallerThanView = cardHeight > viewHeight;
    const wanted =
      cardTop < viewTop || isTallerThanView ? cardTop : cardTop + cardHeight - viewHeight;
    const maxScroll = Math.max(0, dockBox.scrollHeight - viewHeight);
    const next = Math.min(Math.max(wanted, 0), maxScroll);
    if (next === viewTop) return;

    markOwnScroll();
    dockBox.scrollTop = next;
  }

  // Playback refreshes keep the selected card visible, a docked one by scrolling the dock.
  function keepSelectedInView() {
    const win = selected;
    if (!win || win.destroyed || dragActive) return;

    if (!win.docked) {
      if (win.element.style.zIndex !== String(zTop)) bringToFront(win);
      return;
    }
    if (Date.now() < followPausedUntilMs) return;

    revealCard(win);
  }

  // A scroll we did not start is the user's, so following waits before it fights them.
  function onDockScroll() {
    if (isOwnScroll) return;

    followPausedUntilMs = Date.now() + USER_SCROLL_PAUSE_MS;
  }

  // Scroll events arrive before the next frame callback, which ends the own-scroll window.
  function markOwnScroll() {
    isOwnScroll = true;
    requestFrame(() => {
      isOwnScroll = false;
    });
  }

  // A short scale pulse marks the selection, stronger than the hover highlight.
  function pulseSelected(win: WindowState) {
    try {
      win.element.classList.remove("marker-pulse");
      void win.element.offsetWidth;
      win.element.classList.add("marker-pulse");
    } catch {
      // Selection keeps its outline even when the pulse cannot run.
    }
  }

  function bringToFront(win: WindowState) {
    zTop += 1;
    win.element.style.zIndex = String(zTop);
  }

  function updateDocked() {
    if (dragActive) {
      dockBox.hidden = false;
      return;
    }
    dockBox.hidden = !windows.some((win) => win.docked);
  }

  // The drop zone shows only mid-drag, so it never claims space at other times.
  function showDropZone() {
    dragActive = true;
    dockBox.hidden = false;
    dockBox.classList.add("marker-dock-active");
  }

  function hideDropZone() {
    dragActive = false;
    dockBox.classList.remove("marker-dock-active");
    updateDocked();
  }

  // Card text follows its width, so resized cards grow rows instead of scrolling.
  function updateScale(win: WindowState) {
    if (win.docked) {
      win.element.style.setProperty("--marker-scale", "1");
      return;
    }
    const width = win.element.offsetWidth || FALLBACK_WIDTH_PX;
    win.element.style.setProperty("--marker-scale", String(clampScale(width / BASE_WIDTH_PX)));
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
    const next = clampToBounds(freeBounds(width, height), win.left, win.top);
    win.left = next.left;
    win.top = next.top;
    win.element.style.left = `${win.left}px`;
    win.element.style.top = `${win.top}px`;
  }

  function freeBounds(width: number, height: number): FreeBounds {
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

  // Pointer capture keeps the drag alive outside the document during the move.
  function startDrag(win: WindowState, event: PointerEvent) {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "BUTTON" || target.tagName === "INPUT")) return;
    if (event.button !== 0) return;
    if (isBrowserControlPress(win, event)) return;

    event.preventDefault();
    setSelected(win);

    // An earlier drag or glide left its handlers behind, so both end before this drag measures.
    win.cancelDrag?.();
    win.endGlide?.();

    const drag = beginDrag(win, event);
    // A press on the name that never becomes a drag is a click, which starts the rename.
    const isNamePress = win.nameBox.contains(target);
    const pointerId = event.pointerId;
    if (!drag.wasDocked) bringToFront(win);
    showDropZone();

    try {
      win.head.setPointerCapture?.(pointerId);
    } catch {
      // Without capture the document listeners still end the drag on release.
    }

    const owner = win.element.ownerDocument;
    const ownerView = owner.defaultView;
    const onMove = (move: PointerEvent) => {
      if (drag.isFinished || win.destroyed || isDestroyed) {
        cancelMove();
        return;
      }

      drag.lastX = move.clientX;
      drag.lastY = move.clientY;
      const moved = Math.hypot(drag.lastX - drag.startX, drag.lastY - drag.startY);
      if (!drag.isLifted && moved < DRAG_START_PX) return;

      if (!drag.isLifted) liftCard(drag);
      drag.frame ??= requestFrame(() => {
        drag.frame = null;
        placeCard(drag);
        if (drag.isSliding) updateGap(drag);
      });
    };
    const onUp = () => {
      if (drag.isFinished) return;
      drag.isFinished = true;

      if (drag.isLifted) placeCard(drag);
      const slot = drag.isLifted ? gapAt(drag) : null;
      tearDown();
      if (!drag.isLifted) {
        if (isNamePress) startRename(win);
        return;
      }

      if (slot !== null) {
        dockAt(win, slot);
        glideFrom(win, { left: win.left, top: win.top });
      } else if (drag.wasDocked) dockAt(win, undefined);
    };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== "Escape" && key.key !== "Esc") return;

      key.preventDefault();
      key.stopPropagation();
      cancelMove();
    };
    const onBlur = () => cancelMove();
    const onScroll = () => {
      drag.scrollShift = dockBox.scrollTop - drag.scrollStart;
      if (drag.isSliding) updateGap(drag);
    };
    const onLostCapture = () => {
      if (!drag.isFinished) cancelMove();
    };
    // A cancelled drag returns the card where it started, so Escape never strands it.
    const cancelMove = () => {
      if (drag.isFinished) return;
      drag.isFinished = true;

      const from = { left: win.left, top: win.top };
      tearDown();
      if (!drag.isLifted) return;

      if (!drag.wasDocked) {
        win.left = drag.startLeft;
        win.top = drag.startTop;
        win.element.style.left = `${win.left}px`;
        win.element.style.top = `${win.top}px`;
      } else if (!win.destroyed) glideFrom(win, from);
    };
    const tearDown = () => {
      owner.removeEventListener("pointermove", onMove);
      owner.removeEventListener("pointerup", onUp);
      owner.removeEventListener("pointercancel", cancelMove);
      win.head.removeEventListener("lostpointercapture", onLostCapture);
      dockBox.removeEventListener("scroll", onScroll);
      try {
        if (win.head.hasPointerCapture?.(pointerId)) {
          win.head.releasePointerCapture(pointerId);
        }
      } catch {
        // The capture already ended, so teardown only clears the drag state.
      }
      owner.removeEventListener("keydown", onKey, true);
      ownerView?.removeEventListener("blur", onBlur);
      endLift(drag);
      if (win.cancelDrag === cancelMove) win.cancelDrag = null;
      hideDropZone();
    };
    win.cancelDrag = cancelMove;
    owner.addEventListener("pointermove", onMove);
    owner.addEventListener("pointerup", onUp);
    owner.addEventListener("pointercancel", cancelMove);
    win.head.addEventListener("lostpointercapture", onLostCapture);
    dockBox.addEventListener("scroll", onScroll);
    owner.addEventListener("keydown", onKey, true);
    ownerView?.addEventListener("blur", onBlur);
  }

  // The browser resizes by itself, so a press on the corner marks the resizing as the user's.
  function watchUserResize(win: WindowState, event: PointerEvent) {
    if (event.button !== 0 || !isResizeCornerPress(win, event)) return;

    win.stopResizeWatch?.();
    win.isUserResizing = true;
    const owner = win.element.ownerDocument;
    const ownerView = owner.defaultView;
    const finish = () => {
      owner.removeEventListener("pointerup", finish);
      owner.removeEventListener("pointercancel", finish);
      owner.removeEventListener("mouseup", finish);
      ownerView?.removeEventListener("blur", finish);
      win.isUserResizing = false;
      win.stopResizeWatch = null;
      if (!win.destroyed && !isDestroyed) clampRecord(win);
    };
    win.stopResizeWatch = finish;
    owner.addEventListener("pointerup", finish);
    owner.addEventListener("pointercancel", finish);
    owner.addEventListener("mouseup", finish);
    ownerView?.addEventListener("blur", finish);
  }

  function isResizeCornerPress(win: WindowState, event: PointerEvent): boolean {
    const rect = win.element.getBoundingClientRect();

    return (
      !win.docked
      && rect.width > 0
      && event.clientX > rect.right - RESIZE_CORNER_PX
      && event.clientY > rect.bottom - RESIZE_CORNER_PX
    );
  }

  // The resize corner and scrollbars belong to the browser, so a press there never starts a drag.
  function isBrowserControlPress(win: WindowState, event: PointerEvent): boolean {
    const rect = win.element.getBoundingClientRect();
    if (rect.width === 0) return false;

    const inCorner = isResizeCornerPress(win, event);
    const { clientWidth, clientHeight } = win.element;
    const onScrollbar =
      clientWidth > 0
      && (event.clientX > rect.left + clientWidth || event.clientY > rect.top + clientHeight);

    return inCorner || onScrollbar;
  }

  // Every layout read of the drag happens here once, so moves only write styles.
  function beginDrag(win: WindowState, event: PointerEvent): DragState {
    const rect = win.element.getBoundingClientRect();
    const width = win.element.offsetWidth || rect.width || FALLBACK_WIDTH_PX;
    const height = win.element.offsetHeight || rect.height || FALLBACK_HEIGHT_PX;
    const order = dockedOrder();
    const originIndex = order.indexOf(win);
    const others = order.filter((card) => card !== win);
    const rowShift = (win.docked ? height : dockedHeight(win)) + DOCK_GAP_PX;

    // Cards after the dragged one rise into its space once it lifts, so slots use that layout.
    const slots = others.map((card, index) => {
      const box = card.element.getBoundingClientRect();
      const rise = originIndex >= 0 && index >= originIndex ? rowShift : 0;

      return { top: box.top - rise, bottom: box.bottom - rise };
    });

    return {
      win,
      wasDocked: win.docked,
      others,
      originIndex,
      slots,
      rowShift,
      scrollStart: dockBox.scrollTop,
      scrollShift: 0,
      zoneRight: dockZoneRight(),
      bounds: freeBounds(width, height),
      width: rect.width || width,
      grabX: event.clientX - (win.docked ? rect.left : win.left),
      grabY: event.clientY - (win.docked ? rect.top : win.top),
      startX: event.clientX,
      startY: event.clientY,
      startLeft: win.left,
      startTop: win.top,
      lastX: event.clientX,
      lastY: event.clientY,
      gap: null,
      frame: null,
      slideFrame: null,
      isLifted: false,
      isSliding: false,
      isFinished: false,
    };
  }

  // A floating card docks at the fixed width and default scale, so the gap reserves that height.
  function dockedHeight(win: WindowState): number {
    const preview = win.element.cloneNode(true) as HTMLElement;
    preview.classList.add("marker-docked");
    preview.style.cssText = "visibility: hidden; --marker-scale: 1";
    hostBox.append(preview);
    const height = preview.offsetHeight || FALLBACK_HEIGHT_PX;
    preview.remove();

    return height;
  }

  // The left strip under the toolbar takes drops, even while the dock hides empty.
  function dockZoneRight(): number {
    try {
      const rect = windows.some((win) => win.docked) ? dockBox.getBoundingClientRect?.() : null;
      if (rect && rect.width > 0) return rect.right + DOCK_GAP_PX * DOCK_EDGE_GRACE_MULTIPLE;
    } catch {
      // A test double without geometry still takes the left strip as the dock.
    }

    return DOCK_DROP_ZONE_PX;
  }

  // The dragged card never moves in the DOM, so a docked one lifts out of the flow in place.
  function liftCard(drag: DragState) {
    const { win } = drag;
    drag.isLifted = true;
    win.element.classList.add("marker-lifted");

    if (drag.wasDocked) {
      win.element.style.width = `${drag.width}px`;
      dockBox.classList.add("marker-dock-lifting");
      bringToFront(win);
      // The cards below hold their place for one frame, so closing the gap can animate.
      setGap(drag, drag.originIndex);
      // Lifting shortens the dock, so the browser may have scrolled it back.
      drag.scrollShift = dockBox.scrollTop - drag.scrollStart;
    }

    drag.slideFrame = requestFrame(() => {
      drag.slideFrame = null;
      dockBox.classList.add("marker-dock-sliding");
      drag.isSliding = true;
      updateGap(drag);
    });
  }

  function endLift(drag: DragState) {
    const { win } = drag;
    if (drag.frame !== null) cancelFrame(drag.frame);
    if (drag.slideFrame !== null) cancelFrame(drag.slideFrame);
    drag.frame = null;
    drag.slideFrame = null;

    dockBox.classList.remove("marker-dock-sliding", "marker-dock-lifting");
    setGap(drag, null);
    win.element.classList.remove("marker-lifted");

    if (drag.isLifted && drag.wasDocked) {
      win.element.style.left = "";
      win.element.style.top = "";
      win.element.style.width = "";
    }
  }

  function placeCard(drag: DragState) {
    const { win } = drag;
    const next = clampToBounds(drag.bounds, drag.lastX - drag.grabX, drag.lastY - drag.grabY);
    win.left = next.left;
    win.top = next.top;
    win.element.style.left = `${win.left}px`;
    win.element.style.top = `${win.top}px`;
  }

  // The dock slot under the pointer, or null over the free map.
  function gapAt(drag: DragState): number | null {
    if (drag.lastX > drag.zoneRight) return null;

    return insertionIndex(drag.slots, drag.lastY + drag.scrollShift);
  }

  function updateGap(drag: DragState) {
    const gap = gapAt(drag);
    if (gap !== drag.gap) setGap(drag, gap);
  }

  // Cards from the gap down slide aside by transform, so no layout is read or changed.
  function setGap(drag: DragState, gap: number | null) {
    drag.gap = gap;
    // Slid cards leave the dock's layout, so padding keeps the last one inside its scroll range.
    dockBox.style.paddingBottom = gap === null ? "" : `${drag.rowShift}px`;

    drag.others.forEach((card, index) => {
      const slides = gap !== null && index >= gap;
      card.element.style.transform = slides ? `translateY(${drag.rowShift}px)` : "";
    });
  }

  // The card settles from where it was released, so a drop reads as a move and not a jump.
  function glideFrom(win: WindowState, from: { left: number; top: number }) {
    const to = win.element.getBoundingClientRect();
    const offsetX = from.left - to.left;
    const offsetY = from.top - to.top;
    if (offsetX === 0 && offsetY === 0) return;
    if (prefersReducedMotion()) return;

    let frame: number | null = null;
    // Docking cancels the card's width and height transitions, which must not end the glide.
    const onEnd = (event: Event) => {
      if (event.target === win.element && (event as TransitionEvent).propertyName === "transform") {
        finish();
      }
    };
    const finish = () => {
      if (frame !== null) cancelFrame(frame);
      win.element.classList.remove("marker-glide");
      win.element.style.transform = "";
      win.element.removeEventListener("transitionend", onEnd);
      win.element.removeEventListener("transitioncancel", onEnd);
      win.endGlide = null;
    };

    win.endGlide = finish;
    win.element.style.transform = `translate(${offsetX}px, ${offsetY}px)`;
    frame = requestFrame(() => {
      frame = null;
      win.element.classList.add("marker-glide");
      win.element.style.transform = "";
      win.element.addEventListener("transitionend", onEnd);
      win.element.addEventListener("transitioncancel", onEnd);
    });
  }

  function requestFrame(callback: () => void): number {
    if (!view) {
      callback();
      return 0;
    }

    return view.requestAnimationFrame(callback);
  }

  function cancelFrame(frame: number) {
    view?.cancelAnimationFrame(frame);
  }

  // Docked cards in the order they show, so drops follow the display and not the store.
  function dockedOrder(): WindowState[] {
    const ordered: WindowState[] = [];

    for (const child of [...dockBox.children]) {
      const card = windows.find((win) => win.element === child);
      if (card && !card.destroyed && card.docked) ordered.push(card);
    }

    return ordered;
  }

  function startRename(win: WindowState) {
    if (win.renaming) return;

    win.renaming = true;
    const input = doc.createElement("input");
    input.className = "marker-rename";
    input.value = win.marker.label;
    input.setAttribute("aria-label", "Marker name");
    // The letter stays outside the input, so only the label is edited.
    const prefix = doc.createElement("span");
    prefix.textContent = `${win.marker.letter} ${TITLE_DASH}`;
    const editor = doc.createElement("span");
    editor.className = "marker-editor";
    editor.append(prefix, input);
    win.nameBox.replaceWith(editor);
    input.focus();
    input.select();

    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      win.renaming = false;
      editor.replaceWith(win.nameBox);

      if (commit) renameMarker(win, cleanLabel(input.value));
      else win.nameBox.textContent = displayName(win.marker);
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") finish(true);
      else if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }

  function removeMarker(win: WindowState) {
    const index = windows.indexOf(win);
    if (index < 0) return;

    if (selected === win) setSelected(null);
    dispatchMarkers(storeMarkers().filter((_, at) => at !== index));
  }

  function destroyRecord(win: WindowState) {
    win.destroyed = true;
    win.cancelDrag?.();
    win.endGlide?.();
    win.stopResizeWatch?.();
    win.sizeObserver?.disconnect();
    win.sizeObserver = null;
    if (selected === win) selected = null;
    try {
      win.pin?.remove();
    } catch {
      // A failed pin must not block the window's teardown.
    }
    win.element.remove();
  }

  function clampScale(value: number): number {
    if (!Number.isFinite(value)) return 1;
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
  }
}

/** The free map area a floating window's top left corner stays inside. */
interface FreeBounds {
  minLeft: number;
  maxLeft: number;
  minTop: number;
  maxTop: number;
}

/** What one card drag measured at its start and where it stands now. */
interface DragState {
  win: WindowState;
  wasDocked: boolean;
  /** The other docked cards in display order, with their slots as they sit once the card lifts. */
  others: WindowState[];
  slots: { top: number; bottom: number }[];
  originIndex: number;
  /** How far cards below a gap slide, the card's docked height plus the dock gap. */
  rowShift: number;
  /** The dock's scroll offset at the start, and how far it has moved since. */
  scrollStart: number;
  scrollShift: number;
  zoneRight: number;
  bounds: FreeBounds;
  width: number;
  grabX: number;
  grabY: number;
  startX: number;
  startY: number;
  startLeft: number;
  startTop: number;
  lastX: number;
  lastY: number;
  gap: number | null;
  frame: number | null;
  slideFrame: number | null;
  isLifted: boolean;
  isSliding: boolean;
  isFinished: boolean;
}

/** One marker window with its pin, holding copies of the latest rows. */
interface WindowState {
  marker: Marker;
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
  /** The same object with hidden reads on, reused so pointer moves never allocate. */
  hiddenOptions: ReadoutOptions;
  sizeObserver: ResizeObserver | null;
  cancelDrag: (() => void) | null;
  /** Ends a drop glide in progress, leaving the card in its slot. */
  endGlide: (() => void) | null;
  /** Ends the watch for a user resize in progress, which also happens when the card goes. */
  stopResizeWatch: (() => void) | null;
  docked: boolean;
  collapsed: boolean;
  renaming: boolean;
  destroyed: boolean;
  /** True while the user drags the resize corner, the only time content size may move the card. */
  isUserResizing: boolean;
  left: number;
  top: number;
}

/** One row a card keeps for a configured layer or blend input, so a missing reading keeps its place. */
interface RowSlot extends CopiedReading {
  /** True once the row has read a value, so later gaps say No data instead of Loading. */
  hasRead: boolean;
  /** True while the current read has filled this row. */
  isFilled: boolean;
}

/** The latest reads of one view, the rows remembered from them, and the position they were read at. */
interface ViewCache {
  reads: CopiedReading[];
  key: string | null;
  /** The display version the rows were listed under. */
  rowsVersion: number;
  slots: RowSlot[];
}

function buildRecord(doc: Document, marker: Marker, onReady: () => void): WindowState {
  const element = doc.createElement("section");
  element.className = "marker-window";
  element.tabIndex = -1;

  const head = doc.createElement("header");
  head.className = "marker-head";
  const nameBox = doc.createElement("span");
  nameBox.className = "marker-name";
  nameBox.tabIndex = 0;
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
    options: { detail: "finest", onReady, reportMissing: true },
    hiddenOptions: { detail: "finest", onReady, showHidden: true, reportMissing: true },
    sizeObserver: null,
    cancelDrag: null,
    endGlide: null,
    stopResizeWatch: null,
    docked: false,
    collapsed: false,
    renaming: false,
    destroyed: false,
    isUserResizing: false,
    left: 0,
    top: 0,
  };
}

// A read that fills every slot goes by position. Fewer reads mean a blend input returned nothing,
// so they go to the slot that last showed the same title, then to a slot that never read.
// A slot without a reading, or with a Loading one, keeps its last value until data arrives.
function mergeReads(entry: ViewCache, count: number) {
  for (const slot of entry.slots) slot.isFilled = false;

  const isPositional = count === entry.slots.length;
  for (const [index, read] of entry.reads.slice(0, count).entries()) {
    let slot = isPositional ? entry.slots[index] : undefined;
    slot ??= entry.slots.find(
      (slot) => !slot.isFilled && slot.hasRead && slot.title === read.title,
    );
    slot ??= entry.slots.find((slot) => !slot.isFilled && !slot.hasRead);
    if (!slot) {
      slot = placeholderSlot(null);
      entry.slots.push(slot);
    }
    slot.isFilled = true;
    if (read.text === LOADING_TEXT && slot.hasRead && slot.text !== LOADING_TEXT) continue;

    slot.title = read.title;
    slot.text = read.text;
    slot.unit = read.unit;
    slot.sourceNote = read.sourceNote;
    slot.hasRead = true;
  }
}

// A blend lists one row per input, and any other readable view lists one.
function configuredSlots(view: LayerView): number {
  const inputIds = (view as { inputIds?: readonly string[] }).inputIds;
  if (inputIds) return inputIds.length;

  return isReadable(view) ? 1 : 0;
}

function placeholderSlot(view: LayerView | null): RowSlot {
  const title = view?.parts[0]?.label ?? "Layer";

  return { title, text: LOADING_TEXT, unit: "", sourceNote: null, hasRead: false, isFilled: false };
}

function isReadable(view: LayerView): boolean {
  return (
    typeof view.readout === "function" || typeof (view as Partial<LensRows>).readouts === "function"
  );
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

function displayName(marker: Marker): string {
  return marker.label === "" ? marker.letter : `${marker.letter} ${TITLE_DASH} ${marker.label}`;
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
  return (
    first.letter === second.letter
    && first.lat === second.lat
    && first.lng === second.lng
    && first.label === second.label
  );
}

function roundCoordinate(value: number): number {
  const rounded = Number(value.toFixed(COORDINATE_DECIMALS));

  return rounded === 0 ? 0 : rounded;
}

function isInBbox(lat: number, lng: number, bbox: Bbox): boolean {
  const [west, south, east, north] = bbox;

  return lat >= south && lat <= north && lng >= west && lng <= east;
}

function clampToBounds(bounds: FreeBounds, left: number, top: number) {
  return {
    left: Math.min(Math.max(bounds.minLeft, left), bounds.maxLeft),
    top: Math.min(Math.max(bounds.minTop, top), bounds.maxTop),
  };
}

function formatCoordinate(value: number) {
  return value.toFixed(COORDINATE_DECIMALS);
}
