/** Combine cached rainfall and temperature steps into a bivariate colour layer. */
import { readMask } from "../data";
import { rangeDecimals } from "../display-state";
import { makeHtmlElement } from "../html";
import { areaCell, lazyRead, ValueReader } from "../layer-readout";
import { bivariateLegend } from "../legend";
import {
  addImagePair,
  maxTextureSize,
  removeLayerAndSource,
  setImage,
  setPairOpacities,
  warmHiddenRaster,
} from "../map";
import {
  type BivariateAxis,
  lut2d,
  paintBivariateInSlices,
  stopsForRange,
} from "../render/colormap";
import { crossSampleTable, type SampleTable, sampleTable } from "../render/mercator";
import { RAIN_TEMPERATURE_GRID } from "../render/palettes";
import type { StepReader } from "../step-reader";
import { formatTime, latestOnly, stepAt } from "../timeline";
import type {
  LayerContext,
  LayerDoc,
  LayerReading,
  LayerView,
  ReadoutOptions,
  TimeDoc,
} from "../types";
import { displayStops } from "../units";
import { BLEND, type Draw, differingPeriodNote, missingStepNote } from "./allocate";
import { ImageCrossfade } from "./crossfade";
import { createSourceNoteReader, fieldReader } from "./field-reader";

const BLEND_OPACITY = 0.8;
const SMOOTH_NOTE = "for display; values are per cell";
// Painted pairs of steps stay for the readout, like the three steps a field view keeps.
const MAX_PAINTED_PAIRS = 3;

/** The title of the blended layer, as its card and the colour picker name it. */
export const BLEND_TITLE = "Rainfall + Temperature (Blended)";
const BLEND_COLORS = lut2d(RAIN_TEMPERATURE_GRID);

/** What the blend needs from the scene beyond its two layers. */
export interface BlendContext extends Pick<
  LayerContext,
  "map" | "openPiece" | "shift" | "slots" | "report"
> {
  /** The custom range set in a layer's menu, or null while its fitted range applies. */
  rangeOf(layerId: string): [number, number] | null;
  /** The display unit chosen in a layer's menu, or its native units. */
  unitsOf(layerId: string): string;
}

/** The blended layer, which repaints when a half's range changes. */
export interface BlendView extends LayerView {
  show(draw: Draw | null): void;
  restyle(): void;
  /** The ids of the two input layers whose steps the halves read, when known. */
  readonly inputIds?: readonly [string, string];
  /**
   * One reading per half that holds the pointer cell, for lenses that list every layer. It is
   * empty outside the area and while the data it needs is still loading.
   */
  readouts?(lng: number, lat: number, options?: ReadoutOptions): LayerReading[];
}

/** Paint rain as saturation and ink and temperature as warmth from the two layers' own steps. */
export function createBlendView(
  pair: readonly [LayerDoc, LayerDoc],
  context: BlendContext,
): BlendView {
  return new Blend(pair, context);
}

/** A layer of the blend with the step axis and cells under each pixel of the shared image. */
interface Half {
  layer: LayerDoc;
  time: TimeDoc;
  fitted: number[];
  table: SampleTable;
  reader: StepReader;
  values: ValueReader;
  notes: (step: number, cell: number) => string | null;
  mask: (onReady?: () => void) => ArrayLike<number> | null;
  maskPromise: Promise<ArrayLike<number> | null>;
  /** The shared mask fetch state, so failed reads stop instead of waiting forever. */
  maskState: "pending" | "loaded" | "failed";
}

class Blend implements BlendView {
  readonly parts;
  readonly inputIds: readonly [string, string];
  readonly options = [
    {
      label: "Smooth",
      note: SMOOTH_NOTE,
      initial: true,
      set: (on: boolean) => {
        for (const id of this.fadeIds) {
          this.context.map.setPaintProperty(id, "raster-resampling", on ? "linear" : "nearest");
        }
      },
    },
  ];
  readonly time = null;

