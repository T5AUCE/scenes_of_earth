import assert from "node:assert/strict";
import { test } from "node:test";

import { DEM_TILE_SIZE_PX } from "./decode.ts";
import type { DemWorkerPort } from "./pool.ts";
import { DemSampler, SAMPLER_TILE_LIMIT } from "./sampler.ts";
import type { DemWorkerRequest, DemWorkerResponse } from "./worker.ts";

const TILE_URL = "https://dem.test/{z}/{x}/{y}.webp";

class RecordingWorker implements DemWorkerPort {
  requests: DemWorkerRequest[] = [];
  isTerminated = false;
  private handler: (response: DemWorkerResponse) => void = () => {};

  post(request: DemWorkerRequest) {
    this.requests.push(request);
  }

  onResponse(handler: (response: DemWorkerResponse) => void) {
    this.handler = handler;
  }

  terminate() {
    this.isTerminated = true;
  }

  get loads() {
    return this.requests.filter((request) => request.type === "load");
  }

  answerTile(id: number, heightAt: (row: number, column: number) => number) {
    const heights = new Float32Array(DEM_TILE_SIZE_PX ** 2);
    for (let index = 0; index < heights.length; index++) {
      heights[index] = heightAt(Math.floor(index / DEM_TILE_SIZE_PX), index % DEM_TILE_SIZE_PX);
    }

    this.handler({ kind: "tile", id, heights, strips: new Float32Array(0), decodeMs: 1 });
  }

  answer(response: DemWorkerResponse) {
    this.handler(response);
  }
}

function mountSampler() {
  const worker = new RecordingWorker();
  let workersCreated = 0;
  let arrivals = 0;
  const sampler = new DemSampler({
    tileUrl: TILE_URL,
    onArrive: () => arrivals++,
    createWorker: () => {
      workersCreated++;
      return worker;
    },
  });

  return { sampler, worker, workersCreated: () => workersCreated, arrivals: () => arrivals };
}

test("the sampler starts no worker until the first read", () => {
  const { sampler, workersCreated } = mountSampler();

  assert.equal(workersCreated(), 0);

  sampler.sample(3, 10, 10);

  assert.equal(workersCreated(), 1);
});

test("a read is pending, requests its tile once and answers when the tile arrives", () => {
  const { sampler, worker, arrivals } = mountSampler();

  assert.equal(sampler.sample(0, -90, 40), null);
  assert.equal(sampler.sample(0, -80, 40), null);
  assert.equal(worker.loads.length, 1);
  assert.deepEqual(worker.loads[0], { type: "load", id: 0, url: "https://dem.test/0/0/0.webp" });

  worker.answerTile(0, (row, column) => row * 1000 + column);

  assert.equal(arrivals(), 1);
  // At zoom 0 longitude -90 is a quarter across the tile and 0 degrees latitude is halfway down.
  assert.equal(sampler.sample(0, -90, 0), 256 * 1000 + 128);
});

test("a read that misses copies no list of the pending requests", () => {
  const { sampler } = mountSampler();
  sampler.sample(1, -90, 40);
  const original = Array.prototype.includes;
  let calls = 0;
  Reflect.set(Array.prototype, "includes", function (this: unknown[], ...args: [unknown, number?]) {
    calls++;
    return original.apply(this, args);
  });

  try {
    sampler.sample(1, -90, 40);
    sampler.sample(1, 90, -40);
  } finally {
    Reflect.set(Array.prototype, "includes", original);
  }

  assert.equal(calls, 0);
});

test("a read picks the tile and pixel that hold the position", () => {
  const { sampler, worker } = mountSampler();

  sampler.sample(2, 100, 0);

  assert.equal(
    worker.loads[0].type === "load" && worker.loads[0].url,
    "https://dem.test/2/3/2.webp",
  );

  worker.answerTile(0, (row, column) => (row === 0 && column === 0 ? 7 : 1));

  // Longitude 90 is the west edge of tile column 3, and the equator is the north edge of row 2.
  assert.equal(sampler.sample(2, 90, 0), 7);
});

