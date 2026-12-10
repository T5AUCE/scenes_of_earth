import type { ExpressionSpecification } from "maplibre-gl";

import {
  allocate,
  BLEND,
  blendPair,
  type BlendPair,
  type Draw,
  layerDraws,
} from "./layers/allocate";
/** Resolve scene display choices and persist browser preferences independently of links. */
import {
  DEFAULT_DENSITY_RATIO,
  DENSITY_STEP_LOG2,
  MAX_DENSITY_LOG2,
  MIN_DENSITY_LOG2,
  quantiseDensity,
} from "./render/lattice";
import {
  classPaletteOptions,
  CONTOUR_COLORS,
  DEFAULT_CONTOUR_COLOR,
  DEFAULT_DOT_INK,
  DEFAULT_ISOTHERM_INK,
  fieldGradient,
  inkColor,
  inkFromLink,
  inkToLink,
} from "./render/palettes";
import { formatShowAs, parseShowAs, showAsOptions } from "./show-as";
import type {
  Bbox,
  DisplayTokens,
  EdgeSettings,
  LayerControl,
  LayerDisplay,
  LayerDoc,
} from "./types";
import { displayUnitFor, isUnitFor, unitOptions } from "./units";

const STORAGE_KEY = "soe.display.v1";
const EDGES_STORAGE_KEY = "soe.edges.v1";
const INK_STORAGE_KEY = "soe.ink.v1";
const OUTLINE_STORAGE_KEY = "soe.outline.v1";
const DENSITY_STORAGE_KEY = "soe.density.v1";
const UNITS_STORAGE_KEY = "soe.units.v1";
const SMOOTHING_STORAGE_KEY = "soe.smoothing.v1";
const MAP_DETAILS_STORAGE_KEY = "soe.map-details.v1";

const mapDetailsListeners = new Set<(shown: boolean) => void>();

const PALETTE_FIELDS = 2;
const INK_FIELDS = 2;
const DENSITY_FIELDS = 2;
const RANGE_FIELDS = 3;
const UNITS_FIELDS = 2;
const SIGNIFICANT_DIGITS = 3;
// log10 of an exact power of ten can land a hair above the integer and add a spurious decimal.
const LOG_ROUNDING_TOLERANCE = 1e-9;

/** The note shown when a link carries settings that this scene cannot use. */
export const DROPPED_NOTE = "Some display settings in this link don't apply to this scene.";

/** The tokens of a link without display settings. */
export const NO_TOKENS: DisplayTokens = {
  pal: "",
  range: "",
  off: "",
  as: "",
  ink: "",
  dens: "",
  units: "",
  outline: "",
  markers: "",
};

/** Default class edges keep a one-pixel anti-aliased border and preserve isolated cells. */
export const DEFAULT_EDGES: Readonly<EdgeSettings> = {
  rounding: 0.25,
  softnessCells: 0,
  outline: false,
};

/** Geology Edge smoothing rounds staircases over this many grid cells by default. */
export const GEOLOGY_SMOOTH_RADIUS_CELLS = 1.5;

/** The strongest rounding that retains small class patches. */
export const MAX_ROUNDING = 0.6;
/** The widest optional blend between class colours, in grid cells. */
export const MAX_SOFTNESS_CELLS = 1;
/** The widest Edge smoothing radius, in grid cells. */
export const MAX_SMOOTH_RADIUS_CELLS = 4;
const MAX_LEGACY_SOFTNESS_PX = 1.5; // old storage measured softness in screen pixels

interface StoredEdges {
  rounding?: unknown;
  softnessCells?: unknown;
  softnessPx?: unknown; // legacy field, in screen pixels
  outline?: unknown;
}

/** Read valid edge choices for one dataset without changing its shared-link display. */
export function loadStoredEdges(datasetId: string): EdgeSettings {
  const value = storedEdges()[datasetId];
  if (!value || typeof value.outline !== "boolean") return { ...DEFAULT_EDGES };

  const softnessCells = storedSoftness(value);
  if (softnessCells === null) return { ...DEFAULT_EDGES };

  // Stored Rounding is ignored because geology hides that control but keeps its default.
  if (isGeologyLayer(datasetId)) return { ...DEFAULT_EDGES, softnessCells, outline: value.outline };
  if (!isStoredRounding(value.rounding)) return { ...DEFAULT_EDGES };

  return { rounding: value.rounding, softnessCells, outline: value.outline };
}

function storedEdges(): Record<string, StoredEdges> {
  try {
    return readStoredRecord(EDGES_STORAGE_KEY) as Record<string, StoredEdges>;
  } catch {
    return {};
  }
}

function isStoredRounding(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_ROUNDING;
}

function storedSoftness(value: StoredEdges) {
  if (value.softnessCells !== undefined) {
    return isSoftness(value.softnessCells) ? value.softnessCells : null;
  }

  // Screen pixels and cells differ too much at zoom, so reset only the softness choice.
  return isLegacySoftness(value.softnessPx) ? 0 : null;
}

function isLegacySoftness(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= MAX_LEGACY_SOFTNESS_PX
  );
}