  private readonly context: BlendContext;
  private readonly fadeIds = [`${BLEND}-series`, `${BLEND}-series-next`] as const;
  private readonly fade: ImageCrossfade<string>;
  private readonly halves: [Half, Half];
  private readonly width: number;
  private readonly height: number;
  private readonly legendBox = makeHtmlElement("div");
  private readonly noteBox = makeHtmlElement("div");
  private readonly drawLatest = latestOnly((time: string) => this.drawTime(time));
  private values: Float32Array[] | null = null;
  private isShown = false;
  private alive = true;
  // A slow read of an older step must not overwrite the one being displayed.
  private shownTime: string | null = null;
  private shownKey: string | null = null;
  private notedTime: string | null = null;
  // Accepted pairs stay for the readout until their image is evicted.
  private readonly paintedPairs = new Map<string, [Float32Array, Float32Array]>();
  private displayedSteps: [number, number] | null = null;
  private displayedKey: string | null = null;
  private readonly readoutRows: LayerReading[] = [];
  private readonly paintWaiting = new Set<() => void>();
  private readonly combined: LayerReading;
  private activePaint: AbortController | null = null;
  /** Pairs decoded for hidden Inspect and marker reads, kept apart from painted pairs. */
  private readonly silentPairs = new Map<string, [Float32Array | null, Float32Array | null]>();
  private readonly silentWaiting = new Map<string, Set<() => void>>();
  /** The hidden steps and key of the scrubber time, refreshed once per setTime. */
  private silentSteps: [number, number] | null = null;
  private readonly guardedReady = new WeakMap<() => void, () => void>();
  private silentKey: string | null = null;
  private readonly silentLoading: [LayerReading, LayerReading];
  private readonly silentMissing: [LayerReading, LayerReading];

  constructor([rain, temperature]: readonly [LayerDoc, LayerDoc], context: BlendContext) {
    this.context = context;

    const { map, openPiece, shift, slots } = context;
    // Evicted images drop their value pairs, so hiding keeps the pairs it still shows.
    this.fade = new ImageCrossfade(
      BLEND_OPACITY,
      {
        setImage: (slot, image) => setImage(map, this.fadeIds[slot], image),
        setOpacities: (opacities) => setPairOpacities(map, this.fadeIds, opacities),
      },
      (key) => this.paintedPairs.delete(key),
    );

    const finer = rain.grid.res <= temperature.grid.res ? rain : temperature;
    const table = sampleTable(finer.grid, maxTextureSize(map), { preserveCoverage: true });
    this.width = table.width;
    this.height = table.height;

    const halfOf = (layer: LayerDoc): Half => {
      if (!layer.time || !layer.style.stops) {
        throw new Error(`Layer "${layer.id}" needs stops and a time axis for the blend`);
      }

      const half: Half = {
        layer,
        time: layer.time,
        fitted: layer.style.stops,
        table: layer === finer ? table : crossSampleTable(table, finer.grid, layer.grid),
        reader: fieldReader(layer, openPiece),
        values: new ValueReader(layer.title, layer.units, rangeDecimals(layer)),
        notes: createSourceNoteReader(layer, openPiece),
        mask: () => null,
        maskPromise: Promise.resolve(null),
        maskState: "pending",
      };
      half.maskPromise = openPiece(layer.data.href)
        .then((opened) => readMask(opened, layer))
        .then(
          (mask) => {
            half.maskState = "loaded";
            return mask;
          },
          () => {
            half.maskState = "failed";
            return null;
          },
        );
      half.mask = lazyRead(() => half.maskPromise);
      return half;
    };
    this.halves = [halfOf(rain), halfOf(temperature)];
    this.inputIds = [rain.id, temperature.id];
    this.combined = { title: BLEND_TITLE, text: "", unit: "", sourceNote: null };
    this.silentLoading = this.halves.map((half) => ({
      title: half.layer.title,
      text: "Loading",
      unit: "",
      sourceNote: null,
    })) as [LayerReading, LayerReading];
    this.silentMissing = this.halves.map((half) => ({
      title: half.layer.title,
      text: "No data",
      unit: "",
      sourceNote: null,
    })) as [LayerReading, LayerReading];

    addImagePair(map, this.fadeIds, finer.grid.bbox, shift, slots.fill, {
      "raster-resampling": "linear",
    });

    this.noteBox.className = "option-note";
    this.noteBox.hidden = true;
    this.parts = [
      { id: BLEND, label: BLEND_TITLE, layerIds: [...this.fadeIds], note: this.noteBox },
    ];
    this.showLegend();
  }

