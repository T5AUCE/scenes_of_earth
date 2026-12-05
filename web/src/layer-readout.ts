/** Shared pieces of a layer's readout, which reports what the layer holds at a map position. */
import { gridCell } from "./render/mercator";
import type { ClassDoc, GridDoc, LayerDoc, LayerReading } from "./types";
import { formatValue } from "./units";

const NO_DATA_TEXT = "No data";

/**
 * Starts the read on the first call and returns what it loaded, or null until then. A call that
 * passes `onReady` while the read is pending is told once when the result has arrived. A failed
 * read stays null and tells nobody, because retrying on every pointer move would repeat it.
 */
export function lazyRead<T>(read: () => Promise<T | null>): (onReady?: () => void) => T | null {
  let loaded: T | null = null;
  let isStarted = false;
  const waiting = new Set<() => void>();

  return (onReady) => {
    if (!isStarted) {
      isStarted = true;
      read()
        .then((result) => {
          loaded = result;
          const callbacks = [...waiting];
          waiting.clear();
          for (const callback of callbacks) callback();
        })
        .catch(() => waiting.clear());
    }

    if (loaded === null && onReady) waiting.add(onReady);

    return loaded;
  };
}

/** The cell under a map position when it lies inside the area mask, else null. */
export function areaCell(
  grid: GridDoc,
  shift: number,
  lng: number,
  lat: number,
  mask: ArrayLike<number> | null,
): number | null {
  const cell = gridCell(grid, shift, lng, lat);
  if (cell === null || mask === null || mask[cell] !== 1) return null;

  return cell;
}

/**
 * Reads field values into one reused reading, so a pointer move allocates nothing. The reading is
 * overwritten by the next read, and the text is kept while the array, cell and unit stay the same.
 */
export class ValueReader {
  private readonly reading: LayerReading;
  private readonly nativeUnits: string;
  private readonly nativeDecimals: number;
  private lastValues: ArrayLike<number> | null = null;
  private lastCell = -1;
  private lastUnit = "";

  constructor(title: string, nativeUnits: string, nativeDecimals: number) {
    this.reading = { title, text: "", unit: "", sourceNote: null };
    this.nativeUnits = nativeUnits;
    this.nativeDecimals = nativeDecimals;
  }

  /** The value of a cell in the display unit, or No data for a NaN cell. */
  read(
    values: ArrayLike<number>,
    cell: number,
    displayUnit: string,
    sourceNote: string | null = null,
  ): LayerReading {
    const isSame =
      values === this.lastValues && cell === this.lastCell && displayUnit === this.lastUnit;
    if (isSame) {
      this.reading.sourceNote = sourceNote;

      return this.reading;
    }

    this.lastValues = values;
    this.lastCell = cell;
    this.lastUnit = displayUnit;

    const value = values[cell];
    const isMissing = Number.isNaN(value);
    this.reading.text = isMissing
      ? NO_DATA_TEXT
      : formatValue(value, this.nativeUnits, displayUnit, this.nativeDecimals);
    this.reading.unit = isMissing ? "" : displayUnit;
    this.reading.sourceNote = sourceNote;

    return this.reading;
  }
}

/** Reads class labels into one reused reading, which the next read overwrites. */
export class ClassReader {
  private readonly reading: LayerReading;
  private readonly classes: readonly ClassDoc[];

  constructor(title: string, classes: readonly ClassDoc[]) {
    this.reading = { title, text: "", unit: "", sourceNote: null };
    this.classes = classes;
  }

  /** The label of a stored class id, where 0 stands for a cell with no class. */
  read(classId: number): LayerReading {
    this.reading.text = this.classes[classId - 1]?.label ?? NO_DATA_TEXT;

    return this.reading;
  }
}

/** The name of the fallback source a layer's source array credits, or null without one. */
export function fallbackSourceName(layer: LayerDoc): string | null {
  const sources = layer.fallback_sources;
  if (!sources || sources.length === 0) return null;

  return sources[sources.length - 1]?.name ?? null;
}

/**
 * The note for a cell's source code, naming the fallback that filled the cell in its chunk's
 * year. Code 1 is the main source and needs no note. Code 0 is outside the area or empty.
 */
export function fallbackNote(code: number | null, fallbackName: string | null): string | null {
  if (fallbackName === null || code === null) return null;
  if (code === 2) return fallbackName;
  if (code === 3) return `partly ${fallbackName}`;

  return null;
}
