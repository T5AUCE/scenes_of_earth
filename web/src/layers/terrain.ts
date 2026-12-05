/** Combine terrain shading with contours and adapt relief strength to colour fills. */
import type { Map as MapLibreMap } from "maplibre-gl";

import { readMask } from "../data";
import { addContourLineLayer, type ContourLineHandle } from "../gpu/dem/contour-layer";
import { DEFAULT_BLEND_WINDOW, demLevels } from "../gpu/dem/plan";
import { addReliefLayer, type ReliefHandle } from "../gpu/dem/relief-layer";
import { DemSampler } from "../gpu/dem/sampler";
import { areaCell, lazyRead } from "../layer-readout";
import { CONTOUR_COLORS, contourColor, DEFAULT_CONTOUR_COLOR } from "../render/palettes";
import type {
  LayerContext,
  LayerControl,
  LayerMenu,
  LayerReading,
  LayerView,
  Part,
  ReadoutOptions,
  TerrainStats,
  UnitsMenu,
} from "../types";
import { displayUnitFor, formatValue, isUnitFor, unitOptions } from "../units";
import {
  cappedDemMaxZoom,
  ContourLabels,
  isDem404,
  sharedDemSource,
  stripWorkerErrorPrefix,
} from "./contour-labels";
import { DEM_PRELOAD_ID, demPreloadSource } from "./scene-preload";
import { currentScenePreload } from "./tile-prefetch";

/** The visit-only relief strength range, with 2 as the default and 0 as no shading. */
export const RELIEF_STRENGTH = { min: 0, max: 5, step: 0.1, initial: 2 };

// Shade over a colour fill is eased so the colour stays readable.
const COLOUR_UNDER_FACTOR = 0.75;
// One transient or missing tile must not warn while the rest of the terrain can still draw.
const TILE_FAILURES_BEFORE_WARNING = 3;
// Heights come in whole metres on a map that draws contours, so a decimal would suggest accuracy.
const ELEVATION_DECIMALS = 0;
const LOADING_TEXT = "Loading";
const NO_DATA_TEXT = "No data";

type TileCoordinates = { z: number; x: number; y: number };

type TerrainTileEvent = {
  sourceId?: string;
  tile?: { tileID?: { canonical?: TileCoordinates } };
  error?: { name?: string; message?: string; status?: number };
};

type TerrainSourceState = { failures: number; hasLoadedTile: boolean };

/**
 * A terrain view with its relief base refit. The scene refits the pinned base once entry
 * lands, because the shading only sees the mount-time zoom while the camera still flies.
 */
export interface TerrainView extends LayerView {
  /** Refit the pinned relief base to the fitted zoom, warming its levels. */
  setBaseZoom(zoom: number): void;
}

/** What a terrain view keeps over its GPU relief and contour layers. */
type ReliefShading = {
  setStrength(strength: number): void;
  setBaseZoom(zoom: number): void;
  /** Warms up and loads the pinned tiles, then says when none are left. */
  prepare(): boolean;
  destroy(): void;
};

// Entry proceeds without the pinned tiles after this, and relief fades in as they arrive.
const GPU_ENTRY_CAP_MS = 3 * 1000;

const liveTerrainBases = new Map<ReliefShading, MapLibreMap>();

