/** Preload the DEM pyramid and basemap sources for one scene. */
import { CONTOUR_OVERZOOM, warmTilesForZoom, type WarmTile } from "../contour-ladder";
import { demPoolHas } from "../gpu/dem/pool-registry";
import {
  BASEMAP_SOURCE_ID,
  DWELL_ANCESTOR_TILES_PER_LEVEL,
  DWELL_CHILD_TILES,
  DWELL_GRANDCHILD_TILES,
  DWELL_REQUEST_CAP,
  basemapDescriptor,
  clipViewportToBbox,
  dwellWarmTiles,
  inverseMercatorY,
  mercatorY,
  scenePyramidTiles,
  tileInScene,
  type BasemapDescriptor,
  type DwellViewport,
} from "../render/tile-viewport";
import type { Bbox } from "../types";
import type { PreloadSource, PreloadTask } from "./tile-prefetch";

// Tile budgets are global, so a big scene gets coarser levels instead of more downloads.
export const DEM_PRELOAD_TILES = 96;
export const BASEMAP_PRELOAD_TILES = 150;
/** The deepest basemap zoom preload fetches. Deeper detail still streams while zooming. */
export const BASEMAP_PRELOAD_MAX_ZOOM = 12;
/** How many zoom levels above the resting zoom the basemap keeps loaded for zooming out. */
export const BASEMAP_ANCESTOR_LEVELS = 3;

const BASEMAP_ANCESTOR_TIMEOUT_MS = 5 * 1000;
const BASEMAP_TILE_EVENTS = ["sourcedata", "sourcedataabort", "error"];

export const DEM_PRELOAD_LANES = 3;
// OpenFreeMap asks for at most four parallel requests.
export const BASEMAP_PRELOAD_LANES = 3;

export const DEM_PRELOAD_ID = "dem";
export const BASEMAP_PRELOAD_ID = "basemap";

type BasemapMap = Parameters<typeof basemapDescriptor>[0];

/** The parts of MapLibre's tile manager for the basemap source that ancestor loading calls. */
interface BasemapTileManager {
  getIds?: () => string[];
  getTileByID?: (id: string) => { tileID?: BasemapTileId } | undefined;
  _addTile?: (tileID: BasemapTileId) => BasemapTile | null | undefined;
  _removeTile?: (id: number) => void;
}

interface BasemapTileId {
  key?: number;
  overscaledZ: number;
  wrap?: number;
  canonical?: WarmTile & { z: number };
  scaledTo?: (zoom: number) => BasemapTileId | undefined;
}

interface BasemapTile {
  state?: string;
}

interface BasemapTileEvent {
  tile?: unknown;
}

/** A coarser tile together with the id the tile manager needs to load it. */
interface AncestorEntry {
  tile: WarmTile;
  tileId: BasemapTileId;
}

type DownloadTile = (tile: WarmTile, signal: AbortSignal) => Promise<unknown>;

/** What the DEM source needs to list and download a scene's elevation tiles. */
export interface DemPreloadOptions {
  template: string;
  maxzoom: number;
  bbox: Bbox;
}

/** Preload elevation tiles for the GPU layers and contour labels around the fitted zoom. */
export function demPreloadSource(options: DemPreloadOptions): PreloadSource {
  return {
    id: DEM_PRELOAD_ID,
    layer: "terrain",
    lanes: DEM_PRELOAD_LANES,
    tasks: (fittedZoom) => {
      return demPlanTiles(options.bbox, options.maxzoom, fittedZoom)
        .filter((tile) => !isPooledTile(options.template, tile))
        .map((tile) => demTask(options, tile));
    },
    dwell: (viewport, fittedZoom, currentZoom) => {
      return dwellTilesForBbox(viewport, options.bbox, fittedZoom, currentZoom)
        .filter((tile) => tile.z <= options.maxzoom)
        .filter((tile) => !isPooledTile(options.template, tile))
        .map((tile) => demTask(options, tile));
    },
  };
}

/** Whether the GPU pool holds a DEM tile or fetches it, so the warmer skips the URL. */
function isPooledTile(template: string, tile: WarmTile): boolean {
  return demPoolHas(template, tile);
}