function isSoftness(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_SOFTNESS_CELLS
  );
}

/** Remember edge choices per dataset, leaving palette storage and share links untouched. */
export function storeEdges(datasetId: string, edges: EdgeSettings) {
  try {
    const stored = storedEdges();
    stored[datasetId] = edges;
    localStorage.setItem(EDGES_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Blocked storage must not prevent this visit's display changes.
  }
}

/** Return whether a layer smooths staircases over a wider radius than the legacy kernel. */
export function isGeologyLayer(datasetId: string): boolean {
  return datasetId === "geology" || datasetId === "geology_age";
}

/** The outline colours offered in the Area Outline editor, in menu order. */
export const OUTLINE_COLORS = [
  { name: "graphite", label: "Graphite", color: "#333333" },
  { name: "black", label: "Black", color: "#1f1f1f" },
  { name: "navy", label: "Navy", color: "#1a3658" },
  { name: "brown", label: "Brown", color: "#5b4636" },
  { name: "deep-red", label: "Deep red", color: "#7a2430" },
  { name: "white", label: "White", color: "#ffffff" },
];

/** The outline colour a scene has before the viewer chooses one. */
export const DEFAULT_OUTLINE_COLOR = "graphite";
/** The outline width in pixels before the viewer chooses one. */
export const DEFAULT_OUTLINE_WIDTH_PX = 1.5;
/** The thinnest area outline the slider offers, in pixels. */
export const MIN_OUTLINE_WIDTH_PX = 0.5;
/** The thickest area outline the slider offers, in pixels. */
export const MAX_OUTLINE_WIDTH_PX = 4;
/** The step of the area outline width slider, in pixels. */
export const OUTLINE_WIDTH_STEP_PX = 0.5;

/** The area outline's visibility, colour, and width. */
export interface OutlineState {
  shown: boolean;
  /** A preset name or a custom #rrggbb. */
  color: string;
  widthPx: number;
}

/** The outline a scene shows before stored or linked choices apply. */
export const DEFAULT_OUTLINE: OutlineState = {
  shown: true,
  color: DEFAULT_OUTLINE_COLOR,
  widthPx: DEFAULT_OUTLINE_WIDTH_PX,
};

const OUTLINE_HEX_PATTERN = /^#[0-9a-f]{6}$/;

/** The CSS colour of an outline preset name or custom #rrggbb, graphite for anything else. */
export function outlineCss(color: string): string {
  const preset = OUTLINE_COLORS.find(({ name }) => name === color);
  if (preset) return preset.color;
  if (OUTLINE_HEX_PATTERN.test(color)) return color;

  // The paint needs a valid CSS string, so an unknown name falls back to graphite, the first entry.
  return OUTLINE_COLORS[0].color;
}

// Lines widen with zoom the way basemap lines do, so a border stays visible when zoomed in.
const OUTLINE_RAMP_LOW_ZOOM = 5;
const OUTLINE_RAMP_MID_ZOOM = 8;
const OUTLINE_RAMP_HIGH_ZOOM = 12;
const OUTLINE_RAMP_TOP_ZOOM = 16;

// Each stop multiplies the slider width, so small source offsets hide inside a wider band.
const OUTLINE_RAMP_MID_GROWTH = 1.25;
const OUTLINE_RAMP_HIGH_GROWTH = 2;
const OUTLINE_RAMP_TOP_GROWTH = 2.5;

/** The slider width grown with zoom, so thin lines stay visible when zoomed in. */
export function outlineWidthRamp(widthPx: number, factor: number): ExpressionSpecification {
  const base = widthPx * factor;

  return [
    "interpolate",
    ["linear"],
    ["zoom"],
    OUTLINE_RAMP_LOW_ZOOM,
    base,
    OUTLINE_RAMP_MID_ZOOM,
    base * OUTLINE_RAMP_MID_GROWTH,
    OUTLINE_RAMP_HIGH_ZOOM,
    base * OUTLINE_RAMP_HIGH_GROWTH,
    OUTLINE_RAMP_TOP_ZOOM,
    base * OUTLINE_RAMP_TOP_GROWTH,
  ] as ExpressionSpecification;
}

/** Read the stored Edge smoothing radius without changing shared-link display. */
export function loadStoredSmoothing(datasetId: string): number {
  if (!isGeologyLayer(datasetId)) return 0;

  try {
    const value = readStoredRecord(SMOOTHING_STORAGE_KEY)[datasetId];
    if (isSmoothing(value)) return value;
  } catch {
    // Blocked storage falls back to the default below.
  }

  return GEOLOGY_SMOOTH_RADIUS_CELLS;
}

function isSmoothing(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= MAX_SMOOTH_RADIUS_CELLS
  );
}