/** Terrain shading from Mapterhorn tiles and contour lines for one terrain layer. */
export function createTerrainView(context: LayerContext): TerrainView {
  const { map, layer, slots, report } = context;
  const { tiles, stats } = layer;
  if (!tiles || !stats) throw new Error("Terrain needs tile metadata and summary statistics");

  const dem = sharedDemSource(tiles);
  const id = `${layer.id}-relief`;
  const maxZoom = cappedDemMaxZoom(tiles.maxzoom);
  // The level the map fits at, which the draw refits like the shading does, so readouts match it.
  let fitLevel = demLevelOf(map.getZoom(), maxZoom);
  const areaMask = lazyRead(() =>
    context.openPiece(layer.data.href).then((opened) => readMask(opened, layer)),
  );
  const waitingReaders = new Set<() => void>();
  const sampler = new DemSampler({
    tileUrl: tiles.url,
    onArrive: () => {
      const readers = [...waitingReaders];
      waitingReaders.clear();
      for (const readRetry of readers) readRetry();
    },
  });
  let contourLines: ContourLineHandle | undefined;
  const shading: ReliefShading = gpuShading(
    addReliefLayer(
      {
        map,
        id,
        tileUrl: tiles.url,
        bbox: layer.grid.bbox,
        shift: context.shift,
        maxZoom,
        fitZoom: map.getZoom(),
        strength: RELIEF_STRENGTH.initial,
        onFail: (error) => report(error),
      },
      slots.shade,
    ),
    () => contourLines,
    addTerrainCredit(map, `${layer.id}-credit`, tiles.source.attribution, slots.shade),
    (zoom) => {
      fitLevel = demLevelOf(zoom, maxZoom);
    },
  );

  const preload = currentScenePreload();
  let contourLabels: ContourLabels | undefined;
  let stopWatchingTiles: (() => void) | undefined;

  try {
    let strengthValue = RELIEF_STRENGTH.initial;
    let isUnderColour = false;
    const applyStrength = () => {
      shading.setStrength(strengthValue * (isUnderColour ? COLOUR_UNDER_FACTOR : 1));
    };

    const strength: LayerControl = {
      label: "Relief strength",
      hint: "Change intensity using slider",
      min: RELIEF_STRENGTH.min,
      max: RELIEF_STRENGTH.max,
      step: RELIEF_STRENGTH.step,
      get value() {
        return strengthValue;
      },
      set: (value) => {
        strengthValue = value;
        applyStrength();
      },
    };

    // The GPU pool decodes the elevation tiles, so the warmer only fills the HTTP cache.
    preload?.add(
      demPreloadSource({ template: tiles.url, maxzoom: maxZoom, bbox: layer.grid.bbox }),
    );
    contourLabels = new ContourLabels(context, dem, tiles, stats as TerrainStats);

    const overlay = contourLabels;
    stopWatchingTiles = watchTerrainTiles(map, [overlay.labelSourceId], report);

    const stop = stopWatchingTiles;

    let palette = context.display?.palette ?? DEFAULT_CONTOUR_COLOR;
    let elevationUnit = displayUnitFor(layer.units, context.display?.units);
    const lineLayerId = `${layer.id}-contour-lines`;
    contourLines = addContourLineLayer(
      {
        map,
        id: lineLayerId,
        tileUrl: tiles.url,
        bbox: layer.grid.bbox,
        shift: context.shift,
        maxZoom,
        fitZoom: map.getZoom(),
        ladder: overlay.ladder,
        elevationUnit,
        color: contourColor(palette)!,
        onFail: (error) => report(error),
      },
      slots.lines,
    );

    const lines = contourLines;
    const menuUpdates = new EventTarget();
    const menu: LayerMenu = {
      title: layer.title,
      heading: "Contour colour",
      blocks: true,
      palettes: CONTOUR_COLORS.map(({ name, label, color }) => ({ name, label, colors: [color] })),
      defaultPalette: DEFAULT_CONTOUR_COLOR,
      custom: false,
      updates: menuUpdates,
      get palette() {
        return palette;
      },
      setPalette(name) {
        palette = name;
        overlay.setColor(contourColor(name)!);
        lines.setColor(contourColor(name)!);
      },
      units: createUnitsMenu(),
    };

    function createUnitsMenu(): UnitsMenu | undefined {
      const options = unitOptions(layer.units);
      if (!options) return undefined;

      return {
        options,
        defaultUnit: layer.units,
        get value() {
          return elevationUnit;
        },
        set: (unit) => {
          if (!isUnitFor(layer.units, unit) || unit === elevationUnit) return;

          elevationUnit = unit;
          overlay.setUnits(unit);
          lines.setLadder(overlay.ladder, unit);
          menuUpdates.dispatchEvent(new Event("change"));
        },
      };
    }

    const reading: LayerReading = { title: layer.title, text: "", unit: "", sourceNote: null };
    const readElevation = (
      lng: number,
      lat: number,
      options?: ReadoutOptions,
    ): LayerReading | null => {
      const cell = areaCell(layer.grid, context.shift, lng, lat, areaMask(options?.onReady));
      if (cell === null) return null;

      const zoom =
        options?.detail === "finest"
          ? maxZoom
          : demLevels(map.getZoom(), fitLevel, maxZoom, DEFAULT_BLEND_WINDOW).sharp;
      const height = sampler.sample(zoom, lng - context.shift, lat);

      if (height === null && options?.onReady) waitingReaders.add(options.onReady);
      reading.text = readingText(height, layer.units, elevationUnit);
      reading.unit = height === null || Number.isNaN(height) ? "" : elevationUnit;

      return reading;
    };
    const prepareGpu = shading.prepare;
    // The registry fills only after the terrain mounts, so a failed setup never forwards zooms.
    liveTerrainBases.set(shading, map);

    return {
      parts: [
        { id: layer.id, label: "Relief", layerIds: [id], controls: [strength] },
        withLayer(overlay.part, lineLayerId),
      ],
      options: [],
      menu,
      time: null,
      setTime: () => {},
      setColourUnder: (isUnder) => {
        isUnderColour = isUnder;
        applyStrength();
      },
      setBaseZoom: (zoom) => {
        shading.setBaseZoom(zoom);
      },
      prepareEntry: (_time, signal) => waitForPinnedTiles(map, prepareGpu, signal),
      readout: readElevation,
      legend: () => overlay.legend,
      destroy: () => {
        try {
          stop();
          preload?.remove(DEM_PRELOAD_ID);
          overlay.destroy();
        } finally {
          liveTerrainBases.delete(shading);
          waitingReaders.clear();
          sampler.destroy();
          shading.destroy();
        }
      },
    };
  } catch (error) {
    // A failed mount leaves no view to destroy, so the shading rolls back here.
    try {
      stopWatchingTiles?.();
      contourLabels?.destroy();
      preload?.remove(DEM_PRELOAD_ID);
    } finally {
      liveTerrainBases.delete(shading);
      sampler.destroy();
      shading.destroy();
    }

    throw error;
  }
}

