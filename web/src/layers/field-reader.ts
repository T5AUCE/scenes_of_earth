/** Decoded step reads of a field series, routed to the chunk piece that holds each step. */
import {
  arrayDoc,
  chunkSpans,
  decodeInSlices,
  type OpenPiece,
  readArray,
  readSteps,
} from "../data";
import { createStepReader, type StepReader } from "../step-reader";
import type { LayerDoc } from "../types";

// Layers read by the blend share their cached steps with the layer's own view.
const readers = new WeakMap<OpenPiece, Map<string, StepReader>>();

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