/** Remember the Edge smoothing radius per dataset, leaving links untouched. */
export function storeSmoothing(datasetId: string, radiusCells: number): void {
  try {
    const stored = readStoredRecord(SMOOTHING_STORAGE_KEY);
    stored[datasetId] = radiusCells;
    localStorage.setItem(SMOOTHING_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Blocked storage must not prevent this visit's display changes.
  }
}

/** A marker pinned in a scene, with its coordinates and optional label. */
export interface Marker {
  letter: string; // A-J, owned by the marker for its life and the key of its pin colour
  lat: number; // rounded to 4 decimals, within ±90
  lng: number; // scene-frame longitude, canonical again when written
  label: string; // decoded and trimmed, empty when the pin shows its letter only
}

/** The most markers a link carries, one for each letter A-J. */
export const MAX_MARKERS = 10;

const MARKER_LETTERS = "ABCDEFGHIJ";

/** The most characters of a marker label that a link keeps. */
export const MARKER_LABEL_CHARS = 32;

/** The fixed pin colour by marker position, which links never store. */
export const MARKER_COLORS = [
  "#1f77b4",
  "#ff7f0e",
  "#2ca02c",
  "#d62728",
  "#9467bd",
  "#8c564b",
  "#e377c2",
  "#7f7f7f",
  "#bcbd22",
  "#17becf",
];

/** The letter at a position of the alphabet run, A at 0 through J at 9. */
export function markerLetter(index: number): string | undefined {
  if (index < 0 || index >= MAX_MARKERS) return undefined;

  return String.fromCharCode("A".charCodeAt(0) + index);
}

/** The pin colour of a letter's position, so a marker keeps its colour with its letter. */
export function markerColor(index: number): string | undefined {
  return MARKER_COLORS[index];
}

/** The position of a marker letter in A-J, or -1 for anything else. */
export function markerLetterIndex(letter: string): number {
  return MARKER_LETTERS.indexOf(letter);
}

/** The first letter no marker owns, so a new pin reuses the gap a delete left. */
export function lowestFreeLetter(markers: readonly Marker[]): string | undefined {
  const taken = new Set(markers.map((marker) => marker.letter));

  return Array.from(MARKER_LETTERS).find((letter) => !taken.has(letter));
}

/** Markers in letter order, which is the order links and windows list them. */
export function sortByLetter(markers: readonly Marker[]): Marker[] {
  return [...markers].sort(
    (first, second) => markerLetterIndex(first.letter) - markerLetterIndex(second.letter),
  );
}

/** The display choices of one scene that differ from the bundle's defaults. */
export interface SceneDisplay {
  layers: Record<string, LayerDisplay>;
  /** Parts switched off, named by their link unit. */
  off: Set<string>;
  /** Explicit Show as choices; a missing key means the auto rank decides. */
  showAs: Record<string, Draw>;
  /** The area outline's visibility, colour, and width. */
  outline: OutlineState;
  /** Markers pinned in the scene, each owning a letter A-J; empty when the link names none. */
  markers?: Marker[];
}

/** A scene's display state and whether part of the link had to be dropped. */
export interface ResolvedDisplay {
  display: SceneDisplay;
  dropped: boolean;
}

/** The palette a layer shows until the viewer chooses another. */
export function defaultPalette(layer: LayerDoc) {
  if (layer.style.kind === "terrain") return DEFAULT_CONTOUR_COLOR;
  if (layer.style.kind === "categorical") return layer.style.palette ?? "esa";

  // A field layer without a palette cannot be built, so the empty name only satisfies the type.
  return layer.style.palette ?? "";
}

/** The ink a layer's dots or isotherms take until the viewer chooses another, if it has any. */
export function defaultInk(layer: LayerDoc) {
  const { fallback } = layerDraws(layer);
  if (fallback === "dots") return DEFAULT_DOT_INK;

  return fallback === "isolines" ? DEFAULT_ISOTHERM_INK : undefined;
}

/** The terrain unit the scene shows, or metres when the scene has no terrain. */
export function elevationUnitFrom(display: SceneDisplay, layers: readonly LayerDoc[]): string {
  const terrain = layers.find((layer) => layer.style.kind === "terrain");
  if (!terrain) return "m";

  return display.layers[terrain.id]?.units ?? terrain.units;
}

/** Derive each layer's effective units without changing the scene display snapshot. */
export function displayUnitsFrom(
  display: SceneDisplay,
  layers: readonly LayerDoc[],
): Record<string, string> {
  return Object.fromEntries(
    layers.map((layer) => [layer.id, display.layers[layer.id]?.units ?? layer.units]),
  );
}

/** A dot-density slider whose value uses the same normalisation as a density in a link. */
export function densityControl(
  readDensity: () => number,
  set: (density: number) => void,
): LayerControl {
  return {
    label: "Dot density",
    hint: "Change dot density using slider",
    min: MIN_DENSITY_LOG2,
    max: MAX_DENSITY_LOG2,
    step: DENSITY_STEP_LOG2,
    get value() {
      const steps = Math.round(Math.log2(quantiseDensity(readDensity())) / DENSITY_STEP_LOG2);
      return steps * DENSITY_STEP_LOG2;
    },
    set: (value) => set(quantiseDensity(2 ** value)),
  };
}

/**
 * The decimals a custom range keeps. They match the precision of scaled integer values and
 * otherwise give the area's value span about three significant figures.
 */
export function rangeDecimals(layer: LayerDoc) {
  const scale = layer.arrays.value?.scale_factor;
  const resolution = scale ?? spanResolution(layer);
  return Math.max(0, Math.ceil(-Math.log10(resolution) - LOG_ROUNDING_TOLERANCE));
}

function spanResolution({ stats }: LayerDoc) {
  const { min, max } = (stats ?? {}) as Record<string, unknown>;
  const span = typeof min === "number" && typeof max === "number" ? max - min : 0;

  return span > 0 ? span / 10 ** (SIGNIFICANT_DIGITS - 1) : 1;
}

/** Return link units for the layer itself and each extra part. */
export function layerUnits(layer: LayerDoc) {
  return [layer.id, ...(layer.style.parts ?? []).map((part) => `${layer.id}.${part}`)];
}

/**
 * Resolve linked choices before browser preferences and bundle defaults.
 * A link with `as` is a complete Show as snapshot, so stored Show as choices are ignored for that
 * visit. Drop tokens that name nothing in the scene. Without a bbox every valid marker stays,
 * because the area it must fall in is not known yet.
 */
export function resolveDisplay(
  layers: LayerDoc[],
  tokens: DisplayTokens,
  stored: Record<string, string>,
  storedShowAs: Record<string, Draw> = {},
  storedInks: Record<string, string> = {},
  storedDensities: Record<string, number> = {},
  storedUnits: Record<string, string> = {},
  storedOutline: OutlineState | null = null,
  bbox?: Bbox,
): ResolvedDisplay {
  const display: SceneDisplay = {
    layers: {},
    off: new Set(),
    showAs: {},
    outline: { ...DEFAULT_OUTLINE },
  };
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  let dropped = false;

  const linked = new Map<string, string>();

  for (const fields of tokenFields(tokens.pal)) {
    const [id, palette] = fields;
    if (fields.length === PALETTE_FIELDS && isPaletteOf(byId.get(id), palette)) {
      linked.set(id, palette);
    } else {
      dropped = true;
    }
  }

  for (const layer of layers) {
    const remembered = stored[layer.id];
    const chosen = linked.get(layer.id) ?? (isPaletteOf(layer, remembered) ? remembered : null);
    if (chosen && chosen !== defaultPalette(layer)) {
      setLayerDisplay(display, layer.id, { palette: chosen });
    }
  }

  const linkedInks = new Map<string, string>();

  for (const fields of tokenFields(tokens.ink)) {
    const [id, value] = fields;
    const ink = fields.length === INK_FIELDS ? inkFromLink(value) : undefined;
    if (ink && hasInk(byId.get(id))) linkedInks.set(id, ink);
    else dropped = true;
  }

  for (const layer of layers) {
    const remembered = storedInks[layer.id];
    const chosen =
      linkedInks.get(layer.id) ?? (hasInk(layer) && inkColor(remembered ?? "") ? remembered : null);
    if (chosen && chosen !== defaultInk(layer)) {
      setLayerDisplay(display, layer.id, { ...display.layers[layer.id], ink: chosen });
    }
  }

  const linkedDensities = new Map<string, number>();

  for (const fields of tokenFields(tokens.dens)) {
    const [id, text] = fields;
    const density = fields.length === DENSITY_FIELDS ? densityOf(byId.get(id), text) : null;
    if (density === null) dropped = true;
    else linkedDensities.set(id, density);
  }

  for (const layer of layers) {
    const remembered = storedDensities[layer.id];
    const linked = linkedDensities.get(layer.id);
    const density =
      linked ?? (hasDots(layer) && remembered !== undefined ? quantiseDensity(remembered) : null);

    if (density !== null && density !== DEFAULT_DENSITY_RATIO) {
      setLayerDisplay(display, layer.id, { ...display.layers[layer.id], density });
    }
  }

  for (const fields of tokenFields(tokens.range)) {
    const [id, low, high] = fields;
    const range = fields.length === RANGE_FIELDS ? rangeOf(byId.get(id), low, high) : null;
    if (range) setLayerDisplay(display, id, { ...display.layers[id], range });
    else dropped = true;
  }

  const linkedUnits = new Map<string, string>();

  for (const fields of tokenFields(tokens.units ?? "")) {
    const [id, unit] = fields;
    if (fields.length === UNITS_FIELDS && isUnitFor(byId.get(id)?.units ?? "", unit)) {
      linkedUnits.set(id, unit);
    } else {
      dropped = true;
    }
  }

  for (const layer of layers) {
    const linked = linkedUnits.get(layer.id);
    const remembered = storedUnits[layer.id];
    const validRemembered =
      remembered !== undefined && isUnitFor(layer.units, remembered) ? remembered : null;
    const chosen = linked ?? validRemembered;

    if (chosen && chosen !== displayUnitFor(layer.units, undefined)) {
      setLayerDisplay(display, layer.id, { ...display.layers[layer.id], units: chosen });
    }
  }

  if (tokens.outline !== "") {
    const linked = outlineOf(tokens.outline);
    if (linked) display.outline = linked;
    else dropped = true;
  } else if (storedOutline && isOutlineState(storedOutline)) {
    display.outline = { ...storedOutline };
  }

  const parsed = parseMarkers(tokens.markers ?? "", bbox);
  display.markers = parsed.markers;
  if (parsed.dropped) dropped = true;

  const units = new Set(layers.flatMap(layerUnits));

  for (const unit of tokens.off.split(",").filter(Boolean)) {
    if (units.has(unit)) display.off.add(unit);
    else dropped = true;
  }

  const linkedShowAs = parseShowAs(tokens.as, layers, display.off);

  if (linkedShowAs.dropped) dropped = true;

  const pair = blendPair(layers);
  display.showAs =
    tokens.as === "" ? storedChoices(storedShowAs, layers, display.off) : linkedShowAs.showAs;

  if (display.showAs[BLEND] === "colour") addBlendHalves(display.off, pair);

  return { display, dropped };
}

/** Stored choices of a link without `as`, with the latest stored colour winning. */
function storedChoices(
  stored: Readonly<Record<string, Draw>>,
  layers: readonly LayerDoc[],
  off: ReadonlySet<string>,
): Record<string, Draw> {
  const showAs: Record<string, Draw> = {};
  const pair = blendPair(layers);

  for (const [unit, draw] of Object.entries(stored)) {
    if (!showAsOptions(unit, layers).includes(draw)) continue;
    // A link that switches off a blend half leaves the blend unusable for this visit.
    if (unit === BLEND && pair?.some((half) => off.has(half))) continue;

    setChoice(showAs, unit, draw);
  }

  return showAs;
}

function setChoice(showAs: Record<string, Draw>, unit: string, draw: Draw) {
  if (draw === "colour") {
    for (const [chosenUnit, chosenDraw] of Object.entries(showAs)) {
      if (chosenDraw === "colour" && chosenUnit !== unit) delete showAs[chosenUnit];
    }
  }
  showAs[unit] = draw;
}

function hasInk(layer: LayerDoc | undefined) {
  return layer !== undefined && defaultInk(layer) !== undefined;
}

function hasDots(layer: LayerDoc | undefined) {
  return layer !== undefined && layerDraws(layer).fallback === "dots";
}

function densityOf(layer: LayerDoc | undefined, text: string | undefined) {
  if (!hasDots(layer) || !text) return null;

  const density = Number(text);
  if (!Number.isFinite(density)) return null;

  return quantiseDensity(density);
}

function addBlendHalves(off: Set<string>, pair: BlendPair | null) {
  if (pair) off.add(pair[0]).add(pair[1]);
}

/**
 * The link parameters, each starting with `&`. Every layer with a menu names its palette so that
 * the receiver sees the sender's colours whatever palettes their browser remembers. Ranges, inks
 * and off parts appear only when they differ from the defaults. Every dot layer names its effective
 * density and every convertible layer names its effective units, and the outline always rides the
 * link, because an omitted default would let the receiver's stored choice win. Pinned markers
 * ride the link too, while an empty marker list writes nothing.
 */
export function formatDisplayParams(display: SceneDisplay, layers: LayerDoc[]) {
  const units = layers.flatMap(layerUnits);
  const on = new Set(units.filter((unit) => !display.off.has(unit)));
  const allocation = allocate(layers, on, display.showAs);
  const pair = blendPair(layers);
  const off = units.filter(
    (unit) => display.off.has(unit) && !(allocation.owner === BLEND && pair?.includes(unit)),
  );
  const markers = formatMarkers(display.markers ?? []);

  const parameters = {
    pal: layers.flatMap((layer) => {
      const palette = display.layers[layer.id]?.palette ?? defaultPalette(layer);
      return hasMenu(layer) && palette ? [`${layer.id}:${palette}`] : [];
    }),
    range: layers.flatMap(({ id }) => {
      const range = display.layers[id]?.range;
      return range ? [`${id}:${range[0]}:${range[1]}`] : [];
    }),
    off,
    as: formatShowAs(display, layers, allocation),
    ink: layers.flatMap(({ id }) => {
      const ink = display.layers[id]?.ink;
      return ink ? [`${id}:${inkToLink(ink)}`] : [];
    }),
    dens: layers.flatMap((layer) => {
      if (!hasDots(layer)) return [];

      const density = quantiseDensity(display.layers[layer.id]?.density ?? DEFAULT_DENSITY_RATIO);
      return [`${layer.id}:${density}`];
    }),
    units: layers.flatMap(({ id, units: native }) => {
      if (!unitOptions(native)) return [];

      const effective = display.layers[id]?.units ?? native;
      return [`${id}:${effective}`];
    }),
    outline: [
      (display.outline.shown ? "on" : "off")
        + `:${outlineToLink(display.outline.color)}:${display.outline.widthPx}`,
    ],
    markers: markers === "" ? [] : [markers],
  };

  return Object.entries(parameters)
    .filter(([, entries]) => entries.length > 0)
    .map(([key, entries]) => `&${key}=${entries.join(",")}`)
    .join("");
}

/** Replace a layer's overrides or remove its entry when no overrides remain. */
export function setLayerDisplay(display: SceneDisplay, layerId: string, layer: LayerDisplay) {
  const { palette, range, ink, density, units } = layer;

  if (!palette && !range && !ink && !density && !units) {
    delete display.layers[layerId];
    return;
  }

  display.layers[layerId] = {
    ...(palette && { palette }),
    ...(range && { range }),
    ...(ink && { ink }),
    ...(density && { density }),
    ...(units && { units }),
  };
}

/**
 * Record a menu change in the scene's display. Palette, ink and unit choices are remembered by
 * this browser, because a range belongs to the link and the visit.
 */
export function recordMenuChange(
  display: SceneDisplay,
  layerId: string,
  menu: {
    palette: string;
    defaultPalette: string;
    range?: { value: [number, number] | null };
    ink?: { value: string; defaultInk: string };
    units?: { value: string; defaultUnit: string };
  },
  changed: "palette" | "range" | "ink" | "units",
) {
  const palette = menu.palette === menu.defaultPalette ? undefined : menu.palette;
  const ink = menu.ink && menu.ink.value !== menu.ink.defaultInk ? menu.ink.value : undefined;
  const units =
    menu.units && menu.units.value !== menu.units.defaultUnit ? menu.units.value : undefined;
  setLayerDisplay(display, layerId, {
    ...display.layers[layerId],
    palette,
    range: menu.range?.value ?? undefined,
    ink,
    units: units ?? (menu.units ? undefined : display.layers[layerId]?.units),
  });

  if (changed === "palette") storePalette(layerId, palette ?? null);
  if (changed === "ink") storeInk(layerId, ink ?? null);
  if (changed === "units") storeUnits(layerId, units ?? null);
}

/** The palette names this browser remembers by layer id; empty when storage is unavailable. */
export function loadStoredPalettes(): Record<string, string> {
  return loadStoredNames(STORAGE_KEY);
}

/** Remember a layer's palette in this browser, or forget it when name is null. */
export function storePalette(layerId: string, name: string | null) {
  storeName(STORAGE_KEY, layerId, name);
}

/** The inks this browser remembers by layer id; empty when storage is unavailable. */
export function loadStoredInks(): Record<string, string> {
  return loadStoredNames(INK_STORAGE_KEY);
}

/** Remember a layer's ink in this browser, or forget it when ink is null. */
export function storeInk(layerId: string, ink: string | null) {
  storeName(INK_STORAGE_KEY, layerId, ink);
}

/** The display units this browser remembers by layer id; empty when storage is unavailable. */
export function loadStoredUnits(): Record<string, string> {
  return loadStoredNames(UNITS_STORAGE_KEY);
}

/** Remember a layer's display unit in this browser, or forget it when unit is null. */
export function storeUnits(layerId: string, unit: string | null) {
  storeName(UNITS_STORAGE_KEY, layerId, unit);
}

/** The stored area outline, or null when this browser remembers none or it is invalid. */
export function loadStoredOutline(): OutlineState | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(OUTLINE_STORAGE_KEY) ?? "null");

    return isOutlineState(parsed) ? { ...parsed } : null;
  } catch {
    return null;
  }
}

