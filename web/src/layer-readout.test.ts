import assert from "node:assert/strict";
import { test } from "node:test";

import {
  areaCell,
  ClassReader,
  fallbackNote,
  fallbackSourceName,
  lazyRead,
  ValueReader,
} from "./layer-readout.ts";
import type { LayerDoc } from "./types.ts";

const GRID = { bbox: [0, 0, 2, 2] as [number, number, number, number], nx: 2, ny: 2, res: 1 };

test("a lazy read starts on the first call and answers once it has loaded", async () => {
  let reads = 0;
  const read = lazyRead(async () => {
    reads += 1;
    return "loaded";
  });

  assert.equal(read(), null);
  assert.equal(read(), null);

  await Promise.resolve();

  assert.equal(read(), "loaded");
  assert.equal(reads, 1);
});

test("a failed lazy read stays empty and is not retried", async () => {
  let reads = 0;
  const read = lazyRead(async () => {
    reads += 1;
    throw new Error("offline");
  });

  read();
  await Promise.resolve();

  assert.equal(read(), null);
  assert.equal(reads, 1);
});

test("a lazy read tells each waiting caller once when its result arrives", async () => {
  let calls = 0;
  const onReady = () => calls++;
  const read = lazyRead(async () => "loaded");

  read(onReady);
  read(onReady);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(calls, 1);
  assert.equal(read(onReady), "loaded");
  assert.equal(calls, 1);
});

test("a failed lazy read tells nobody", async () => {
  let calls = 0;
  const read = lazyRead(async () => {
    throw new Error("offline");
  });

  read(() => calls++);
  await new Promise((resolve) => setTimeout(resolve, 1));

  assert.equal(calls, 0);
});

test("a cell outside the area mask or the mask's load gives no cell", () => {
  const mask = Uint8Array.of(1, 0, 1, 1);

  assert.equal(areaCell(GRID, 0, 0.5, 1.5, mask), 0);
  assert.equal(areaCell(GRID, 0, 1.5, 1.5, mask), null);
  assert.equal(areaCell(GRID, 0, 3, 1.5, mask), null);
  assert.equal(areaCell(GRID, 0, 0.5, 1.5, null), null);
});

test("a NaN value reads as No data and a real one converts to the display unit", () => {
  const reader = new ValueReader("Rain", "mm/month", 1);

  assert.deepEqual(reader.read([Number.NaN], 0, "in/month"), {
    title: "Rain",
    text: "No data",
    unit: "",
    sourceNote: null,
  });
  assert.deepEqual(reader.read([50.8], 0, "in/month"), {
    title: "Rain",
    text: "2.000",
    unit: "in/month",
    sourceNote: null,
  });
});

test("a value reader reuses its reading and recomputes only when the cell, array or unit change", () => {
  const reader = new ValueReader("Rain", "mm/month", 1);
  const values = [25.4, 50.8];

  const first = reader.read(values, 0, "mm/month");
  const text = first.text;
  assert.equal(text, "25.4");
  assert.equal(reader.read(values, 0, "mm/month"), first);

  assert.equal(reader.read(values, 1, "mm/month"), first);
  assert.equal(first.text, "50.8");

  reader.read(values, 1, "in/month");
  assert.equal(first.text, "2.000");

  reader.read([1, 3], 1, "in/month");
  assert.equal(first.text, "0.118");
});

test("a value reader carries the fallback note without recomputing the text", () => {
  const reader = new ValueReader("Rain", "mm/month", 1);
  const values = [25.4, 50.8];

  const first = reader.read(values, 0, "mm/month", null);
  assert.equal(first.sourceNote, null);

  assert.equal(reader.read(values, 0, "mm/month", "ERA5"), first);
  assert.equal(first.text, "25.4");
  assert.equal(first.sourceNote, "ERA5");

  assert.equal(reader.read(values, 0, "mm/month", null), first);
  assert.equal(first.sourceNote, null);
});

test("a class reader reuses its reading, and id 0 or an unknown id reads as No data", () => {
  const classes = [
    { value: 10, label: "Trees", color: "#112233" },
    { value: 80, label: "Permanent water bodies", color: "#0064c8" },
  ];
  const reader = new ClassReader("Cover", classes);

  const reading = reader.read(2);
  assert.equal(reading.text, "Permanent water bodies");
  assert.equal(reader.read(1), reading);
  assert.equal(reading.text, "Trees");
  assert.equal(reader.read(0).text, "No data");
  assert.equal(reader.read(9).text, "No data");
  assert.equal(reading.unit, "");
});

test("a main cell needs no note, a fallback cell names it and a mixed one says partly", () => {
  assert.equal(fallbackNote(0, "ERA5"), null);
  assert.equal(fallbackNote(1, "ERA5"), null);
  assert.equal(fallbackNote(2, "ERA5"), "ERA5");
  assert.equal(fallbackNote(3, "ERA5"), "partly ERA5");
  assert.equal(fallbackNote(2, null), null);
  assert.equal(fallbackNote(null, "ERA5"), null);
  assert.equal(fallbackNote(9, "ERA5"), null);
});

test("the fallback name is the last credited source, or null without one", () => {
  assert.equal(
    fallbackSourceName({
      fallback_sources: [{ name: "Main" }, { name: "ERA5" }],
    } as unknown as LayerDoc),
    "ERA5",
  );
  assert.equal(fallbackSourceName({} as LayerDoc), null);
  assert.equal(fallbackSourceName({ fallback_sources: [] } as LayerDoc), null);
});
