import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import { chunkAt, chunkSpans, createPieceOpener } from "./data.ts";
import type { ChunkDoc, LayerDoc } from "./types.ts";

// Reads of source arrays are stubbed per piece while the chunk routing stays real.
const sourceHooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../data" && context.parentURL?.endsWith("/src/layers/field-reader.ts")) {
      return {
        url: `data:text/javascript,${encodeURIComponent(sourceStub())}`,
        shortCircuit: true,
      };
    }

    return next(specifier, context);
  },
});
const { createSourceNoteReader } = await import("./layers/field-reader.ts").finally(() =>
  sourceHooks.deregister(),
);

// A period that starts in September 2023 and ends in March 2025, so both end years are partial.
const chunks: ChunkDoc[] = [
  { href: "a", first: 0, count: 4, offset: 8 },
  { href: "b", first: 4, count: 12, offset: 0 },
  { href: "c", first: 16, count: 3, offset: 0 },
];

test("steps inside one chunk make one span that starts at the chunk's offset", () => {
  assert.deepEqual(chunkSpans(chunks, 1, 2), [{ href: "a", index: 9, count: 2 }]);
});

test("steps across a year edge split into one span per chunk", () => {
  assert.deepEqual(chunkSpans(chunks, 2, 16), [
    { href: "a", index: 10, count: 2 },
    { href: "b", index: 0, count: 12 },
    { href: "c", index: 0, count: 2 },
  ]);
});

test("a step beyond the last chunk is an error", () => {
  assert.throws(() => chunkSpans(chunks, 18, 2), /Step 19 lies in no chunk/);
});

test("a single step resolves to its chunk with an index of its own", () => {
  assert.deepEqual(chunkAt(chunks, 0), { href: "a", index: 8, count: 1 });
  assert.deepEqual(chunkAt(chunks, 3), { href: "a", index: 11, count: 1 });
  assert.deepEqual(chunkAt(chunks, 4), { href: "b", index: 0, count: 1 });
  assert.deepEqual(chunkAt(chunks, 18), { href: "c", index: 2, count: 1 });
});

test("a single step beyond the last chunk is an error", () => {
  assert.throws(() => chunkAt(chunks, 19), /Step 19 lies in no chunk/);
});

test("a piece is opened once however often its href is asked for", async () => {
  const opened: string[] = [];
  const openPiece = createPieceOpener(async (href) => {
    opened.push(href);
    return {} as never;
  });

  assert.equal(await openPiece("a"), await openPiece("a"));
  await openPiece("b");

  assert.deepEqual(opened, ["a", "b"]);
});

test("a failed piece open is retried on the next read", async () => {
  let attempts = 0;
  const store = {} as never;
  const openPiece = createPieceOpener(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("piece unavailable");

    return store;
  });

  await assert.rejects(() => openPiece("a"), /piece unavailable/);
  assert.equal(await openPiece("a"), store);
  assert.equal(await openPiece("a"), store);
  assert.equal(attempts, 2);
});

test("an aborted piece open is retried on the next read", async () => {
  let attempts = 0;
  const store = {} as never;
  const openPiece = createPieceOpener(async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("entry preparation was cancelled");
      error.name = "AbortError";
      throw error;
    }

    return store;
  });

  await assert.rejects(() => openPiece("a"), /entry preparation was cancelled/);
  assert.equal(await openPiece("a"), store);
  assert.equal(attempts, 2);
});

test("a fallback cell names its source once the chunk arrives", async () => {
  const { noteOf, reads } = sourceSetup({ a: [1, 2, 3, 0] });

  assert.equal(noteOf(0, 1), null);

  await flushSource();

  assert.equal(noteOf(0, 0), null);
  assert.equal(noteOf(0, 1), "ERA5");
  assert.equal(noteOf(0, 2), "partly ERA5");
  assert.equal(noteOf(0, 3), null);
  assert.deepEqual(reads, ["a"]);
});

test("two source chunks stay cached while a third evicts the oldest", async () => {
  const { noteOf, reads } = sourceSetup({ a: [2, 2, 2, 2], b: [2, 2, 2, 2], c: [3, 3, 3, 3] });
  noteOf(0, 0);
  noteOf(4, 0);
  await flushSource();

  assert.equal(noteOf(0, 0), "ERA5");
  assert.equal(noteOf(4, 0), "ERA5");

  noteOf(16, 0);
  await flushSource();

  assert.equal(noteOf(16, 0), "partly ERA5");
  assert.equal(noteOf(4, 0), "ERA5");

  // The evicted first chunk reads again while the other two stay cached.
  assert.equal(noteOf(0, 0), null);
  await flushSource();

  assert.equal(noteOf(0, 0), "ERA5");
  assert.deepEqual(reads, ["a", "b", "c", "a"]);
});

test("a layer without a source array or a fallback name never reads", async () => {
  const { noteOf, reads } = sourceSetup({ a: [2, 2, 2, 2] }, { arrays: false, fallback: false });

  assert.equal(noteOf(0, 0), null);
  await flushSource();

  assert.equal(noteOf(0, 0), null);
  assert.deepEqual(reads, []);
});

test("a failed source read stays null without another request", async () => {
  const { noteOf, reads } = sourceSetup({ a: [2, 2, 2, 2] }, { failing: new Set(["a"]) });

  assert.equal(noteOf(0, 0), null);
  await flushSource();

  assert.equal(noteOf(0, 0), null);
  assert.equal(noteOf(0, 0), null);
  assert.deepEqual(reads, ["a"]);
});

function sourceSetup(
  codes: Record<string, number[]>,
  {
    arrays = true,
    fallback = true,
    failing = new Set<string>(),
  }: { arrays?: boolean; fallback?: boolean; failing?: Set<string> } = {},
) {
  const reads: string[] = [];
  Object.assign(globalThis, { sourceCodes: codes, sourceReads: reads, sourceFailing: failing });

  const layer = {
    id: "rain",
    grid: { nx: 2, ny: 2 },
    arrays: arrays ? { source: { path: "rain/source" } } : {},
    fallback_sources: fallback ? [{ name: "ERA5" }] : [],
    time: { step: "P1M", values: [], chunks },
  } as unknown as LayerDoc;
  const noteOf = createSourceNoteReader(layer, async (href) => ({ href }) as never);

  return { noteOf, reads };
}

async function flushSource() {
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sourceStub() {
  const realData = new URL("./data.ts", import.meta.url).href;

  return `
    export { chunkAt, chunkSpans } from "${realData}";
    export const arrayDoc = (layer, role) => ({ path: [layer.id, role].join("/") });
    export const decodeInSlices = async (raw) => raw;
    export const readArray = async (store, path) => {
      globalThis.sourceReads.push(store.href);
      if (globalThis.sourceFailing.has(store.href)) throw new Error("source unavailable");
      return Uint8Array.from(globalThis.sourceCodes[store.href]);
    };
    export const readSteps = async () => [];
  `;
}