/** Remember the area outline in this browser. */
export function storeOutline(outline: OutlineState): void {
  try {
    localStorage.setItem(OUTLINE_STORAGE_KEY, JSON.stringify(outline));
  } catch {
    // Blocked storage must not prevent this visit's display changes.
  }
}

function isOutlineState(value: unknown): value is OutlineState {
  if (typeof value !== "object" || value === null) return false;
  const { shown, color, widthPx } = value as Record<string, unknown>;

  return typeof shown === "boolean" && isOutlineColor(color) && isOutlineWidth(widthPx);
}

function isOutlineColor(value: unknown): value is string {
  return (
    typeof value === "string"
    && (OUTLINE_COLORS.some(({ name }) => name === value) || OUTLINE_HEX_PATTERN.test(value))
  );
}

function isOutlineWidth(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isFinite(value)
    && value >= MIN_OUTLINE_WIDTH_PX
    && value <= MAX_OUTLINE_WIDTH_PX
  );
}

/** Whether scenes show the dense basemap details, off until the viewer opts in. */
export function loadMapDetailsShown(): boolean {
  try {
    return localStorage.getItem(MAP_DETAILS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/** Remember the dense detail choice in this browser, leaving share links untouched. */
export function storeMapDetailsShown(shown: boolean): void {
  try {
    localStorage.setItem(MAP_DETAILS_STORAGE_KEY, shown ? "true" : "false");
  } catch {
    // Blocked storage must not prevent this visit's display changes.
  }

  for (const listener of [...mapDetailsListeners]) {
    listener(shown);
  }
}

/** Follow dense detail changes while a scene is open and stop on cleanup. */
export function subscribeMapDetails(listener: (shown: boolean) => void): () => void {
  mapDetailsListeners.add(listener);

  return () => {
    mapDetailsListeners.delete(listener);
  };
}

/** The dot densities this browser remembers by layer id; empty when storage is unavailable. */
export function loadStoredDensities(): Record<string, number> {
  try {
    const parsed = readStoredRecord(DENSITY_STORAGE_KEY);

    return Object.fromEntries(
      Object.entries(parsed)
        .filter((entry): entry is [string, number] => isStoredDensity(entry[1]))
        .map(([layerId, density]) => [layerId, quantiseDensity(density)]),
    );
  } catch {
    return {};
  }
}

/** Remember a layer's dot density in this browser, or forget it when density is null. */
export function storeDensity(layerId: string, density: number | null) {
  try {
    const stored = loadStoredDensities();
    if (density === null) delete stored[layerId];
    else stored[layerId] = quantiseDensity(density);

    localStorage.setItem(DENSITY_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // The density still applies to this visit. A blocked store is not worth reporting.
  }
}

function isStoredDensity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function loadStoredNames(key: string): Record<string, string> {
  try {
    const parsed = readStoredRecord(key);

    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

// Write callers must retain their no-write path when reading or parsing storage throws.
function readStoredRecord(key: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
  return isRecord(parsed) ? parsed : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function storeName(key: string, layerId: string, name: string | null) {
  try {
    const stored = loadStoredNames(key);
    if (name) stored[layerId] = name;
    else delete stored[layerId];

    localStorage.setItem(key, JSON.stringify(stored));
  } catch {
    // The choice still applies to this visit. A blocked store is not worth reporting.
  }
}

function hasMenu(layer: LayerDoc) {
  return ["field", "categorical", "terrain"].includes(layer.style.kind);
}

function tokenFields(list: string) {
  return list
    .split(",")
    .filter(Boolean)
    .map((token) => token.split(":"));
}

function isPaletteOf(layer: LayerDoc | undefined, palette: string | undefined) {
  if (!layer || !palette) return false;

  switch (layer.style.kind) {
    case "field":
      return fieldGradient(palette) !== undefined;
    case "categorical":
      return classPaletteOptions(layer.id).some(({ name }) => name === palette);
    case "terrain":
      return CONTOUR_COLORS.some(({ name }) => name === palette);
    default:
      return false;
  }
}

// Link ranges keep their full precision, so a display-unit edit round trips exactly.
function rangeOf(layer: LayerDoc | undefined, lowText: string, highText: string) {
  if (layer?.style.kind !== "field" || !lowText || !highText) return null;

  const low = Number(lowText);
  const high = Number(highText);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low >= high) return null;

  return [low, high] as [number, number];
}

const OUTLINE_FIELDS = 3;
const OUTLINE_LINK_HEX_PATTERN = /^[0-9a-f]{6}$/;

function outlineFromLink(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (OUTLINE_LINK_HEX_PATTERN.test(value)) return `#${value}`;

  return OUTLINE_COLORS.some(({ name }) => name === value) ? value : undefined;
}

function outlineToLink(color: string): string {
  return color.replace("#", "");
}

function outlineOf(token: string): OutlineState | null {
  const last = token.split(",").pop() ?? "";
  const [shownText, colorText, widthText] = last.split(":");

  if (last.split(":").length !== OUTLINE_FIELDS) return null;
  if (shownText !== "on" && shownText !== "off") return null;

  const color = outlineFromLink(colorText);
  const width = Number(widthText);
  if (color === undefined || !isOutlineWidth(width)) return null;

  return { shown: shownText === "on", color, widthPx: quantiseOutlineWidth(width) };
}

function quantiseOutlineWidth(width: number): number {
  const steps = Math.round(width / OUTLINE_WIDTH_STEP_PX);

  return Math.min(
    MAX_OUTLINE_WIDTH_PX,
    Math.max(MIN_OUTLINE_WIDTH_PX, steps * OUTLINE_WIDTH_STEP_PX),
  );
}

const COORDINATE_PATTERN = /^-?\d+(\.\d+)?$/;
const MAX_READ_DECIMALS = 6;
const LINK_DECIMALS = 4;
const MAX_LATITUDE_DEG = 90;
const FULL_CIRCLE_DEG = 360;
const HALF_CIRCLE_DEG = 180;
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

/**
 * Read link markers against the scene bbox. Items are `C~lat:lng[:label]`, and the older
 * `lat:lng[:label]` still reads. Coordinates round to 4 decimals and labels decode to 32
 * characters, while anything malformed, outside the bbox or past the cap of ten drops with a
 * true flag for the shared note. Without a bbox every valid marker stays, because the area it
 * must fall in is not known yet. A marker with no letter, a bad letter or a letter an earlier
 * marker already owns takes the lowest letter that no marker in the link names.
 */
export function parseMarkers(raw: string, bbox?: Bbox): { markers: Marker[]; dropped: boolean } {
  const items: { letter: string | null; marker: Omit<Marker, "letter"> }[] = [];
  let dropped = false;

  for (const item of raw.split(",")) {
    if (item === "") continue;

    const { letter, body } = splitLetter(item);
    const marker = parseMarkerItem(body, bbox);

    if (!marker || items.length >= MAX_MARKERS) {
      dropped = true;
      continue;
    }

    items.push({ letter, marker });
  }

  return { markers: assignLetters(items), dropped };
}

// A letter prefix is one character and a tilde, which no coordinate can start with.
function splitLetter(item: string): { letter: string | null; body: string } {
  if (item[1] !== "~") return { letter: null, body: item };

  const letter = item[0];

  return { letter: markerLetterIndex(letter) >= 0 ? letter : null, body: item.slice(2) };
}

// The first marker to name a letter keeps it, and the others fill the letters left over in order.
function assignLetters(
  items: { letter: string | null; marker: Omit<Marker, "letter"> }[],
): Marker[] {
  const claimed = new Set<string>();
  const kept = items.map(({ letter }) => {
    if (letter === null || claimed.has(letter)) return null;

    claimed.add(letter);

    return letter;
  });
  const spare = Array.from(MARKER_LETTERS).filter((letter) => !claimed.has(letter));

  return sortByLetter(
    items.map(({ marker }, index) => ({ letter: kept[index] ?? spare.shift() ?? "", ...marker })),
  );
}

// Extra item fields are ignored, so a future fourth field still reads in an older link.
function parseMarkerItem(item: string, bbox: Bbox | undefined): Omit<Marker, "letter"> | null {
  const [latText, lngText, labelText] = item.split(":");
  const lat = readCoordinate(latText);
  const lng = readCoordinate(lngText);

  if (lat === null || lng === null) return null;
  if (Math.abs(lat) > MAX_LATITUDE_DEG) return null;

  const roundedLat = roundCoordinate(lat);
  const canonicalLng = canonicalLongitude(roundCoordinate(lng));
  const frameLng = roundCoordinate(bbox ? shiftIntoFrame(canonicalLng, bbox) : canonicalLng);
  if (bbox && !isInBbox(roundedLat, frameLng, bbox)) return null;

  const label = readMarkerLabel(labelText);
  if (label === null) return null;

  return { lat: roundedLat, lng: frameLng, label };
}

function readCoordinate(text: string | undefined): number | null {
  if (text === undefined || !COORDINATE_PATTERN.test(text)) return null;

  const fraction = text.split(".")[1];
  if (fraction !== undefined && fraction.length > MAX_READ_DECIMALS) return null;

  const value = Number(text);

  return Number.isFinite(value) ? value : null;
}

function roundCoordinate(value: number): number {
  const rounded = Number(value.toFixed(LINK_DECIMALS));

  return rounded === 0 ? 0 : rounded;
}

function canonicalLongitude(lng: number): number {
  if (lng >= -HALF_CIRCLE_DEG && lng < HALF_CIRCLE_DEG) return lng === 0 ? 0 : lng;

  const wrapped =
    ((((lng + HALF_CIRCLE_DEG) % FULL_CIRCLE_DEG) + FULL_CIRCLE_DEG) % FULL_CIRCLE_DEG)
    - HALF_CIRCLE_DEG;

  return wrapped === 0 ? 0 : wrapped;
}

// One shift of 360 degrees either way reaches every bbox, because no area spans that far.
function shiftIntoFrame(lng: number, bbox: Bbox): number {
  const [west, , east] = bbox;
  if (lng < west) return lng + FULL_CIRCLE_DEG;
  if (lng > east) return lng - FULL_CIRCLE_DEG;

  return lng;
}

function isInBbox(lat: number, lng: number, bbox: Bbox): boolean {
  const [west, south, east, north] = bbox;

  return lat >= south && lat <= north && lng >= west && lng <= east;
}

function readMarkerLabel(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return "";

  let decoded: string;
  try {
    decoded = decodeURIComponent(raw.replaceAll("+", " "));
  } catch {
    return null;
  }

  return normalizeMarkerLabel(decoded);
}

/** Strip controls, trim and keep 32 full characters for a marker label in links. */
function normalizeMarkerLabel(text: string): string {
  return truncateLabel(stripControls(text).trim());
}

// Truncation counts characters rather than UTF-16 units, so an emoji never splits in two.
function truncateLabel(text: string): string {
  let count = 0;
  let end = 0;

  while (end < text.length && count < MARKER_LABEL_CHARS) {
    const code = text.charCodeAt(end);
    end += code >= HIGH_SURROGATE_MIN && code <= HIGH_SURROGATE_MAX ? 2 : 1;
    count++;
  }

  return text.slice(0, end);
}

// Control characters never survive a link, so they are stripped before trimming.
function stripControls(text: string): string {
  let kept = "";

  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);

    if (code >= 32 && code !== 127) kept += text[index];
  }

  return kept;
}

/**
 * Write markers for a link as `C~lat:lng[:label]` in letter order, with 4 decimals and encoded
 * labels, so the receiver reads back the same pins. Longitudes return to canonical form because the loader shifts them again.
 */
export function formatMarkers(markers: readonly Marker[]): string {
  return sortByLetter(markers)
    .map(({ letter, lat, lng, label }) => {
      const rounded = canonicalLongitude(roundCoordinate(lng));
      const point = `${letter}~${formatCoordinate(lat)}:${formatCoordinate(rounded)}`;
      const name = normalizeMarkerLabel(label);

      return name === "" ? point : `${point}:${encodeURIComponent(name)}`;
    })
    .join(",");
}

function formatCoordinate(value: number): string {
  let text = value.toFixed(LINK_DECIMALS);
  if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");

  return text === "-0" ? "0" : text;
}