/** Vector basemap tiles from the fitted zoom to about z12, with the coarser levels kept loaded. */
export function basemapPreloadSource(map: BasemapMap, bbox: Bbox): PreloadSource {
  const loader = new BasemapAncestorLoader(map);

  return {
    id: BASEMAP_PRELOAD_ID,
    layer: "basemap",
    lanes: BASEMAP_PRELOAD_LANES,
    tasks(fittedZoom) {
      const basemap = basemapDescriptor(map);
      if (!basemap) return [];

      const firstZoom = Math.min(Math.floor(fittedZoom), basemap.maxzoom, BASEMAP_PRELOAD_MAX_ZOOM);

      return toBasemapTasks(
        basemap,
        scenePyramidTiles(bbox, firstZoom, BASEMAP_PRELOAD_MAX_ZOOM, BASEMAP_PRELOAD_TILES),
      );
    },
    dwell(viewport, fittedZoom, currentZoom) {
      const basemap = basemapDescriptor(map);
      if (!basemap) return [];

      const loadable = loader.find(ancestorTilesForBbox(viewport, bbox, currentZoom));
      const loaded = new Set(loadable.map(({ tile }) => tileUrl(basemap.template, tile)));
      const downloads = toBasemapTasks(
        basemap,
        basemapDwellTiles(viewport, bbox, fittedZoom, currentZoom),
      ).filter((task) => !loaded.has(task.key));
      if (loadable.length === 0) return downloads;

      const download: DownloadTile = (tile, signal) => {
        return downloadBlob(tileUrl(basemap.template, tile), signal);
      };

      return [loader.start(loadable, download), ...downloads];
    },
    close: () => loader.stop(),
  };
}

/** Fill a tile template with slippy-map coordinates, keyed by URL rather than scene. */
export function tileUrl(template: string, tile: WarmTile): string {
  return template
    .replace("{z}", String(tile.z))
    .replace("{x}", String(tile.x))
    .replace("{y}", String(tile.y));
}

/** Plan whole DEM levels to warm the HTTP cache before GPU decoding needs them. */
function demPlanTiles(bbox: Bbox, maxzoom: number, fittedZoom: number): WarmTile[] {
  // Contour labels trace tiles one zoom coarser, so preload includes that level.
  const firstZoom = Math.min(Math.floor(fittedZoom) - CONTOUR_OVERZOOM, maxzoom);
  const tiles = scenePyramidTiles(bbox, firstZoom, maxzoom, DEM_PRELOAD_TILES);
  return keepWholeLevels(tiles, DEM_PRELOAD_TILES);
}

/**
 * Keep whole levels from the coarsest zoom while each level still fits the tile budget. A
 * level that would overflow is left out entirely, because a partial deeper level would only
 * help the middle of the scene.
 */
function keepWholeLevels(tiles: WarmTile[], maxTiles: number): WarmTile[] {
  const levels = new Map<number, WarmTile[]>();

  for (const tile of tiles) {
    const level = levels.get(tile.z) ?? [];
    level.push(tile);
    levels.set(tile.z, level);
  }

  const kept: WarmTile[] = [];

  for (const zoom of [...levels.keys()].sort((first, second) => first - second)) {
    const level = levels.get(zoom)!;
    if (kept.length + level.length > maxTiles) break;

    kept.push(...level);
  }

  return kept;
}

function dwellTilesForBbox(
  viewport: DwellViewport,
  bbox: Bbox,
  fittedZoom: number,
  currentZoom: number,
): WarmTile[] {
  const clipped = clipViewportToBbox(viewport, bbox);
  if (clipped === null) return [];

  return dwellWarmTiles(clipped, fittedZoom, currentZoom).filter((tile) => tileInScene(tile, bbox));
}

/**
 * The basemap dwell downloads with widened ancestor levels, so the download fallback covers
 * a zoom-out when the tile manager cannot load. Levels below the prepared ancestors and the
 * child levels keep the resting viewport, and the shared cap still truncates children first.
 */