test("a longitude in another world copy reads the same tile", () => {
  const { sampler, worker } = mountSampler();

  sampler.sample(1, 190, 10);
  worker.answerTile(0, () => 5);

  assert.equal(sampler.sample(1, -170, 10), 5);
  assert.equal(worker.loads.length, 1);
});

test("a tile the server lacks reads as NaN without another request", () => {
  const { sampler, worker, arrivals } = mountSampler();

  sampler.sample(4, 20, 20);
  worker.answer({ kind: "missing", id: 0 });

  assert.equal(arrivals(), 1);
  assert.ok(Number.isNaN(sampler.sample(4, 20, 20)));
  assert.equal(worker.loads.length, 1);
});

test("a failed tile reads as NaN and does not repeat its request", () => {
  const { sampler, worker } = mountSampler();

  sampler.sample(4, 20, 20);
  worker.answer({ kind: "error", id: 0, message: "boom" });

  assert.ok(Number.isNaN(sampler.sample(4, 20, 20)));
  assert.equal(worker.loads.length, 1);
});

test("the sampler keeps the most recently read tiles up to the limit", () => {
  const { sampler, worker } = mountSampler();

  for (let tile = 0; tile < SAMPLER_TILE_LIMIT; tile++) {
    sampler.sample(4, -180 + (tile + 0.5) * (360 / 2 ** 4), 10);
    worker.answerTile(tile, () => tile);
  }

  // Reading the first tile again makes the second the least recently read.
  assert.equal(sampler.sample(4, -180 + 0.5 * (360 / 2 ** 4), 10), 0);

  sampler.sample(4, -180 + (SAMPLER_TILE_LIMIT + 0.5) * (360 / 2 ** 4), 10);
  worker.answerTile(SAMPLER_TILE_LIMIT, () => 99);

  assert.equal(sampler.sample(4, -180 + 0.5 * (360 / 2 ** 4), 10), 0);
  assert.equal(sampler.sample(4, -180 + 1.5 * (360 / 2 ** 4), 10), null);
});

test("ten marker tiles plus the Inspect tile load without cancelling each other", () => {
  const { sampler, worker, arrivals } = mountSampler();
  const inFlight = SAMPLER_TILE_LIMIT - 1;

  for (let tile = 0; tile < inFlight; tile++) {
    assert.equal(sampler.sample(4, -180 + (tile + 0.5) * (360 / 2 ** 4), 10), null);
  }

  assert.equal(worker.loads.length, inFlight);
  assert.deepEqual(
    worker.requests.filter((request) => request.type === "cancel"),
    [],
  );

  for (let tile = 0; tile < inFlight; tile++) worker.answerTile(tile, () => tile);

  assert.equal(arrivals(), inFlight);

  for (let tile = 0; tile < inFlight; tile++) {
    sampler.sample(4, -180 + (tile + 0.5) * (360 / 2 ** 4), 10);
  }

  assert.equal(worker.loads.length, inFlight);
});

test("a request beyond the limit cancels the oldest one that is still loading", () => {
  const { sampler, worker } = mountSampler();

  for (let tile = 0; tile <= SAMPLER_TILE_LIMIT; tile++) {
    sampler.sample(4, -180 + (tile + 0.5) * (360 / 2 ** 4), 10);
  }

  assert.deepEqual(worker.requests[SAMPLER_TILE_LIMIT], { type: "cancel", id: 0 });
  assert.equal(worker.loads.length, SAMPLER_TILE_LIMIT + 1);
});

test("an answer to a cancelled request is ignored", () => {
  const { sampler, worker, arrivals } = mountSampler();

  for (let tile = 0; tile <= SAMPLER_TILE_LIMIT; tile++) {
    sampler.sample(4, -180 + (tile + 0.5) * (360 / 2 ** 4), 10);
  }

  worker.answerTile(0, () => 1);

  assert.equal(arrivals(), 0);
});

test("destroying the sampler stops its worker", () => {
  const { sampler, worker } = mountSampler();

  sampler.sample(3, 10, 10);
  sampler.destroy();

  assert.equal(worker.isTerminated, true);
});
