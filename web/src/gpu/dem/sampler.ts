/** Reads single heights from DEM tiles that a worker of its own decodes, keeping a few of them. */
import { mercatorY } from "../../render/tile-viewport";
import { DEM_TILE_SIZE_PX } from "./decode";
import type { DemWorkerPort } from "./pool";
import { createDemWorker } from "./pool-registry";
import type { DemWorkerResponse } from "./worker";

/**
 * How many decoded tiles the sampler keeps, about 1 MB each. Ten marker tiles at the finest
 * zoom plus the Inspect tile share one sampler, so the cap clears eleven concurrent tiles.
 */
export const SAMPLER_TILE_LIMIT = 12;

// Keeps a position on the southern world edge inside the last tile row.
const EDGE_MARGIN_TILES = 1e-9;

export interface DemSamplerOptions {
  /** A url template with `{z}`, `{x}` and `{y}`. */
  tileUrl: string;
  /** Called when a requested tile has arrived or failed, so the caller reads again. */
  onArrive: () => void;
  /** Starts the worker on the first read, and stands in for the real one in tests. */
  createWorker?: () => DemWorkerPort;
}

/**
 * Looks up the height at a position. The pool drops its heights after the GPU upload, so the
 * sampler fetches the tiles it reads again, which the browser usually answers from its HTTP cache.
 */
export class DemSampler {
  private readonly options: DemSamplerOptions;
  // Least recently read first. A null tile is one the server does not have or could not deliver.
  private readonly tiles = new Map<string, Float32Array | null>();
  // Oldest request first, so the one dropped for a newer request is the first entry.
  private readonly loading = new Map<number, string>();
  private worker: DemWorkerPort | null = null;
  private nextId = 0;

  constructor(options: DemSamplerOptions) {
    this.options = options;
  }

  /**
   * The height in metres at a longitude and latitude from the tile of one zoom, NaN where the
   * tile has no data, or null while the tile loads. A null starts the load once and `onArrive`
   * follows when the tile is there.
   */
  sample(zoom: number, lng: number, lat: number): number | null {
    const tilesPerSide = 2 ** zoom;
    const worldX = (((lng + 180) / 360) * tilesPerSide) % tilesPerSide;
    const x = worldX < 0 ? worldX + tilesPerSide : worldX;
    const y = Math.min(
      Math.max(mercatorY(lat) * tilesPerSide, 0),
      tilesPerSide - EDGE_MARGIN_TILES,
    );
    const tileX = Math.floor(x);
    const tileY = Math.floor(y);

    const heights = this.tileAt(zoom, tileX, tileY);
    if (heights === undefined) return null;
    if (heights === null) return Number.NaN;

    const column = Math.floor((x - tileX) * DEM_TILE_SIZE_PX);
    const row = Math.floor((y - tileY) * DEM_TILE_SIZE_PX);

    return heights[row * DEM_TILE_SIZE_PX + column];
  }

  /** Stop the worker and forget every tile. */
  destroy(): void {
    this.worker?.terminate();
    this.worker = null;
    this.tiles.clear();
    this.loading.clear();
  }

  private tileAt(zoom: number, x: number, y: number): Float32Array | null | undefined {
    const key = `${zoom}/${x}/${y}`;
    const heights = this.tiles.get(key);

    if (heights !== undefined) {
      this.tiles.delete(key);
      this.tiles.set(key, heights);
      return heights;
    }

    if (!this.isLoading(key)) this.load(key, zoom, x, y);

    return undefined;
  }

  private isLoading(key: string): boolean {
    for (const loadingKey of this.loading.values()) {
      if (loadingKey === key) return true;
    }

    return false;
  }

  private load(key: string, zoom: number, x: number, y: number): void {
    const worker = this.startedWorker();

    if (this.loading.size >= SAMPLER_TILE_LIMIT) {
      const [oldest] = this.loading.keys();
      this.loading.delete(oldest);
      worker.post({ type: "cancel", id: oldest });
    }

    const url = this.options.tileUrl
      .replace("{z}", String(zoom))
      .replace("{x}", String(x))
      .replace("{y}", String(y));
    const id = this.nextId++;
    this.loading.set(id, key);
    worker.post({ type: "load", id, url });
  }

  private startedWorker(): DemWorkerPort {
    if (this.worker) return this.worker;

    const worker = (this.options.createWorker ?? createDemWorker)();
    worker.onResponse((response) => this.handleResponse(response));
    this.worker = worker;

    return worker;
  }

  private handleResponse(response: DemWorkerResponse): void {
    const key = this.loading.get(response.id);
    if (key === undefined) return;

    this.loading.delete(response.id);
    this.keep(key, response.kind === "tile" ? response.heights : null);
    this.options.onArrive();
  }

  private keep(key: string, heights: Float32Array | null): void {
    this.tiles.set(key, heights);

    for (const oldest of this.tiles.keys()) {
      if (this.tiles.size <= SAMPLER_TILE_LIMIT) break;
      this.tiles.delete(oldest);
    }
  }
}