  setTime(time: string) {
    this.shownTime = time;
    this.silentSteps = this.stepsAt(time);
    this.silentKey = this.keyAt(time);
    this.refresh();
  }

  setFrame(time: string, next: string, mix: number) {
    if (time !== this.shownTime) {
      this.setTime(time);
      return;
    }

    if (!this.isShown) return;

    const nextKey = this.keyAt(next);
    const fromKey = this.keyAt(time);
    if (this.fade.frame(fromKey, nextKey, mix)) {
      // The picture shows the incoming step from the fade midpoint on, once that step is painted.
      const isNextHeld = nextKey === null || this.fade.holds(nextKey);
      const showingNext = mix >= 0.5 && isNextHeld;
      this.displayedSteps = showingNext ? this.stepsAt(next) : this.stepsAt(time);
      this.displayedKey = showingNext ? nextKey : fromKey;
    }

    const dominant = mix < 0.5 ? time : next;

    if (dominant !== this.notedTime) this.showNotes(dominant);
    if (nextKey !== null) this.fade.prepare(nextKey, () => this.loadNext(next));
  }

  isFrameReady(time: string, next: string) {
    return !this.isShown || this.fade.isReady(this.keyAt(time), this.keyAt(next));
  }

  async prepare(time: string): Promise<void> {
    const steps = this.stepsAt(time);
    if (steps[0] < 0 || steps[1] < 0) return;

    await this.readSteps(steps, false);
  }

  /**
   * Prepare the opening time so the flight never pays for its paint.
   * Playback keeps using prepare, so this never changes its contract.
   */
  async prepareEntry(time: string | null, signal?: AbortSignal): Promise<void> {
    if (time === null || !this.alive || !this.isShown || this.shownTime === null) return;
    if (time !== this.shownTime || signal?.aborted) return;

    const requestTime = time;
    const stops = this.halves.map((half) => this.nativeStops(half));
    const steps = this.stepsAt(time);
    if (steps[0] < 0 || steps[1] < 0 || !this.alive) return;

    const values = await this.readSteps(steps, false);

    if (!this.alive || signal?.aborted || !this.isShown || requestTime !== this.shownTime) return;
    if (
      !sameStops(
        stops,
        this.halves.map((half) => this.nativeStops(half)),
      )
    )
      return;

    const key = this.keyAt(requestTime)!;

    if (this.fade.holds(key)) {
      for (const id of this.fadeIds) await warmHiddenRaster(this.context.map, id, signal);
      return;
    }

    this.activePaint?.abort();
    this.activePaint = null;

    const image = await this.paintStepImage(values, stops, signal);

    if (!this.alive || signal?.aborted || !this.isShown || requestTime !== this.shownTime) return;
    if (
      !sameStops(
        stops,
        this.halves.map((half) => this.nativeStops(half)),
      )
    )
      return;

    this.keepPaint(key, values);
    this.displayedSteps = this.stepsAt(requestTime);
    this.displayedKey = key;
    this.fade.show(key, () => image);
    this.notifyPaintWaiting();

    // The hidden sources prepare under the zoom gate, so the first visible render skips them.
    for (const id of this.fadeIds) await warmHiddenRaster(this.context.map, id, signal);

    if (!this.alive || signal?.aborted || !this.isShown || requestTime !== this.shownTime) return;

    await yieldEntryFrame(signal);
  }

  maxLookahead() {
    return Math.min(...this.halves.map(({ reader }) => reader.maxLookahead()));
  }

  release() {
    this.halves.forEach(({ reader }) => reader.release());
  }

  setPlaying(isPlaying: boolean) {
    this.halves.forEach(({ reader }) => reader.setPlaying(isPlaying));
  }

  show(draw: Draw | null) {
    this.isShown = draw === "colour";
    this.refresh();
  }

