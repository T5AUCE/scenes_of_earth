import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import type { ChunkDoc, LayerDoc } from "../types.ts";

const realData = new URL("../data.ts", import.meta.url).href;

// Reads are stubbed to record which piece and steps they asked for while the routing stays real.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../data" && context.parentURL?.endsWith("/src/layers/field-reader.ts")) {
      return { url: `data:text/javascript,${encodeURIComponent(dataStub())}`, shortCircuit: true };
    }

    if (context.parentURL?.includes("/web/src/") && specifier.startsWith(".")) {
      const extension = specifier.endsWith(".ts") ? "" : ".ts";
      return next(new URL(`${specifier}${extension}`, context.parentURL).href, context);
    }

    return next(specifier, context);
  },
});
const { fieldReader } = await import("./field-reader.ts").finally(() => hooks.deregister());

interface ReadCall {
  href: string;
  first: number;
  count: number;
}

// A step's value is its piece's base plus its index in the piece, so values show where it came from.
const PIECE_BASE: Record<string, number> = {
  "piece/2023": 2000,
  "piece/2024": 3000,
  "piece/2025": 4000,
};

// The series starts in September 2023, so the first chunk holds four steps from its eighth.
const chunks: ChunkDoc[] = [
  { href: "piece/2023", first: 0, count: 4, offset: 8 },
  { href: "piece/2024", first: 4, count: 12, offset: 0 },
  { href: "piece/2025", first: 16, count: 5, offset: 0 },
];

test("a step is read from the chunk that holds it at its own index in that chunk", async () => {
  const { reader } = setup();

  assert.equal((await reader.read(3))[0], 2011);
  assert.equal((await reader.read(4))[0], 3000);
  assert.equal((await reader.read(19))[0], 4003);
});

test("a batch of prefetched steps is split at the year edge", async () => {
  const { reader, calls } = setup();
  const reads = [2, 3, 4, 5].map((step) => reader.read(step, false));

  const steps = await Promise.all(reads);

  assert.deepEqual(
    steps.map((values) => values[0]),
    [2010, 2011, 3000, 3001],
  );
  assert.deepEqual(calls, [
    { href: "piece/2023", first: 10, count: 2 },
    { href: "piece/2024", first: 0, count: 2 },
  ]);
});

test("a batch in the partial current year reads only the steps it has", async () => {
  const { reader, calls } = setup();
  const reads = [15, 16, 17, 20].map((step) => reader.read(step, false));

  const steps = await Promise.all(reads);

  assert.deepEqual(
    steps.map((values) => values[0]),
    [3011, 4000, 4001, 4004],
  );
  assert.deepEqual(calls, [
    { href: "piece/2024", first: 11, count: 1 },
    { href: "piece/2025", first: 0, count: 2 },
    { href: "piece/2025", first: 4, count: 1 },
  ]);
});

test("a batch that fails on the second chunk rejects and the next read retries", async () => {
  const { createPieceOpener } = await import("../data.ts");
  const calls: ReadCall[] = [];
  Object.assign(globalThis, { readCalls: calls, pieceBase: PIECE_BASE });

  let failedOnce = false;
  const openPiece = createPieceOpener(async (href: string) => {
    if (href === "piece/2024" && !failedOnce) {
      failedOnce = true;
      throw new Error("piece unavailable");
    }

    return { href } as never;
  });

  const layer = {
    id: "rain",
    grid: { nx: 1, ny: 1 },
    time: { step: "P1M", values: [], chunks },
  } as unknown as LayerDoc;
  const reader = fieldReader(layer, openPiece);
  const reads = [2, 3, 4, 5].map((step) => reader.read(step, false));

  await assert.rejects(() => Promise.all(reads), /piece unavailable/);
  assert.equal((await reader.read(4))[0], 3000);
});

test("a layer with no chunks has no reader", () => {
  const layer = { id: "rain", time: { values: [] } } as unknown as LayerDoc;

  assert.throws(() => fieldReader(layer, async () => ({}) as never), /no chunks/);
});

function setup() {
  const calls: ReadCall[] = [];
  Object.assign(globalThis, { readCalls: calls, pieceBase: PIECE_BASE });

  const layer = {
    id: "rain",
    grid: { nx: 1, ny: 1 },
    time: { step: "P1M", values: [], chunks },
  } as unknown as LayerDoc;
  const reader = fieldReader(layer, async (href) => ({ href }) as never);

  return { reader, calls };
}

function dataStub() {
  return `
    export { chunkSpans } from "${realData}";
    export const arrayDoc = () => ({ path: "rain/value" });
    export const decodeInSlices = async (raw) => Float32Array.from(raw);
    const recordRead = (store, first, count) => {
      globalThis.readCalls.push({ href: store.href, first, count });
      const base = globalThis.pieceBase[store.href];
      return Array.from({ length: count }, (_, offset) => Int16Array.of(base + first + offset));
    };
    export const readArray = async (store, path, selection) =>
      recordRead(store, selection[0], 1)[0];
    export const readSteps = async (store, path, first, count) => recordRead(store, first, count);
  `;
}
