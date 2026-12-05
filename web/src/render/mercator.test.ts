import assert from "node:assert/strict";
import { test } from "node:test";

import {
  crossSampleTable,
  gridCell,
  imageCorners,
  mercY,
  sampleTable,
  shiftLongitudes,
  worldShift,
} from "./mercator.ts";

const FLOAT_TOLERANCE = 1e-12;

const gridOf = (bbox: number[], nx: number, ny: number) => ({
  bbox: bbox as [number, number, number, number],
  nx,
  ny,
});

test("rows map to source rows in order, never going back up", () => {
  const width = 4;
  const grid = gridOf([10, 40, 12, 50], width, 10);
  const table = sampleTable(grid);

  let previousRow = 0;

  for (let pixelRow = 0; pixelRow < table.height; pixelRow++) {
    const row = Math.floor(table.src[pixelRow * width] / width);
    assert.ok(row >= previousRow);
    previousRow = row;
  }

  assert.equal(table.src[0], 0);
  assert.equal(table.src[table.src.length - 1], 39);
  assert.ok(table.height >= 10);
});

test("near the equator the table is the grid itself", () => {
  const grid = gridOf([0, -0.05, 0.1, 0.05], 2, 2);
  const table = sampleTable(grid);

  assert.equal(table.height, 2);
  assert.deepEqual([...table.src], [0, 1, 2, 3]);
});

test("every cell of the grid is drawn", () => {
  const grid = gridOf([0, 0, 3, 1], 3, 1);
  const table = sampleTable(grid);

  assert.deepEqual([...table.src.slice(0, 3)], [0, 1, 2]);
});

test("the height is capped", () => {
  const grid = gridOf([0, 0, 1, 1], 1, 100);
  const cappedHeight = 30;

  assert.equal(sampleTable(grid, cappedHeight).height, cappedHeight);
});

test("Mercator y grows faster than latitude away from the equator", () => {
  assert.ok(Math.abs(mercY(0)) < FLOAT_TOLERANCE);
  assert.ok(mercY(60) - mercY(50) > mercY(10) - mercY(0));
});

test("corners shift one world west only when the centre is above 180", () => {
  const corners = (bbox: [number, number, number, number]) => imageCorners(bbox, worldShift(bbox));

  assert.deepEqual(corners([177, -20, 180, -15])[0], [177, -15]);
  assert.deepEqual(corners([170, -20, 190, -15])[1], [190, -15]);
  assert.deepEqual(corners([175, -20, 195, -15])[0], [-185, -15]);
});

test("layers of one scene share the world shift when their bboxes straddle 180 differently", () => {
  const westernLayer: [number, number, number, number] = [176, -20, 181, -15];
  const easternLayer: [number, number, number, number] = [180, -20, 190, -15];
  const sceneShift = worldShift([176, -20, 190, -15]);

  assert.notEqual(worldShift(westernLayer), worldShift(easternLayer));
  assert.equal(imageCorners(westernLayer, sceneShift)[0][0], 176 - 360);
  assert.equal(imageCorners(easternLayer, sceneShift)[0][0], 180 - 360);
});

test("the table is narrower than the grid when the texture limit is smaller", () => {
  const grid = gridOf([0, 0, 10, 1], 100, 1);
  const table = sampleTable(grid, 40);

  assert.equal(table.width, 40);
  assert.equal(table.src.length, table.width * table.height);
  assert.equal(table.src[0], 1);
  assert.equal(table.src[39], 98);
});

test("coverage lookup preserves nearest samples and is opt-in", () => {
  const grid = gridOf([177, -19.2, 181.65, -12.45], 93, 135);
  const nearest = sampleTable(grid);
  const coverage = sampleTable(grid, undefined, { preserveCoverage: true });

  assert.equal(nearest.footprint, undefined);
  assert.equal(coverage.width, nearest.width);
  assert.equal(coverage.height, nearest.height);
  assert.deepEqual(coverage.src, nearest.src);
});

test("capped footprints span every overlapping source row and column east of 180", () => {
  const grid = gridOf([180, -3, 186, 3], 6, 6);
  const table = sampleTable(grid, 2, { preserveCoverage: true });

  assert.equal(table.width, 2);
  assert.equal(table.height, 2);
  assert.equal(table.footprint?.sourceWidth, 6);
  assert.deepEqual([...table.footprint.rowEdges], [0, 3, 6]);
  assert.deepEqual([...table.src], [7, 10, 25, 28]);
  assert.deepEqual(imageCorners(grid.bbox, 0)[1], [186, 3]);
});

test("the outline shifts by the same amount as the image corners", () => {
  const eastern: [number, number, number, number] = [175, -20, 195, -15];

  assert.equal(worldShift(eastern), -360);
  assert.equal(worldShift([170, -20, 190, -15]), 0);
  assert.equal(imageCorners(eastern, worldShift(eastern))[0][0], eastern[0] + worldShift(eastern));
});

test("shifting longitudes keeps latitudes and nesting", () => {
  const polygon = [
    [
      [179, 1],
      [181, 1],
      [181, 2],
      [179, 1],
    ],
  ];

  assert.deepEqual(shiftLongitudes(polygon, -360), [
    [
      [-181, 1],
      [-179, 1],
      [-179, 2],
      [-181, 1],
    ],
  ]);
});

test("a cross table maps fine pixels to the coarse cells under them", () => {
  const fine = gridOf([0, 0, 4, 4], 8, 8);
  const coarse = gridOf([0, 0, 4, 4], 4, 4);
  const table = sampleTable(fine);
  const cells = crossSampleTable(table, fine, coarse).src;

  assert.deepEqual([...cells.subarray(0, 8)], [0, 0, 1, 1, 2, 2, 3, 3]);
  assert.equal(cells[cells.length - 1], 15);
});