  restyle() {
    this.showLegend();
    this.activePaint?.abort();
    this.activePaint = null;
    this.fade.invalidate();

    if (this.values && this.shownKey !== null && this.shownTime !== null) {
      const stops = this.halves.map((half) => this.nativeStops(half));
      const controller = new AbortController();
      this.activePaint = controller;
      void this.paint(this.values, this.shownKey, stops, this.shownTime, controller.signal).finally(
        () => {
          if (this.activePaint === controller) this.activePaint = null;
        },
      );
    }
  }

  legend() {
    return this.legendBox;
  }

  /**
   * One reading per half that holds the pointer cell, reusing one reading per half like the
   * field views do. Halves outside the area or still loading report nothing.
   */
  readouts(lng: number, lat: number, options?: ReadoutOptions): LayerReading[] {
    const showHidden = options?.showHidden === true;
    if (!this.isShown) {
      if (!showHidden) {
        this.readoutRows.length = 0;
        return this.readoutRows;
      }
      return this.silentReadouts(lng, lat, options);
    }
    const steps = this.displayedSteps;
    const key = this.displayedKey;
    this.readoutRows.length = 0;

    const pair = key === null ? undefined : this.paintedPairs.get(key);
    if (!steps || !pair) {
      if (options?.onReady) this.paintWaiting.add(options.onReady);
      if (options?.reportMissing) {
        const shown = this.shownTime === null ? null : this.stepsAt(this.shownTime);
        this.pushMissingSteps(steps ?? shown, lng, lat, options);
      }
      return this.readoutRows;
    }

    for (let index = 0; index < this.halves.length; index++) {
      const half = this.halves[index];
      const step = steps[index];
      if (step < 0) {
        this.pushMissingStep(index, lng, lat, options);
        continue;
      }

      const mask = half.mask();
      const cell =
        mask === null ? null : areaCell(half.layer.grid, this.context.shift, lng, lat, mask);
      if (cell === null) continue;

      this.readoutRows.push(
        half.values.read(
          pair[index],
          cell,
          this.context.unitsOf(half.layer.id),
          half.notes(step, cell),
        ),
      );
    }

    return this.readoutRows;
  }

  // Only a marker asks for these, since it keeps a half's last value until told it has none.
  private pushMissingStep(index: number, lng: number, lat: number, options?: ReadoutOptions) {
    if (!options?.reportMissing) return;

    const half = this.halves[index];
    const mask = half.mask(this.whileAlive(options.onReady));
    const cell =
      mask === null ? null : areaCell(half.layer.grid, this.context.shift, lng, lat, mask);
    if (cell !== null) this.readoutRows.push(this.silentMissing[index]);
  }

  // A half's mask keeps its waiting list after destroy, so a wait must check the layer lives.
  private whileAlive(onReady?: () => void) {
    if (!onReady) return undefined;

    let guarded = this.guardedReady.get(onReady);
    if (!guarded) {
      guarded = () => {
        if (this.alive) onReady();
      };
      this.guardedReady.set(onReady, guarded);
    }

    return guarded;
  }

  private pushMissingSteps(
    steps: [number, number] | null,
    lng: number,
    lat: number,
    options?: ReadoutOptions,
  ) {
    if (!options?.reportMissing || !steps) return;

    for (let index = 0; index < steps.length; index++) {
      if (steps[index] < 0) this.pushMissingStep(index, lng, lat, options);
    }
  }

