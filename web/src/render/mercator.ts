/** Project grid samples and their pixel footprints into a shared Mercator world copy. */
import type { Bbox } from "../types";

/** The nearest source cells and optional coverage of a Web Mercator image. */
export interface SampleTable {
  width: number;
  height: number;
  src: Int32Array; // source cell index per output pixel
  footprint?: {
    sourceWidth: number;
    /** Source edges and centres per output row and column, in grid cells. */
    rowEdges: Float64Array;
    rowCenters: Float64Array;
    columnEdges: Float64Array;
    columnCenters: Float64Array;
  };
}

interface Grid {
  bbox: Bbox;
  nx: number;
  ny: number;
}

/** Nested arrays of [longitude, latitude] positions, as in GeoJSON. */
export type Coordinates = number[] | Coordinates[];

type Corners = [[number, number], [number, number], [number, number], [number, number]];

const MAX_TEXTURE_SIZE_PX = 4096;
// Rounding noise must not add a row to an exact fit.
const ROW_COUNT_TOLERANCE = 1e-9;
const CELL_EDGE_TOLERANCE_CELLS = 1e-9;

const WORLD_WIDTH_DEG = 360;
const ANTIMERIDIAN_DEG = 180;

/**
 * The grid cell each output pixel shows. Rows are even in Mercator y because MapLibre stretches
 * images linearly in Web Mercator. Fields can opt into footprint coverage for NaN samples.
 */
export function sampleTable(
  grid: Grid,
  maxTextureSize = MAX_TEXTURE_SIZE_PX,
  { preserveCoverage = false }: { preserveCoverage?: boolean } = {},
): SampleTable {
  const { nx, ny } = grid;
  const [, south, , north] = grid.bbox;
  const rowDegrees = (north - south) / ny;
  const yTop = mercY(north);
  const yBottom = mercY(south);

  const rowCount = Math.ceil((yTop - yBottom) / finestRowHeight(grid) - ROW_COUNT_TOLERANCE);
  const height = Math.min(maxTextureSize, MAX_TEXTURE_SIZE_PX, rowCount);
  const width = Math.min(maxTextureSize, nx);
  const pixelHeight = (yTop - yBottom) / height;

  const src = new Int32Array(width * height);
  for (let pixelRow = 0; pixelRow < height; pixelRow++) {
    const lat = latFromMercY(yTop - (pixelRow + 0.5) * pixelHeight);
    const gridRow = Math.min(ny - 1, Math.max(0, Math.floor((north - lat) / rowDegrees)));

    for (let pixelColumn = 0; pixelColumn < width; pixelColumn++) {
      const gridColumn = Math.floor(((pixelColumn + 0.5) * nx) / width);
      src[pixelRow * width + pixelColumn] = gridRow * nx + gridColumn;
    }
  }

  const table: SampleTable = { width, height, src };
  if (preserveCoverage) table.footprint = pixelFootprints(grid.bbox, grid, width, height);

  return table;
}

/**
 * The cells of `otherGrid` under each pixel of a table made for another grid, with -1 where the
 * pixel centre lies outside it. Two layers on different grids can then share one image.
 * Footprints retain pixels reached by only part of a cell.
 */
export function crossSampleTable(
  table: SampleTable,
  tableGrid: Grid,
  otherGrid: Grid,
): SampleTable {
  const [west, south, east, north] = tableGrid.bbox;
  const [otherWest, otherSouth, otherEast, otherNorth] = otherGrid.bbox;
  const yTop = mercY(north);
  const pixelHeight = (yTop - mercY(south)) / table.height;

  const src = new Int32Array(table.width * table.height);
  for (let pixelRow = 0; pixelRow < table.height; pixelRow++) {
    const lat = latFromMercY(yTop - (pixelRow + 0.5) * pixelHeight);
    const row = Math.floor(((otherNorth - lat) / (otherNorth - otherSouth)) * otherGrid.ny);
    const isRowInside = row >= 0 && row < otherGrid.ny;

    for (let pixelColumn = 0; pixelColumn < table.width; pixelColumn++) {
      const lon = west + ((pixelColumn + 0.5) / table.width) * (east - west);
      const column = Math.floor(((lon - otherWest) / (otherEast - otherWest)) * otherGrid.nx);
      const isInside = isRowInside && column >= 0 && column < otherGrid.nx;
      src[pixelRow * table.width + pixelColumn] = isInside ? row * otherGrid.nx + column : -1;
    }
  }

  const footprint = pixelFootprints(tableGrid.bbox, otherGrid, table.width, table.height);

  return { width: table.width, height: table.height, src, footprint };
}