function basemapDwellTiles(
  viewport: DwellViewport,
  bbox: Bbox,
  fittedZoom: number,
  currentZoom: number,
): WarmTile[] {
  const clipped = clipViewportToBbox(viewport, bbox);
  if (clipped === null) return [];

  const current = Math.floor(currentZoom);
  const first = Math.max(0, Math.floor(fittedZoom));
  const warmed: WarmTile[] = [];
  const collect = (zoom: number, limit: number, shouldWiden: boolean): void => {
    const bounds = shouldWiden
      ? clipWidenedViewportToBbox(widenedViewport(viewport, currentZoom, zoom), bbox)
      : clipped;
    if (!bounds) return;

    warmed.push(
      ...warmTilesForZoom(bounds.west, bounds.south, bounds.east, bounds.north, zoom, limit),
    );
  };

  for (let zoom = first; zoom < current; zoom += 1) {
    collect(zoom, DWELL_ANCESTOR_TILES_PER_LEVEL, zoom >= current - BASEMAP_ANCESTOR_LEVELS);
  }

  collect(current + 1, DWELL_CHILD_TILES, false);
  collect(current + 2, DWELL_GRANDCHILD_TILES, false);

  return warmed.slice(0, DWELL_REQUEST_CAP).filter((tile) => tileInScene(tile, bbox));
}

/**
 * The viewport a lower zoom exposes, so a zoom-out finds those tiles already parsed. The
 * span grows by one doubling per level around the centre in Mercator space, matching how
 * the map itself stretches the view, and unwrapped longitudes keep antimeridian scenes whole.
 */
function widenedViewport(
  viewport: DwellViewport,
  currentZoom: number,
  targetZoom: number,
): DwellViewport {
  const scale = 2 ** (currentZoom - targetZoom);
  const span =
    viewport.east >= viewport.west
      ? viewport.east - viewport.west
      : viewport.east - viewport.west + 360;
  const centreLng =
    viewport.east >= viewport.west
      ? (viewport.west + viewport.east) / 2
      : (viewport.west + viewport.east + 360) / 2;
  const halfSpan = (span / 2) * scale;
  const centreY = (mercatorY(viewport.south) + mercatorY(viewport.north)) / 2;
  const halfHeight = ((mercatorY(viewport.south) - mercatorY(viewport.north)) / 2) * scale;

  return {
    west: centreLng - halfSpan,
    east: centreLng + halfSpan,
    south: inverseMercatorY(centreY + halfHeight),
    north: inverseMercatorY(centreY - halfHeight),
  };
}

/**
 * Clip a widened ancestor viewport to the scene bbox. A span of at least 360 degrees covers
 * every longitude, so the scene keeps its own interval while latitude still intersects
 * normally, because the shared helper would otherwise discard the level.
 */
function clipWidenedViewportToBbox(viewport: DwellViewport, bbox: Bbox): DwellViewport | null {
  const span =
    viewport.east >= viewport.west
      ? viewport.east - viewport.west
      : viewport.east - viewport.west + 360;
  if (span < 360) return clipViewportToBbox(viewport, bbox);

  const south = Math.max(viewport.south, bbox[1]);
  const north = Math.min(viewport.north, bbox[3]);
  if (south > north) return null;

  return { west: bbox[0], east: bbox[2], south, north };
}

function ancestorLevels(currentZoom: number): number[] {
  const current = Math.floor(currentZoom);
  const levels: number[] = [];

  for (let zoom = current - 1; zoom >= Math.max(0, current - BASEMAP_ANCESTOR_LEVELS); zoom -= 1) {
    levels.push(zoom);
  }

  return levels;
}

function ancestorTilesForBbox(
  viewport: DwellViewport,
  bbox: Bbox,
  currentZoom: number,
): WarmTile[] {
  if (clipViewportToBbox(viewport, bbox) === null) return [];

  return ancestorLevels(currentZoom)
    .flatMap((zoom) => {
      const clipped = clipWidenedViewportToBbox(widenedViewport(viewport, currentZoom, zoom), bbox);
      if (clipped === null) return [];

      return warmTilesForZoom(
        clipped.west,
        clipped.south,
        clipped.east,
        clipped.north,
        zoom,
        DWELL_ANCESTOR_TILES_PER_LEVEL,
      );
    })
    .filter((tile) => tileInScene(tile, bbox));
}

function toBasemapTasks(basemap: BasemapDescriptor, tiles: WarmTile[]): PreloadTask[] {
  const lastZoom = Math.min(basemap.maxzoom, BASEMAP_PRELOAD_MAX_ZOOM);
  return tiles
    .filter((tile) => tile.z <= lastZoom)
    .map((tile) => downloadTask(tileUrl(basemap.template, tile), tile.z));
}