  // Hidden reads decode without drawing, notifying only for the current time.
  private silentReadouts(lng: number, lat: number, options?: ReadoutOptions): LayerReading[] {
    const onReady = options?.onReady;
    this.readoutRows.length = 0;
    const time = this.shownTime;
    if (time === null || !this.alive) return this.readoutRows;

    const steps = this.silentSteps;
    const key = this.silentKey;
    if (!steps) return this.readoutRows;
    if (key === null) {
      this.pushMissingSteps(steps, lng, lat, options);
      return this.readoutRows;
    }

    const pair = this.silentPairs.get(key);
    if (!pair) {
      // Masks that already failed end their halves at once, with nothing left to wait for.
      if (this.halves.every((half, index) => steps[index] < 0 || half.maskState === "failed")) {
        for (let index = 0; index < this.halves.length; index++) {
          if (steps[index] < 0) {
            this.pushMissingStep(index, lng, lat, options);
            continue;
          }
          this.readoutRows.push(this.silentMissing[index]);
        }
        return this.readoutRows;
      }

      let waiting = this.silentWaiting.get(key);
      if (!waiting) {
        waiting = new Set();
        this.silentWaiting.set(key, waiting);
        void this.loadSilent(key, steps, time);
      }
      if (onReady) waiting.add(onReady);

      for (let index = 0; index < this.halves.length; index++) {
        if (steps[index] < 0) {
          this.pushMissingStep(index, lng, lat, options);
          continue;
        }
        const half = this.halves[index];
        // A rejected mask never loads, so that half ends there instead of waiting forever.
        if (half.maskState === "failed") {
          this.readoutRows.push(this.silentMissing[index]);
          continue;
        }
        // Masks start beside the step reads, so one flush warms both together.
        half.mask(onReady);
        this.readoutRows.push(this.silentLoading[index]);
      }
      return this.readoutRows;
    }

    for (let index = 0; index < this.halves.length; index++) {
      const half = this.halves[index];
      const step = steps[index];
      if (step < 0) {
        this.pushMissingStep(index, lng, lat, options);
        continue;
      }

      if (half.maskState === "failed") {
        this.readoutRows.push(this.silentMissing[index]);
        continue;
      }
      const mask = half.mask(onReady);
      const cell =
        mask === null ? null : areaCell(half.layer.grid, this.context.shift, lng, lat, mask);
      if (cell === null) continue;

      const values = pair[index];
      if (values === null) {
        this.readoutRows.push(this.silentMissing[index]);
        continue;
      }

      this.readoutRows.push(
        half.values.read(values, cell, this.context.unitsOf(half.layer.id), half.notes(step, cell)),
      );
    }

    return this.readoutRows;
  }

  private async loadSilent(key: string, steps: [number, number], time: string): Promise<void> {
    const loaded = await Promise.all(
      this.halves.map(async (half, index) => {
        try {
          const [values] = await Promise.all([
            half.reader.read(steps[index], false),
            half.maskPromise,
          ]);
          return values;
        } catch {
          return null;
        }
      }),
    );

    if (!this.alive) {
      this.silentWaiting.delete(key);
      return;
    }

    const pair = loaded as [Float32Array | null, Float32Array | null];
    this.silentPairs.delete(key);
    this.silentPairs.set(key, pair);

    for (const kept of this.silentPairs.keys()) {
      if (this.silentPairs.size <= MAX_PAINTED_PAIRS) break;
      if (kept !== this.keyAt(this.shownTime ?? "")) this.silentPairs.delete(kept);
    }

    // Stale completions drop waiting entries, so revisits start a new load.
    const waiting = this.silentWaiting.get(key);
    this.silentWaiting.delete(key);
    if (time !== this.shownTime || !waiting) return;

    for (const notify of waiting) notify();
  }

  /**
   * The halves combined into one row for callers that hold a single reading. Lenses prefer
   * readouts, which keep each half's own title, unit and fallback note.
   */
  readout(lng: number, lat: number): LayerReading | null {
    const rows = this.readouts(lng, lat);
    if (rows.length === 0) return null;

    let text = "";
    let unit = "";
    let notes = "";
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const gap = index === 0 ? "" : " · ";
      text += gap + row.text;
      if (row.unit !== "") unit += (unit === "" ? "" : " · ") + row.unit;
      if (row.sourceNote !== null && !hasNote(rows, index, row.sourceNote)) {
        notes += (notes === "" ? "" : " · ") + row.sourceNote;
      }
    }
    this.combined.text = text;
    this.combined.unit = unit;
    this.combined.sourceNote = notes === "" ? null : notes;

