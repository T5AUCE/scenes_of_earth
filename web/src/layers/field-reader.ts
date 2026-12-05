/** Decoded step reads of a field series, routed to the chunk piece that holds each step. */
import {
  arrayDoc,
  chunkSpans,
  decodeInSlices,
  type OpenPiece,
  readArray,
  readSteps,
} from "../data";
import { fallbackNote, fallbackSourceName } from "../layer-readout";
import { createStepReader, type StepReader } from "../step-reader";
import type { ChunkDoc, LayerDoc } from "../types";

// Layers read by the blend share their cached steps with the layer's own view.
const readers = new WeakMap<OpenPiece, Map<string, StepReader>>();

// Two chunk pieces of source codes stay in memory, so a scrub across a year edge never refetches.
const MAX_SOURCE_CHUNKS = 2;

/**
 * Read decoded steps from a cache shared by every renderer of the layer. A step is read from the
 * chunk piece that holds it, and a batch of steps is split at the chunk edges.
 */
export function fieldReader(layer: LayerDoc, openPiece: OpenPiece): StepReader {
  const byLayer = readers.get(openPiece) ?? new Map<string, StepReader>();
  readers.set(openPiece, byLayer);

  const existing = byLayer.get(layer.id);
  if (existing) return existing;

  const valueArray = arrayDoc(layer, "value");
  const chunks = layer.time?.chunks;
  if (!chunks) throw new Error(`Layer "${layer.id}" lists no chunks of steps`);

  const reader = createStepReader(
    layer.grid,
    async (step) => {
      const [{ href, index }] = chunkSpans(chunks, step, 1);
      const raw = await readArray(await openPiece(href), valueArray.path, [index, null, null]);
      return decodeInSlices(raw, valueArray);
    },
    async (first, count) => {
      const reads = chunkSpans(chunks, first, count).map(async (span) =>
        readSteps(await openPiece(span.href), valueArray.path, span.index, span.count),
      );
      const decoded: Float32Array[] = [];

      for (const steps of await Promise.all(reads)) {
        for (const raw of steps) decoded.push(await decodeInSlices(raw, valueArray));
      }

      return decoded;
    },
  );
  byLayer.set(layer.id, reader);

  return reader;
}

/**
 * Read the fallback note of the shown step's cell from the source array of the chunk that holds
 * the step. The first call for a chunk starts its read and answers null until it arrives, while
 * a failed read stays null so every pointer move does not repeat it. A call that passes `onReady`
 * while its chunk loads is told once when the codes arrive. Only two chunks are kept.
 */
export function createSourceNoteReader(
  layer: LayerDoc,
  openPiece: OpenPiece,
): (step: number, cell: number, onReady?: () => void) => string | null {
  const fallbackName = fallbackSourceName(layer);
  const chunks = layer.time?.chunks;
  const source = layer.arrays?.["source"];
  if (fallbackName === null || !chunks || !source) return () => null;

  const path = source.path;
  const cached: { href: string; codes: ArrayLike<number> | null; waiting: Set<() => void> }[] = [];

  return (step, cell, onReady) => {
    const href = hrefAt(chunks, step);
    if (href === null) return null;

    const hit = cached.find((entry) => entry.href === href);
    if (hit) {
      // A hit moves to the end, so the eviction below drops the least recently used chunk.
      cached.splice(cached.indexOf(hit), 1);
      cached.push(hit);

      if (!hit.codes && onReady) hit.waiting.add(onReady);

      return noteOf(hit.codes, cell, fallbackName);
    }

    const entry = { href, codes: null as ArrayLike<number> | null, waiting: new Set<() => void>() };
    if (onReady) entry.waiting.add(onReady);
    cached.push(entry);
    if (cached.length > MAX_SOURCE_CHUNKS) cached.shift();

    void openPiece(href)
      .then((store) => readArray(store, path, [null, null]))
      .then((codes) => {
        entry.codes = codes;
        const callbacks = [...entry.waiting];
        entry.waiting.clear();
        for (const callback of callbacks) callback();
      })
      .catch(() => entry.waiting.clear());

    return null;
  };
}

// The step of a readout is always inside the series, so an unknown one answers null.
function hrefAt(chunks: readonly ChunkDoc[], step: number): string | null {
  try {
    return chunkSpans(chunks, step, 1)[0].href;
  } catch {
    return null;
  }
}

function noteOf(
  codes: ArrayLike<number> | null,
  cell: number,
  fallbackName: string,
): string | null {
  if (!codes || cell < 0 || cell >= codes.length) return null;

  return fallbackNote(codes[cell], fallbackName);
}
