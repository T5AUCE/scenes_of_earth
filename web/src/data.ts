import * as zarr from "zarrita";

import { mergingStore } from "./merging-store";
import type { ArrayDoc, ChunkDoc, LayerDoc } from "./types";

/** An opened piece store, as returned by openStore. */
export type Store = Awaited<ReturnType<typeof openStore>>;

type OpenedArray = Awaited<ReturnType<typeof openArray>>;

type StepSlices = ArrayLike<number> & { subarray(start: number, end: number): ArrayLike<number> };

type Encoding = Pick<ArrayDoc, "scale_factor" | "add_offset" | "fill">;

// A slice stays well under a frame while entry keeps the previous pixels responsive.
const SLICE_BUDGET_MS = 4;
// Budget checks run this often so one expensive batch cannot overrun the frame.
const DECODE_CHECK_CELLS = 4096;

// An opened array keeps the shard indexes it has read, so it is opened once per path.
const openedArrays = new WeakMap<object, Map<string, Promise<OpenedArray>>>();

/** Opens the store of one piece by its href, once per scene. */
export type OpenPiece = (href: string) => Promise<Store>;

/** One piece's reads of a span of steps, with the first step's index inside that piece. */
export interface ChunkSpan {
  href: string;
  index: number;
  count: number;
}

/** Opens a piece's Zarr v3 store; suffix ranges read a shard index without a HEAD first. */
export function openStore(href: string) {
  return bundleStore(new zarr.FetchStore(href, { useSuffixRequest: true }), href);
}

/** Wraps a fetching store so chunk reads of the same tick share requests. */
export function bundleStore(fetching: zarr.AsyncReadable, baseUrl = "") {
  return zarr.withMaybeConsolidatedMetadata(mergingStore(fetching, undefined, baseUrl), {
    format: "v3",
  });
}

/** Opens each piece's store the first time its href is asked for and shares it afterwards. */
export function createPieceOpener(open: (href: string) => Promise<Store> = openStore): OpenPiece {
  const opened = new Map<string, Promise<Store>>();

  return (href) => {
    if (!opened.has(href)) {
      const opening = open(href);
      // A failed open is dropped so the next read retries it.
      opening.catch(() => opened.delete(href));
      opened.set(href, opening);
    }

    return opened.get(href)!;
  };
}

/**
 * Splits `count` steps from `first` at the edges of the series' chunks. Each span names the chunk
 * that holds its steps and where the first of them sits in that chunk's own time axis.
 */
export function chunkSpans(chunks: readonly ChunkDoc[], first: number, count: number): ChunkSpan[] {
  const spans: ChunkSpan[] = [];
  const end = first + count;
  let step = first;

  while (step < end) {
    const chunk = chunks.find(
      (candidate) => step >= candidate.first && step < candidate.first + candidate.count,
    );
    if (!chunk) throw new Error(`Step ${step} lies in no chunk of the series`);

    const taken = Math.min(end, chunk.first + chunk.count) - step;
    spans.push({ href: chunk.href, index: chunk.offset + step - chunk.first, count: taken });
    step += taken;
  }

  return spans;
}

/** The chunk that holds one step, with the step's index inside that chunk. */
export function chunkAt(chunks: readonly ChunkDoc[], step: number): ChunkSpan {
  return chunkSpans(chunks, step, 1)[0];
}

/** Reads a selection of one array from the bundle's Zarr store. */
export async function readArray(store: Store, path: string, selection: (number | null)[]) {
  const array = await openedArray(store, path);
  const chunk = await zarr.get(array, selection);
  return chunk.data as ArrayLike<number>;
}

/** Reads consecutive steps of a time series, one array per step, in as few requests as possible. */
export async function readSteps(store: Store, path: string, first: number, count: number) {
  const array = await openedArray(store, path);
  const chunk = await zarr.get(array, [zarr.slice(first, first + count), null, null]);
  const values = chunk.data as unknown as StepSlices;
  const size = values.length / count;

  return Array.from({ length: count }, (_, offset) =>
    values.subarray(offset * size, (offset + 1) * size),
  );
}

/** Reads the layer's whole inside-the-area mask. */
export async function readMask(store: Store, layer: LayerDoc) {
  const raw = await readArray(store, layer.mask.path, [null, null]);
  const mask = new Uint8Array(raw.length);

  // A plain loop avoids the per-element callback cost of Uint8Array.from.
  for (let index = 0; index < raw.length; index++) mask[index] = raw[index] === 1 ? 1 : 0;

  return mask;
}

/** The layer's array for a role; throws when the layer has none. */
export function arrayDoc(layer: LayerDoc, role: string) {
  const doc = layer.arrays[role];
  if (!doc) throw new Error(`Layer "${layer.id}" has no "${role}" array`);

  return doc;
}

/** Applies scale factor and offset; fill values become NaN. */
export function decode(raw: ArrayLike<number>, doc: Encoding) {
  const values = new Float32Array(raw.length);
  const end = raw.length;
  for (let index = 0; index < end; index++) values[index] = decodeOne(raw[index], doc);
  return values;
}

/**
 * Decode in bounded slices so the preparing note paints while entry reads.
 * The output matches decode exactly.
 */
export async function decodeInSlices(raw: ArrayLike<number>, doc: Encoding, signal?: AbortSignal) {
  const values = new Float32Array(raw.length);
  let sliceMs = performance.now();

  for (let index = 0; index < raw.length; index++) {
    values[index] = decodeOne(raw[index], doc);

    if ((index + 1) % DECODE_CHECK_CELLS !== 0) continue;
    if (signal?.aborted) throw cancelError();
    if (performance.now() - sliceMs < SLICE_BUDGET_MS) continue;

    await yieldToBrowser(signal);
    sliceMs = performance.now();
  }

  if (signal?.aborted) throw cancelError();

  return values;
}

/** Yield to the browser so the preparing note paints and input stays responsive. */
export function yieldToBrowser(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(cancelError());

  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      done();
    }, 0);

    const onAbort = () => {
      clearTimeout(timer);
      fail(cancelError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Whether the error ends an abandoned entry, which must stay silent. */
export function isCancel(error: unknown): boolean {
  return (error as Error)?.name === "AbortError";
}

function cancelError(): Error {
  const error = new Error("Entry preparation was cancelled");
  error.name = "AbortError";
  return error;
}

function decodeOne(rawValue: number, doc: Encoding): number {
  return rawValue === doc.fill ? NaN : rawValue * doc.scale_factor + doc.add_offset;
}

function openedArray(store: Store, path: string) {
  const arrays = openedArrays.get(store) ?? new Map<string, Promise<OpenedArray>>();
  openedArrays.set(store, arrays);

  if (!arrays.has(path)) {
    const opening = openArray(store, path);
    // A failed open is dropped so it can be retried.
    opening.catch(() => arrays.delete(path));
    arrays.set(path, opening);
  }

  return arrays.get(path)!;
}

function openArray(store: Store, path: string) {
  return zarr.open.v3(zarr.root(store).resolve(path), { kind: "array" });
}