function pixelFootprints(imageBbox: Bbox, grid: Grid, width: number, height: number) {
  const [west, south, east, north] = imageBbox;
  const [gridWest, gridSouth, gridEast, gridNorth] = grid.bbox;
  const yTop = mercY(north);
  const pixelHeight = (yTop - mercY(south)) / height;
  const rowDegrees = (gridNorth - gridSouth) / grid.ny;
  const columnDegrees = (gridEast - gridWest) / grid.nx;

  const rows = edgesAndCenters(height, grid.ny, (row) => {
    return (gridNorth - latFromMercY(yTop - row * pixelHeight)) / rowDegrees;
  });
  const columns = edgesAndCenters(width, grid.nx, (column) => {
    return (west + (column / width) * (east - west) - gridWest) / columnDegrees;
  });

  return {
    sourceWidth: grid.nx,
    rowEdges: rows.edges,
    rowCenters: rows.centers,
    columnEdges: columns.edges,
    columnCenters: columns.centers,
  };
}

function edgesAndCenters(count: number, limit: number, position: (index: number) => number) {
  const edges = new Float64Array(count + 1);
  const centers = new Float64Array(count);
  for (let index = 0; index <= count; index++) {
    const edge = position(index);
    const rounded = Math.round(edge);
    // Exact cell edges must not acquire neighbours through projection rounding.
    const snapped = Math.abs(edge - rounded) < CELL_EDGE_TOLERANCE_CELLS ? rounded : edge;
    edges[index] = Math.min(limit, Math.max(0, snapped));
    if (index < count) centers[index] = position(index + 0.5);
  }

  return { edges, centers };
}

// The shortest row in Mercator y sets the output resolution, so no grid row is skipped.
function finestRowHeight({ bbox, ny }: Grid) {
  const [, south, , north] = bbox;
  const rowDegrees = (north - south) / ny;

  let finest = Infinity;
  for (let row = 0; row < ny; row++) {
    const rowTop = mercY(north - row * rowDegrees);
    const rowBottom = mercY(north - (row + 1) * rowDegrees);
    finest = Math.min(finest, rowTop - rowBottom);
  }

  return finest;
}

/** The corners of an image over bbox, moved east by `shift` (see worldShift). */
export function imageCorners(bbox: Bbox, shift: number): Corners {
  const [west, south, east, north] = bbox;

  return [
    [west + shift, north],
    [east + shift, north],
    [east + shift, south],
    [west + shift, south],
  ];
}

/**
 * The longitude offset that moves a scene's images, and anything drawn with them, into the
 * visible world. A centre above 180 gives MapLibre an out-of-range tile, so it moves one world
 * west. Take it from the scene's bbox so that all its layers share one world copy.
 */
export function worldShift([west, , east]: Bbox) {
  const isEastOfAntimeridian = (west + east) / 2 > ANTIMERIDIAN_DEG;
  return isEastOfAntimeridian ? -WORLD_WIDTH_DEG : 0;
}

/**
 * The index of the grid cell under a map position, or null outside the grid. The longitude is the
 * map's, so it carries the scene's world shift and may lie in any world copy. Edges count as
 * inside, and a grid may reach east of 180.
 */
export function gridCell(grid: Grid, shift: number, lng: number, lat: number): number | null {
  const [west, south, east, north] = grid.bbox;
  const width = east - west;
  const tolerance = (width / grid.nx) * CELL_EDGE_TOLERANCE_CELLS;
  const eastOffset = offsetWithinWidth(lng - shift - west, width, tolerance);
  if (eastOffset === null) return null;

  const columnPosition = (eastOffset / width) * grid.nx;
  const rowPosition = ((north - lat) / (north - south)) * grid.ny;
  const isInside =
    rowPosition >= -CELL_EDGE_TOLERANCE_CELLS && rowPosition <= grid.ny + CELL_EDGE_TOLERANCE_CELLS;
  if (!isInside) return null;

  const column = Math.min(grid.nx - 1, Math.floor(columnPosition + CELL_EDGE_TOLERANCE_CELLS));
  const row = Math.min(grid.ny - 1, Math.floor(rowPosition + CELL_EDGE_TOLERANCE_CELLS));

  return Math.max(0, row) * grid.nx + Math.max(0, column);
}

// An offset already in the grid keeps its exact value, because adding a world width would round it.
function offsetWithinWidth(offset: number, width: number, tolerance: number): number | null {
  if (offset >= -tolerance && offset <= width + tolerance) return offset;

  const wrapped = wrapToWorld(offset);
  if (wrapped <= width + tolerance) return wrapped;

  return wrapped - WORLD_WIDTH_DEG >= -tolerance ? 0 : null;
}

function wrapToWorld(degrees: number) {
  return ((degrees % WORLD_WIDTH_DEG) + WORLD_WIDTH_DEG) % WORLD_WIDTH_DEG;
}

/** Coordinates moved east by degrees, at any nesting depth. */
export function shiftLongitudes(coordinates: Coordinates, degrees: number): Coordinates {
  if (typeof coordinates[0] === "number") {
    const [longitude, ...rest] = coordinates as number[];
    return [longitude + degrees, ...rest];
  }

  return (coordinates as Coordinates[]).map((inner) => shiftLongitudes(inner, degrees));
}

/** Web Mercator y of a latitude in degrees. */
export function mercY(lat: number) {
  return Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
}

function latFromMercY(y: number) {
  return ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
}