/** The GPU relief and contour layers, which the terrain view refits and destroys together. */
function gpuShading(
  relief: ReliefHandle,
  contourLines: () => ContourLineHandle | undefined,
  removeCredit: () => void,
  onBaseZoom: (zoom: number) => void,
): ReliefShading {
  return {
    setStrength: (strength) => relief.setStrength(strength),
    setBaseZoom: (zoom) => {
      onBaseZoom(zoom);
      relief.setBaseZoom(zoom);
      contourLines()?.setBaseZoom(zoom);
    },
    prepare: () => {
      const isReliefSettled = relief.prepare();
      const isLinesSettled = contourLines()?.prepare() ?? true;

      return isReliefSettled && isLinesSettled;
    },
    destroy: () => {
      contourLines()?.destroy();
      relief.destroy();
      removeCredit();
    },
  };
}

// The level the draw fits at, which is the floor of the zoom within the tile range.
function demLevelOf(zoom: number, maxZoom: number): number {
  return Math.min(Math.max(Math.floor(zoom), 0), maxZoom);
}

function readingText(height: number | null, nativeUnits: string, displayUnit: string): string {
  if (height === null) return LOADING_TEXT;
  if (Number.isNaN(height)) return NO_DATA_TEXT;

  return formatValue(height, nativeUnits, displayUnit, ELEVATION_DECIMALS);
}

/**
 * Credit the tile provider. Custom layers have no source for the map's attribution to read,
 * so an empty layer carries the credit and returns its removal.
 */
function addTerrainCredit(
  map: MapLibreMap,
  id: string,
  attribution: string | undefined,
  beforeId: string,
): () => void {
  map.addSource(id, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
    attribution,
  });
  map.addLayer({ id, type: "line", source: id }, beforeId);

  return () => {
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
  };
}

/** A part that also switches a layer, while its own layer ids change with the unit. */
function withLayer(part: Part, layerId: string): Part {
  return {
    ...part,
    get layerIds() {
      return [layerId, ...part.layerIds];
    },
  };
}

/**
 * Refit every live terrain base on one map to the fitted zoom. Entry calls this after
 * landing and on every refit, so the mount-time zoom never pins the wrong levels.
 */
export function setTerrainBaseZoom(map: MapLibreMap, zoom: number): void {
  for (const [shading, owner] of liveTerrainBases) {
    if (owner === map) shading.setBaseZoom(zoom);
  }
}

/**
 * Pin every live terrain base on one map before the flight, so entry loads the tiles of
 * the level drawn at the fitted zoom.
 */
export function pinGpuTerrainBase(map: MapLibreMap, zoom: number): void {
  setTerrainBaseZoom(map, zoom);
}

