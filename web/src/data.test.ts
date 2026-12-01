import assert from "node:assert/strict";
import { test } from "node:test";

import { chunkSpans, createPieceOpener } from "./data.ts";
import type { ChunkDoc } from "./types.ts";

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
