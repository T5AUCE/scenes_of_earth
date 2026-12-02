/** Shared scene preload types and the opener for loading tiles ahead of the camera. */
import type { Map as MapLibreMap } from "maplibre-gl";

import type { TileLayerKey } from "../dev-stats";
import type { DwellViewport } from "../render/tile-viewport";
import { TileWarmer } from "./tile-warmer";

/** One unit of preload work, such as a tile download or a contour trace. */
export interface PreloadTask {
  /** Deduplicates the task by its key, which is the tile URL for a download. */
  key: string;
  /** The tile zoom this task serves. */
  zoom?: number;
  /** Do the work and resolve with the downloaded body, or nothing when it lives elsewhere. */
  run(abort: AbortController): Promise<Blob | undefined>;
  /** Task keys that must already be loaded before this task may launch. */
  needs?: string[];
}

/** A pluggable kind of preload, such as the DEM pyramid, the basemap, or the contour traces. */
export interface PreloadSource {
  id: string;
  /** The dev readout layer that credits this source's requests made ahead of the camera. */
  layer: TileLayerKey;
  /** Tasks running at once, which keeps preload from crowding visible requests. */
  lanes: number;
  /** Another source whose tasks must finish before this one starts. */
  after?: string;
  /** The tasks for a scene fitted at this zoom, in priority order. */
  tasks(fittedZoom: number): PreloadTask[];
  /** Tasks for the viewport after the camera stops, bounded so pans never flood the network. */
  dwell?(viewport: DwellViewport, fittedZoom: number, currentZoom: number): PreloadTask[];
  /** Stops work outside the preload queue when this source is removed or preloading ends. */
  close?(): void;
}

/** The map surface used to schedule loading after the camera stops. */
export type PreloadMap = Pick<MapLibreMap, "on" | "off">;

/** The open scene's preload, which fills the browser HTTP cache ahead of the camera. */
export type ScenePreloader = TileWarmer;

let current: ScenePreloader | null = null;

/** Start the preload for a scene that is opening, closing the previous one. */
export function openScenePreload(map: PreloadMap): ScenePreloader {
  closeScenePreload();
  current = new TileWarmer(map);

  return current;
}

/** The preload of the open scene, which its layers register their sources with. */
export function currentScenePreload(): ScenePreloader | null {
  return current;
}

/** Abort the open scene's preload and free what it holds. */
export function closeScenePreload(): void {
  current?.destroy();
  current = null;
}