/**
 * Step the GPU layers on every map frame until none has a tile left to load. The cap, an abort
 * or a failed step also end the wait without an error, so relief never holds up entry.
 */
function waitForPinnedTiles(
  map: MapLibreMap,
  step: () => boolean,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      map.off("render", advance);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const advance = () => {
      try {
        if (step()) finish();
      } catch (error) {
        console.warn("Terrain entry preparation failed", error);
        finish();
      }
    };
    const timer = setTimeout(finish, GPU_ENTRY_CAP_MS);
    signal?.addEventListener("abort", finish, { once: true });
    map.on("render", advance);

    if (signal?.aborted) finish();
    else advance();
  });
}

// Missing ocean tiles stay missing, so a bounded memo warns once per tile instead of every zoom.
export const MAX_MISSING_TILES = 2000;
const missingTiles = new Map<string, true>();

/** Warn after one terrain source repeatedly fails before it has loaded a tile. */
export function watchTerrainTiles(
  map: MapLibreMap,
  sourceIds: readonly string[],
  report: LayerContext["report"],
): () => void {
  const sources = new Map<string, TerrainSourceState>();

  for (const sourceId of sourceIds) {
    sources.set(sourceId, { failures: 0, hasLoadedTile: false });
  }

  let withdrawWarning: (() => void) | null = null;

  const sourceState = (sourceId: string | undefined): TerrainSourceState | undefined => {
    if (sourceId === undefined) return undefined;
    return sources.get(sourceId);
  };

  const onError = (event: object) => {
    const { sourceId, tile, error = {} } = event as TerrainTileEvent;
    const source = sourceState(sourceId);
    if (!source) return;

    if (isBenignTileError(error)) {
      warnOnceForMissingTile(sourceId, tile, error);
      return;
    }

    console.warn("Terrain tile failed", {
      source: sourceId,
      tile: tileLabel(tile),
      message: error.message,
    });
    source.failures += 1;

    if (withdrawWarning || !hasUnhealthySource(sources)) return;

    withdrawWarning = report(new Error("Terrain shading or contour tiles could not be loaded"));
  };

  const onSourceData = (event: object) => {
    const { sourceId, tile } = event as TerrainTileEvent;
    const source = sourceState(sourceId);
    if (!source || !tile) return;

    source.hasLoadedTile = true;

    if (!withdrawWarning || hasUnhealthySource(sources)) return;

    withdrawWarning();
    withdrawWarning = null;
  };

  map.on("error", onError);
  map.on("sourcedata", onSourceData);

  return () => {
    map.off("error", onError);
    map.off("sourcedata", onSourceData);
    withdrawWarning?.();
  };
}

function isBenignTileError(error: NonNullable<TerrainTileEvent["error"]>): boolean {
  if (error.name === "AbortError" || error.status === 404) return true;

  const message = stripWorkerErrorPrefix(error.message);
  return message === "aborted" || isDem404(error);
}

/** Warn once per missing tile key; aborts are routine while panning and stay silent. */
function warnOnceForMissingTile(
  sourceId: string | undefined,
  tile: TerrainTileEvent["tile"],
  error: NonNullable<TerrainTileEvent["error"]>,
): void {
  if (!isMissingTile(error)) return;

  const key = `${sourceId}:${tileLabel(tile)}`;
  if (missingTiles.has(key)) return;

  if (missingTiles.size >= MAX_MISSING_TILES) {
    const oldest = missingTiles.keys().next().value;
    if (oldest !== undefined) missingTiles.delete(oldest);
  }

  missingTiles.set(key, true);
  console.warn("Terrain tile failed", {
    source: sourceId,
    tile: tileLabel(tile),
    message: error.message,
  });
}

function isMissingTile(error: NonNullable<TerrainTileEvent["error"]>): boolean {
  return error.status === 404 || isDem404(error);
}

function hasUnhealthySource(sources: ReadonlyMap<string, TerrainSourceState>): boolean {
  return [...sources.values()].some(isUnhealthySource);
}

function isUnhealthySource(source: TerrainSourceState): boolean {
  return source.failures >= TILE_FAILURES_BEFORE_WARNING && !source.hasLoadedTile;
}

function tileLabel(tile: TerrainTileEvent["tile"]): string {
  const { z, x, y } = tile?.tileID?.canonical ?? {};
  if (z === undefined || x === undefined || y === undefined) return "unknown";

  return `${z}/${x}/${y}`;
}