    return this.combined;
  }

  destroy() {
    this.alive = false;
    this.displayedSteps = null;
    this.displayedKey = null;
    this.paintedPairs.clear();
    this.silentPairs.clear();
    this.silentWaiting.clear();
    this.paintWaiting.clear();
    this.readoutRows.length = 0;
    this.activePaint?.abort();
    this.activePaint = null;
    this.fade.invalidate();

    for (const id of this.fadeIds) removeLayerAndSource(this.context.map, id);
  }

  private refresh() {
    if (!this.isShown || this.shownTime === null) {
      this.displayedSteps = null;
      this.displayedKey = null;
      this.hide();
      return;
    }

    // A painted image shows at once, so a pause never waits on the decoded values.
    const key = this.keyAt(this.shownTime);
    const selected = key !== null && this.fade.select(key);

    if (!selected) {
      this.displayedSteps = null;
      this.displayedKey = null;
      this.hide();
    } else {
      this.values = null;
      this.displayedSteps = this.stepsAt(this.shownTime);
      this.displayedKey = key;
    }

    void this.drawLatest(this.shownTime);
  }

  private hide() {
    this.hideImage();
    this.notedTime = null;
    this.noteBox.hidden = true;
  }

  private hideImage() {
    this.values = null;
    this.fade.hide();
  }

  private async drawTime(time: string) {
    if (!this.isCurrent(time)) return;

    if (this.showNotes(time)) {
      this.hideImage();
      return;
    }

    try {
      const steps = this.stepsAt(time);
      const stops = this.halves.map((half) => this.nativeStops(half));
      const requestTime = time;
      const requestKey = this.keyAt(time)!;
      this.activePaint?.abort();

      const controller = new AbortController();
      this.activePaint = controller;

      let values: Float32Array[];

      try {
        values = await this.readSteps(steps);
      } catch (error) {
        if (this.activePaint === controller) this.activePaint = null;
        throw error;
      }

      if (!this.isCurrent(requestTime)) {
        if (this.activePaint === controller) this.activePaint = null;
        return;
      }

      if (
        !sameStops(
          stops,
          this.halves.map((half) => this.nativeStops(half)),
        )
      ) {
        if (this.activePaint === controller) this.activePaint = null;
        return;
      }

      try {
        await this.paint(values, requestKey, stops, requestTime, controller.signal);
      } finally {
        if (this.activePaint === controller) this.activePaint = null;
      }

      this.halves.forEach(({ reader, time: axis }, index) => {
        reader.prime(steps[index], axis.values.length - 1);
      });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return;
      // An error for a step the user has already left is no longer relevant.
      if (!this.isCurrent(time)) return;

      this.hide();
      this.context.report(error);
    }
  }

  /** Sets the note for a time and returns whether a half has no step there. */
  private showNotes(time: string) {
    const steps = this.stepsAt(time);
    const label = formatTime(
      time,
      this.halves.map(({ time: axis }) => axis.step),
    );
    const missing = missingStepNote(
      this.halves.map(({ layer }, index) => ({ title: layer.title, step: steps[index] })),
      label,
    );
    const note = missing ?? differingPeriodNote(this.periodsAt(steps));

    this.notedTime = time;
    this.noteBox.textContent = note ?? "";
    this.noteBox.hidden = note === null;

    return missing !== null;
  }

  private periodsAt(steps: number[]) {
    return this.halves.map(({ layer, time: axis }, index) => ({
      title: layer.title,
      period: formatTime(axis.values[steps[index]], [axis.step]),
    }));
  }

  private isCurrent(time: string) {
    return this.alive && this.isShown && time === this.shownTime;
  }

  private async paint(
    values: Float32Array[],
    key: string,
    stops: number[][],
    requestTime: string,
    signal?: AbortSignal,
  ) {
    this.values = values;
    this.shownKey = key;

    let image: ImageData;

    try {
      image = await this.paintStepImage(values, stops, signal);
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return;

      throw error;
    }

    if (signal?.aborted) return;
    if (!this.alive || !this.isShown || this.shownTime !== requestTime) return;
    if (this.keyAt(this.shownTime) !== key) return;
    if (
      !sameStops(
        stops,
        this.halves.map((half) => this.nativeStops(half)),
      )
    )
      return;

    this.keepPaint(key, values);
    this.displayedSteps = this.stepsAt(requestTime);
    this.displayedKey = key;
    this.fade.show(key, () => image);
    this.notifyPaintWaiting();
  }

  private notifyPaintWaiting() {
    const waiting = [...this.paintWaiting];
    this.paintWaiting.clear();
    for (const onReady of waiting) onReady();
  }

  /** Paint both inputs through the shared sliced painter used to prepare scene entry. */
  private paintStepImage(
    values: Float32Array[],
    stops: number[][],
    signal?: AbortSignal,
  ): Promise<ImageData> {
    const [rain, temperature] = this.halves.map((half, index): BivariateAxis => ({
      values: values[index],
      table: half.table,
      stops: stops[index],
    }));

    return paintBivariateInSlices(rain, temperature, BLEND_COLORS, signal).then(
      (rgba) => new ImageData(rgba, this.width, this.height),
    );
  }

  // A painted pair stays for the readout, evicting the least recently used one past three.
  private keepPaint(key: string, values: Float32Array[]) {
    const pair = values as [Float32Array, Float32Array];
    this.paintedPairs.delete(key);
    this.paintedPairs.set(key, pair);

    for (const kept of this.paintedPairs.keys()) {
      if (this.paintedPairs.size <= MAX_PAINTED_PAIRS) break;
      if (kept !== this.displayedKey && !this.fade.holds(kept)) this.paintedPairs.delete(kept);
    }
  }

  private async loadNext(time: string) {
    const stops = this.halves.map((half) => this.nativeStops(half));
    const key = this.keyAt(time);
    const values = await this.readSteps(this.stepsAt(time), false);
    if (key !== null) this.keepPaint(key, values);
    const image = await this.paintStepImage(values, stops, undefined);

    return () => image;
  }

  private readSteps(steps: number[], isUrgent = true) {
    return Promise.all(this.halves.map(({ reader }, index) => reader.read(steps[index], isUrgent)));
  }

  private stepsAt(time: string): [number, number] {
    return this.halves.map(({ time: axis }) => stepAt(axis.values, axis.end, time)) as [
      number,
      number,
    ];
  }

  // The blend fades only between times where both halves have a step.
  private keyAt(time: string) {
    const steps = this.stepsAt(time);

    return steps.some((step) => step < 0) ? null : steps.join(":");
  }

  private nativeStops({ layer, fitted }: Half) {
    return stopsForRange(fitted, this.context.rangeOf(layer.id));
  }

  private showLegend() {
    const [rain, temperature] = this.halves.map((half) => ({
      title: half.layer.title,
      units: this.context.unitsOf(half.layer.id),
      stops: displayStops(
        this.nativeStops(half),
        half.layer.units,
        this.context.unitsOf(half.layer.id),
        rangeDecimals(half.layer),
      ),
      isBottomOpen: this.context.rangeOf(half.layer.id) !== null,
    }));
    const isFitted = this.halves.every(({ layer }) => this.context.rangeOf(layer.id) === null);

    this.legendBox.replaceChildren(bivariateLegend(BLEND_COLORS, rain, temperature, isFitted));
  }
}

/** Wait a frame so the preparing note paints before heavy work continues. */
function yieldEntryFrame(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(cancelError());

  return new Promise((done, fail) => {
    const onFrame = () => {
      signal?.removeEventListener("abort", onAbort);
      done();
    };
    const onAbort = () => fail(cancelError());
    signal?.addEventListener("abort", onAbort, { once: true });

    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(onFrame);
      return;
    }

    setTimeout(onFrame, 0);
  });
}

function sameStops(first: number[][], second: number[][]): boolean {
  return (
    first.length === second.length
    && first.every(
      (stops, index) =>
        stops.length === second[index].length
        && stops.every((stop, stopIndex) => stop === second[index][stopIndex]),
    )
  );
}

// A repeated fallback name joins once, so shared sources name themselves a single time.
function hasNote(rows: readonly LayerReading[], index: number, note: string): boolean {
  for (let seen = 0; seen < index; seen++) {
    if (rows[seen].sourceNote === note) return true;
  }

  return false;
}

function cancelError(): Error {
  const error = new Error("Entry preparation was cancelled");
  error.name = "AbortError";

  return error;
}