function demTask(options: DemPreloadOptions, tile: WarmTile): PreloadTask {
  const url = tileUrl(options.template, tile);
  return {
    key: url,
    zoom: tile.z,
    run: (abort) => {
      return isPooledTile(options.template, tile)
        ? Promise.resolve(undefined)
        : downloadBlob(url, abort.signal);
    },
  };
}

function downloadTask(url: string, zoom: number): PreloadTask {
  return { key: url, zoom, run: (abort) => downloadBlob(url, abort.signal) };
}

/** Loads the coarser basemap tiles into the map's own tile cache one at a time, so a zoom out finds them parsed. */
class BasemapAncestorLoader {
  private runCount = 0;
  private current: AbortController | null = null;

  constructor(private readonly map: BasemapMap) {}

  /** The tiles the map's tile manager can load itself, which leaves the rest to ordinary downloads. */
  find(tiles: WarmTile[]): AncestorEntry[] {
    try {
      const manager = basemapTileManager(this.map);
      if (!manager?._addTile) return [];

      const shown = shownTileIds(manager);
      const builder = borrowTileIdBuilder(shown);

      return tiles.flatMap((tile) => {
        const tileId = liveAncestorId(shown, tile) ?? builtTileId(builder, tile);
        return tileId ? [{ tile, tileId }] : [];
      });
    } catch {
      return [];
    }
  }

  /**
   * Starts loading the entries now and replaces an earlier run. The warmer runs entry downloads
   * before dwell tasks, so waiting for a launch would leave the load behind the whole entry backlog.
   * The returned task only lets the warmer's abort stop the run.
   */
  start(entries: AncestorEntry[], download: DownloadTile): PreloadTask {
    this.runCount += 1;
    this.stop();

    const own = new AbortController();
    this.current = own;

    const loading = this.loadInOrder(entries, own.signal, download);

    // Each dwell needs a new key because a finished key would be skipped as already warmed.
    return {
      key: `${BASEMAP_PRELOAD_ID}-ancestors-${this.runCount}`,
      run: (abort) => {
        abort.signal.addEventListener("abort", () => own.abort(), { once: true });
        return loading;
      },
    };
  }

  stop(): void {
    this.current?.abort();
    this.current = null;
  }

  private async loadInOrder(
    entries: AncestorEntry[],
    signal: AbortSignal,
    download: DownloadTile,
  ): Promise<undefined> {
    const moved = new AbortController();
    const stop = AbortSignal.any([signal, moved.signal]);
    const events = mapEvents(this.map);
    const onMoveStart = (): void => moved.abort();

    events.on("movestart", onMoveStart);

    try {
      for (const entry of entries) {
        if (stop.aborted) return;

        await this.loadTile(entry, stop, download);
      }
    } finally {
      events.off("movestart", onMoveStart);
    }
  }

  private async loadTile(
    { tile, tileId }: AncestorEntry,
    stop: AbortSignal,
    download: DownloadTile,
  ): Promise<void> {
    let manager: BasemapTileManager;
    let loading: BasemapTile | null | undefined;
    let isOwned: boolean;

    try {
      manager = basemapTileManager(this.map)!;
      isOwned = manager.getTileByID!(String(tileId.key)) === undefined;
      loading = manager._addTile!(tileId);
    } catch {
      await download(tile, stop).catch(() => undefined);
      return;
    }

    if (loading?.state !== "loading") return;

    await waitForTileEvent(this.map, loading, stop);

    // A tile still loading was cancelled or timed out, and only a tile added here is ours to drop.
    if (isOwned && loading.state === "loading") releaseTile(manager, tileId);
  }
}

// Older MapLibre versions call the manager map a source cache.
function basemapTileManager(map: BasemapMap): BasemapTileManager | null {
  const style = (map as { style?: Record<string, Record<string, BasemapTileManager> | undefined> })
    .style;

  return (
    style?.tileManagers?.[BASEMAP_SOURCE_ID] ?? style?.sourceCaches?.[BASEMAP_SOURCE_ID] ?? null
  );
}

/** The tile ids the map currently shows, so neighbours can still borrow their constructor. */
function shownTileIds(manager: BasemapTileManager): BasemapTileId[] {
  const shown: BasemapTileId[] = [];

  for (const id of manager.getIds?.() ?? []) {
    const tileId = manager.getTileByID?.(id)?.tileID;
    if (tileId) shown.push(tileId);
  }

  return shown;
}