test("a cross table marks pixels outside the other grid", () => {
  const fine = gridOf([0, 0, 4, 4], 8, 8);
  const smaller = gridOf([1, 2, 4, 4], 3, 2);
  const table = sampleTable(fine);
  const cells = crossSampleTable(table, fine, smaller).src;

  assert.deepEqual([...cells.subarray(0, 8)], [-1, -1, 0, 0, 1, 1, 2, 2]);
  assert.equal(cells[cells.length - 1], -1);
});

test("a cross table footprint reaches the other grid from a pixel whose centre is outside", () => {
  const fine = gridOf([0, 0, 4, 4], 8, 8);
  const shifted = gridOf([0.3, 0, 4, 4], 4, 4);
  const table = sampleTable(fine);
  const cross = crossSampleTable(table, fine, shifted);

  assert.equal(cross.src[0], -1);
  assert.equal(cross.footprint!.columnEdges[0], 0);
  assert.ok(Math.abs(cross.footprint!.columnEdges[1] - 0.2 / 0.925) < 1e-9);
});

test("a position finds its row from the north and its column from the west", () => {
  const grid = gridOf([10, 0, 14, 2], 4, 2);

  assert.equal(gridCell(grid, 0, 10.5, 1.5), 0);
  assert.equal(gridCell(grid, 0, 13.5, 1.5), 3);
  assert.equal(gridCell(grid, 0, 10.5, 0.5), 4);
  assert.equal(gridCell(grid, 0, 13.5, 0.5), 7);
});

test("the grid edges count as inside and anything beyond them does not", () => {
  const grid = gridOf([10, 0, 14, 2], 4, 2);

  assert.equal(gridCell(grid, 0, 10, 2), 0);
  assert.equal(gridCell(grid, 0, 14, 0), 7);
  assert.equal(gridCell(grid, 0, 9.99, 1), null);
  assert.equal(gridCell(grid, 0, 14.01, 1), null);
  assert.equal(gridCell(grid, 0, 12, 2.01), null);
  assert.equal(gridCell(grid, 0, 12, -0.01), null);
  assert.equal(gridCell(grid, 0, Number.NaN, 1), null);
});

test("a grid east of 180 is found at its own longitudes and in the world copy to the west", () => {
  const grid = gridOf([178, -20, 184, -18], 6, 2);

  assert.equal(gridCell(grid, 0, 183.5, -18.5), 5);
  assert.equal(gridCell(grid, 0, -176.5, -18.5), 5);
  assert.equal(gridCell(grid, 0, -176.5, -19.5), 11);
  assert.equal(gridCell(grid, 0, -175.5, -18.5), null);
});

test("a shifted world reads the longitudes its images are drawn at", () => {
  const bbox: [number, number, number, number] = [182, -20, 188, -18];
  const shift = worldShift(bbox);
  const grid = gridOf(bbox, 6, 2);

  assert.equal(shift, -360);
  assert.equal(gridCell(grid, shift, -173.5, -18.5), 4);
  assert.equal(gridCell(grid, shift, 182.5, -18.5), 0);
  assert.equal(gridCell(grid, shift, 1000, -18.5), null);
});

test("a whole-world grid wraps any longitude into a column", () => {
  const grid = gridOf([-180, -90, 180, 90], 360, 180);

  assert.equal(gridCell(grid, 0, -179.5, 89.5), 0);
  assert.equal(gridCell(grid, 0, 180.5, 89.5), 0);
  assert.equal(gridCell(grid, 0, 539.5, 89.5), 359);
});

test("fractional bbox edges count as inside in every world copy", () => {
  const bbox: [number, number, number, number] = [33.8, -5, 42.1, 5];
  const grid = gridOf(bbox, 2, 2);

  assert.equal(gridCell(grid, 0, 42.1, -5), 3);
  assert.equal(gridCell(grid, 0, 33.8, 5), 0);
  assert.equal(gridCell(grid, 0, 42.1 - 360, -5), 3);
  assert.equal(gridCell(grid, 0, 33.8 + 360, 5), 0);
  assert.equal(gridCell(grid, 0, 42.2, 0), null);
  assert.equal(gridCell(grid, 0, 33.7, 0), null);
});

test("a fractional bbox edge reached through a world shift still counts as inside", () => {
  const bbox: [number, number, number, number] = [182.3, -20.1, 188.7, -18.2];
  const shift = worldShift(bbox);
  const grid = gridOf(bbox, 4, 3);

  assert.equal(gridCell(grid, shift, 188.7 + shift, -20.1), 11);
  assert.equal(gridCell(grid, shift, 182.3 + shift, -18.2), 0);
  assert.equal(gridCell(grid, shift, 188.8 + shift, -19), null);
});

test("a position on an internal cell boundary belongs to the cell east and south of it", () => {
  const bbox: [number, number, number, number] = [33.8, -5.1, 42.1, 5.3];
  const grid = gridOf(bbox, 3, 3);
  const columnEdge = 33.8 + ((42.1 - 33.8) / 3) * 2;
  const rowEdge = 5.3 - ((5.3 + 5.1) / 3) * 2;

  assert.equal(gridCell(grid, 0, columnEdge, 5), 2);
  assert.equal(gridCell(grid, 0, columnEdge - 0.01, 5), 1);
  assert.equal(gridCell(grid, 0, 34, rowEdge), 6);
  assert.equal(gridCell(grid, 0, 34, rowEdge + 0.01), 3);
});