// A tile id is first scaled down from a shown tile, because MapLibre offers no public way to make one.
function liveAncestorId(shown: BasemapTileId[], tile: WarmTile): BasemapTileId | null {
  for (const id of shown) {
    const ancestor = id.overscaledZ >= tile.z ? id.scaledTo?.(tile.z) : undefined;
    const canonical = ancestor?.canonical;

    if (canonical?.z === tile.z && canonical.x === tile.x && canonical.y === tile.y) {
      return ancestor!;
    }
  }

  return null;
}

/** A tile-id constructor borrowed from a shown tile, so neighbours without a shown descendant still load. */
type TileIdBuilder = new (
  overscaledZ: number,
  wrap: number,
  z: number,
  x: number,
  y: number,
) => BasemapTileId;

/**
 * Borrow the tile-id constructor from a shown tile. The probe rebuilds a shown id and
 * compares its key, zoom, and world copy, because a renamed private class must fall back
 * to downloads instead of sending unusable ids to the tile manager.
 */
function borrowTileIdBuilder(shown: BasemapTileId[]): TileIdBuilder | null {
  const sample = shown.find((id) => id.overscaledZ > 0 || (id.wrap ?? 0) !== 0) ?? shown[0];
  const canonical = sample?.canonical;
  if (!sample || !canonical) return null;

  try {
    const build = sample.constructor;
    if (typeof build !== "function") return null;

    const probe = new (build as TileIdBuilder)(
      sample.overscaledZ,
      sample.wrap ?? 0,
      canonical.z,
      canonical.x,
      canonical.y,
    );
    const probeCanonical = probe.canonical;

    if (
      probe.key !== sample.key
      || probe.overscaledZ !== sample.overscaledZ
      || (probe.wrap ?? 0) !== (sample.wrap ?? 0)
      || probeCanonical?.z !== canonical.z
      || probeCanonical?.x !== canonical.x
      || probeCanonical?.y !== canonical.y
    ) {
      return null;
    }

    return build as TileIdBuilder;
  } catch {
    return null;
  }
}

/**
 * Build a neighbour id directly when no shown tile covers the target. The zoom and world
 * copy are checked before accepting the id, because a failure only skips the managed
 * load while ordinary downloads still fetch the tile.
 */
function builtTileId(builder: TileIdBuilder | null, tile: WarmTile): BasemapTileId | null {
  if (!builder) return null;

  try {
    const built = new builder(tile.z, 0, tile.z, tile.x, tile.y);
    const canonical = built.canonical;

    if (
      built.overscaledZ !== tile.z
      || (built.wrap ?? 0) !== 0
      || canonical?.z !== tile.z
      || canonical?.x !== tile.x
      || canonical?.y !== tile.y
    ) {
      return null;
    }

    return built;
  } catch {
    // An unusable id only skips the managed load, because downloads still fetch the tile.
  }

  return null;
}

function releaseTile(manager: BasemapTileManager, tileId: BasemapTileId): void {
  try {
    manager._removeTile?.(tileId.key!);
  } catch {
    // The tile manager drops unused tiles on its own, so a failed release only delays that.
  }
}

function mapEvents(map: BasemapMap) {
  return map as unknown as {
    on: (type: string, listener: (event: BasemapTileEvent) => void) => void;
    off: (type: string, listener: (event: BasemapTileEvent) => void) => void;
  };
}

// The timeout frees the loader when MapLibre drops a tile without announcing it.
function waitForTileEvent(map: BasemapMap, tile: BasemapTile, stop: AbortSignal): Promise<void> {
  const events = mapEvents(map);

  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      stop.removeEventListener("abort", finish);

      for (const type of BASEMAP_TILE_EVENTS) events.off(type, onEvent);

      resolve();
    };
    const onEvent = (event: BasemapTileEvent): void => {
      if (event.tile === tile) finish();
    };
    const timer = setTimeout(finish, BASEMAP_ANCESTOR_TIMEOUT_MS);

    stop.addEventListener("abort", finish, { once: true });

    for (const type of BASEMAP_TILE_EVENTS) events.on(type, onEvent);
  });
}

// Low priority keeps these requests behind the visible ones in the browser's own queue.
async function downloadBlob(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal, priority: "low" });
  if (!response.ok) throw new Error(`Bad response: ${response.status} for ${url}`);

  return response.blob();
}
