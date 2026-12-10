import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";

import { BLEND } from "./layers/allocate.ts";
import { inkPaint } from "./render/palettes.ts";
import type { DisplayTokens, LayerDoc } from "./types.ts";

const sourceRoot = new URL("./", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith(".")) {
      if (specifier.endsWith(".ts")) return next(specifier, context);
      return next(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const {
  DEFAULT_EDGES,
  DEFAULT_OUTLINE,
  densityControl,
  displayUnitsFrom,
  elevationUnitFrom,
  formatDisplayParams,
  formatMarkers,
  GEOLOGY_SMOOTH_RADIUS_CELLS,
  isGeologyLayer,
  loadStoredInks,
  loadStoredPalettes,
  loadStoredEdges,
  loadStoredDensities,
  loadStoredOutline,
  loadStoredSmoothing,
  loadStoredUnits,
  loadMapDetailsShown,
  markerColor,
  lowestFreeLetter,
  markerLetter,
  MAX_MARKERS,
  MARKER_COLORS,
  NO_TOKENS,
  OUTLINE_COLORS,
  outlineCss,
  outlineWidthRamp,
  parseMarkers,
  sortByLetter,
  rangeDecimals,
  recordMenuChange,
  resolveDisplay,
  setLayerDisplay,
  storeInk,
  storeMapDetailsShown,
  storeOutline,
  storePalette,
  storeEdges,
  storeDensity,
  storeSmoothing,
  subscribeMapDetails,
} = await import("./display-state.ts");
const { choose, toggle } = await import("./show-as.ts");
const { DENSITY_STEP_LOG2, MAX_DENSITY_RATIO, MIN_DENSITY_RATIO, quantiseDensity } =
  await import("./render/lattice.ts").finally(() => hooks.deregister());

const LAYERS = [
  {
    id: "chirps_monthly",
    style: {
      kind: "field",
      encodings: ["ramp", "dots", "isolines", "chroma"],
      palette: "ink-blue",
    },
    arrays: { value: { scale_factor: 0.1 } },
  },
  {
    id: "esa_worldcover",
    style: { kind: "categorical", encodings: ["fill"], palette: "painted" },
    arrays: {},
  },
  {
    id: "terrain",
    style: { kind: "terrain", encodings: ["shade"], parts: ["contours"] },
    arrays: {},
  },
] as unknown as LayerDoc[];

const TEMPERATURE = {
  id: "era5land_temperature",
  style: { kind: "field", encodings: ["ramp", "isolines", "warmth"], palette: "climate" },
  arrays: { value: { scale_factor: 0.1 } },
} as unknown as LayerDoc;
const COLOUR_LAYERS = [...LAYERS, TEMPERATURE];
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

afterEach(() => {
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("the link beats storage and storage beats the bundle's defaults", () => {
  const stored = { chirps_monthly: "batlow", terrain: "grey" };
  const tokens = { ...NO_TOKENS, pal: "chirps_monthly:cividis" };
  const { display, dropped } = resolveDisplay(LAYERS, tokens, stored);

  assert.equal(dropped, false);
  assert.deepEqual(display.layers, {
    chirps_monthly: { palette: "cividis" },
    terrain: { palette: "grey" },
  });
});

test("opening display and Show as links never writes or removes stored preferences", () => {
  const writes: string[] = [];
  useStorage({
    setItem: (key: string) => writes.push(key),
    removeItem: (key: string) => writes.push(key),
  });

  const tokens = { ...NO_TOKENS, pal: "chirps_monthly:batlow", off: "terrain" };
  resolveDisplay(LAYERS, tokens, {});
  resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, as: "chirps_monthly:colour" },
    {},
    { era5land_temperature: "colour" },
  );

  assert.deepEqual(writes, []);
});

test("linked as beats stored as which beats auto", () => {
  const linked = resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, as: "chirps_monthly:colour" },
    {},
    { era5land_temperature: "dots" },
  );

  assert.deepEqual(linked.display.showAs, { chirps_monthly: "colour" });

  const remembered = resolveDisplay(
    COLOUR_LAYERS,
    NO_TOKENS,
    {},
    { era5land_temperature: "colour" },
  );

  assert.deepEqual(remembered.display.showAs, { era5land_temperature: "colour" });

  const auto = resolveDisplay(COLOUR_LAYERS, NO_TOKENS, {});

  assert.deepEqual(auto.display.showAs, {});
  assert.ok(
    formatDisplayParams(auto.display, COLOUR_LAYERS).includes(
      "&as=chirps_monthly:dots,era5land_temperature:colour",
    ),
  );
});

test("a stored choice absent from the scene is ignored", () => {
  const missing = resolveDisplay(COLOUR_LAYERS, NO_TOKENS, {}, { nowhere: "colour" });
  const noPair = resolveDisplay(LAYERS, NO_TOKENS, {}, { blend: "colour" });

  assert.deepEqual(missing.display.showAs, {});
  assert.deepEqual(noPair.display.showAs, {});
});

test("a link keeps its explicit choice off while another unit uses colour", () => {
  const { display } = resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, as: "chirps_monthly:colour", off: "chirps_monthly" },
    {},
  );

  assert.deepEqual(display.showAs, { chirps_monthly: "colour" });
  assert.ok(display.off.has("chirps_monthly"));

  const text = formatDisplayParams(display, COLOUR_LAYERS);

  assert.ok(text.includes("&off=chirps_monthly"));
  assert.ok(text.includes("&as=chirps_monthly:colour,era5land_temperature:colour"));
});

test("a link that switches off a blend half ignores a stored blend", () => {
  const pair = [LAYERS[0], TEMPERATURE];
  const { display } = resolveDisplay(
    pair,
    { ...NO_TOKENS, off: "chirps_monthly,era5land_temperature" },
    {},
    { blend: "colour" },
  );

  assert.deepEqual(display.showAs, {});
  assert.deepEqual([...display.off], ["chirps_monthly", "era5land_temperature"]);
  assert.equal(formatDisplayParams(display, pair).includes("as="), false);
});

test("picking blend turns both halves off", () => {
  const next = choose({ showAs: {}, off: new Set() }, BLEND, "colour", COLOUR_LAYERS);

  assert.deepEqual(next.showAs, { blend: "colour" });
  assert.deepEqual([...next.off], ["chirps_monthly", "era5land_temperature"]);
});

test("switching blend off restores both halves", () => {
  const next = toggle(
    { showAs: { blend: "colour" }, off: new Set(["chirps_monthly", "era5land_temperature"]) },
    BLEND,
    false,
    COLOUR_LAYERS,
  );

  assert.deepEqual(next.showAs, {});
  assert.deepEqual([...next.off], []);
});

test("turning a half on ends the blend and restores both halves", () => {
  const next = toggle(
    { showAs: { blend: "colour" }, off: new Set(["chirps_monthly", "era5land_temperature"]) },
    "era5land_temperature",
    true,
    COLOUR_LAYERS,
  );

  assert.deepEqual(next.showAs, { era5land_temperature: "colour" });
  assert.deepEqual([...next.off], []);
});

test("the link writes the effective draw of every on unit", () => {
  const auto = resolveDisplay(COLOUR_LAYERS, NO_TOKENS, {});

  assert.ok(
    formatDisplayParams(auto.display, COLOUR_LAYERS).endsWith(
      "&as=chirps_monthly:dots,era5land_temperature:colour"
        + "&dens=chirps_monthly:1&outline=on:graphite:1.5",
    ),
  );

  const single = resolveDisplay([TEMPERATURE], NO_TOKENS, {});

  assert.ok(
    formatDisplayParams(single.display, [TEMPERATURE]).includes("&as=era5land_temperature:colour"),
  );
});

test("a blend link omits its halves from off", () => {
  const { display } = resolveDisplay(COLOUR_LAYERS, { ...NO_TOKENS, as: "blend:colour" }, {});
  const text = formatDisplayParams(display, COLOUR_LAYERS);

  assert.deepEqual(display.showAs, { blend: "colour" });
  assert.deepEqual([...display.off], ["chirps_monthly", "era5land_temperature"]);
  assert.ok(text.endsWith("&as=blend:colour&dens=chirps_monthly:1&outline=on:graphite:1.5"));
  assert.equal(text.includes("off="), false);

  const pair = [LAYERS[0], TEMPERATURE];
  const pairOnly = resolveDisplay(pair, { ...NO_TOKENS, as: "blend:colour" }, {});

  assert.ok(
    formatDisplayParams(pairOnly.display, pair).endsWith(
      "&as=blend:colour&dens=chirps_monthly:1&outline=on:graphite:1.5",
    ),
  );
});

test("a blend link without a pair is dropped with the note", () => {
  const { display, dropped } = resolveDisplay(LAYERS, { ...NO_TOKENS, as: "blend:colour" }, {});

  assert.equal(dropped, true);
  assert.deepEqual(display.showAs, {});
});

test("storage errors fall back to the defaults", () => {
  useBlockedStorage();

  assert.deepEqual(loadStoredPalettes(), {});
  assert.doesNotThrow(() => storePalette("chirps_monthly", "batlow"));
});

test("stored palettes are written and forgotten by layer", () => {
  const items = useStorage();

  storePalette("chirps_monthly", "batlow");
  storePalette("terrain", "grey");
  storePalette("chirps_monthly", null);

  assert.deepEqual(loadStoredPalettes(), { terrain: "grey" });
  assert.equal(items.size, 1);
});

test("unknown layers, palettes and reversed ranges are dropped", () => {
  const tokens: DisplayTokens = {
    ...NO_TOKENS,
    pal: "nowhere:batlow,chirps_monthly:nope,chirps_monthly:custom-12345g-000000,terrain:batlow,x",
    range: "chirps_monthly:10:5,chirps_monthly:a:b,chirps_monthly::9,esa_worldcover:0:9,t:1:2",
    off: "chirps_monthly,terrain.nothing",
  };
  const { display, dropped } = resolveDisplay(LAYERS, tokens, {});

  assert.equal(dropped, true);
  assert.deepEqual(display.layers, {});
  assert.deepEqual([...display.off], ["chirps_monthly"]);
});

test("a custom gradient needs two to eight six-digit colours", () => {
  const resolve = (palette: string) =>
    resolveDisplay(LAYERS, { ...NO_TOKENS, pal: `chirps_monthly:${palette}` }, {});

  assert.equal(resolve("custom-1a2b3c-88cc44-ffeedd").dropped, false);
  assert.equal(resolve("custom-1a2b3c").dropped, true);
  assert.equal(
    resolve("custom-1a2b3c-88cc44-ffeedd-000000-111111-222222-333333-444444-555555").dropped,
    true,
  );
  assert.equal(resolve("custom-1a2b3c-88cc4").dropped, true);
  assert.equal(resolve("custom-1A2B3C-88CC44").dropped, true);
});

test("positioned custom gradients ride the link while legacy names still work", () => {
  const resolve = (palette: string) =>
    resolveDisplay(LAYERS, { ...NO_TOKENS, pal: `chirps_monthly:${palette}` }, {});

  const positioned = resolve("custom-447dc4_0-189d73_50-618d63_80-cf764c_100");

  assert.equal(positioned.dropped, false);
  assert.deepEqual(positioned.display.layers.chirps_monthly, {
    palette: "custom-447dc4_0-189d73_50-618d63_80-cf764c_100",
  });

  const legacy = resolve("custom-1a2b3c-88cc44");

  assert.equal(legacy.dropped, false);
  assert.deepEqual(legacy.display.layers.chirps_monthly, { palette: "custom-1a2b3c-88cc44" });

  assert.equal(resolve("custom-1a2b3c-88cc44_50").dropped, true);
  assert.equal(resolve("custom-1a2b3c_60-88cc44_50").dropped, true);
});

test("the last entry for a layer wins and ranges keep their link precision", () => {
  const tokens = {
    ...NO_TOKENS,
    pal: "chirps_monthly:batlow,chirps_monthly:cividis",
    range: "chirps_monthly:0.04:250.26",
  };
  const { display } = resolveDisplay(LAYERS, tokens, {});

  assert.deepEqual(display.layers.chirps_monthly, { palette: "cividis", range: [0.04, 250.26] });
});

test("converted ranges keep their exact native values through links", () => {
  const layers = unitsLayers();
  const { display } = resolveDisplay(
    layers,
    { ...NO_TOKENS, units: "rain:in/month,temp:°F", range: "rain:2.54:127" },
    {},
  );

  assert.deepEqual(display.layers.rain, { units: "in/month", range: [2.54, 127] });
  assert.ok(formatDisplayParams(display, layers).includes("rain:2.54:127"));
});

test("every layer with a menu names its palette but ranges and off parts only when set", () => {
  const { display } = resolveDisplay(
    LAYERS,
    { ...NO_TOKENS, pal: "chirps_monthly:ink-blue,esa_worldcover:painted" },
    {},
  );

  assert.equal(
    formatDisplayParams(display, LAYERS),
    "&pal=chirps_monthly:ink-blue,esa_worldcover:painted,terrain:brown"
      + "&as=chirps_monthly:colour&dens=chirps_monthly:1&outline=on:graphite:1.5",
  );
});

test("a link accepts only the palettes of its own layer", () => {
  const geology = {
    id: "geology",
    style: { kind: "categorical", encodings: ["fill"], palette: "painted" },
    arrays: {},
  } as unknown as LayerDoc;
  const layers = [...LAYERS, geology];
  const { display, dropped } = resolveDisplay(
    layers,
    { ...NO_TOKENS, pal: "geology:classic,esa_worldcover:classic" },
    {},
  );

  assert.equal(dropped, true);
  assert.deepEqual(display.layers, { geology: { palette: "classic" } });
});

test("palettes, ranges and off parts round trip through the link text", () => {
  const tokens = {
    ...NO_TOKENS,
    pal: "chirps_monthly:custom-1a2b3c-88cc44,esa_worldcover:esa,terrain:grey",
    range: "chirps_monthly:0:250",
    off: "terrain.contours,esa_worldcover",
  };
  const { display } = resolveDisplay(LAYERS, tokens, {});
  const text = formatDisplayParams(display, LAYERS);

  assert.equal(
    text,
    "&pal=chirps_monthly:custom-1a2b3c-88cc44,esa_worldcover:esa,terrain:grey"
      + "&range=chirps_monthly:0:250&off=esa_worldcover,terrain.contours"
      + "&as=chirps_monthly:colour&dens=chirps_monthly:1&outline=on:graphite:1.5",
  );
});

test("changing a layer back to its defaults removes it from the display", () => {
  const { display } = resolveDisplay(LAYERS, { ...NO_TOKENS, pal: "terrain:grey" }, {});

  setLayerDisplay(display, "terrain", {});

  assert.deepEqual(display.layers, {});
});

test("editing only the range of a link-opened scene writes no storage", () => {
  const items = useStorage();
  const tokens = { ...NO_TOKENS, pal: "chirps_monthly:cividis" };
  const { display } = resolveDisplay(LAYERS, tokens, {});
  const menu = {
    palette: "cividis",
    defaultPalette: "ink-blue",
    range: { value: [0, 90] as [number, number] },
  };

  recordMenuChange(display, "chirps_monthly", menu, "range");

  assert.equal(items.size, 0);
  assert.deepEqual(display.layers.chirps_monthly, { palette: "cividis", range: [0, 90] });
});

test("a menu range change keeps the Show as choice", () => {
  useStorage();

  const tokens = { ...NO_TOKENS, as: "chirps_monthly:colour" };
  const { display } = resolveDisplay(COLOUR_LAYERS, tokens, {});
  const menu = {
    palette: "ink-blue",
    defaultPalette: "ink-blue",
    range: { value: [0, 90] as [number, number] },
  };

  recordMenuChange(display, "chirps_monthly", menu, "range");

  assert.deepEqual(display.showAs, { chirps_monthly: "colour" });
  assert.deepEqual(display.layers.chirps_monthly, { range: [0, 90] });
  assert.ok(
    formatDisplayParams(display, COLOUR_LAYERS).endsWith(
      "&as=chirps_monthly:colour,era5land_temperature:isolines"
        + "&dens=chirps_monthly:1&outline=on:graphite:1.5",
    ),
  );
});

test("choosing a palette remembers it and choosing the default forgets it", () => {
  useStorage();

  const { display } = resolveDisplay(LAYERS, NO_TOKENS, {});
  const menu = { palette: "batlow", defaultPalette: "ink-blue" };

  recordMenuChange(display, "chirps_monthly", menu, "palette");

  assert.deepEqual(loadStoredPalettes(), { chirps_monthly: "batlow" });

  recordMenuChange(display, "chirps_monthly", { ...menu, palette: "ink-blue" }, "palette");

  assert.deepEqual(loadStoredPalettes(), {});
  assert.deepEqual(display.layers, {});
});

test("range decimals follow the scale factor, else the span of the area's values", () => {
  const unscaled = (min: number, max: number) =>
    ({
      id: "x",
      style: { kind: "field" },
      arrays: { value: {} },
      stats: { min, max },
    }) as unknown as LayerDoc;

  assert.equal(rangeDecimals(LAYERS[0]), 1);
  assert.equal(rangeDecimals(unscaled(0, 1)), 2);
  assert.equal(rangeDecimals(unscaled(-20, 40)), 1);
  assert.equal(rangeDecimals(unscaled(0, 5000)), 0);
  assert.equal(rangeDecimals(unscaled(3, 3)), 0);
});

test("edge settings default to quarter rounding with no softness or outline", () => {
  useStorage();

  assert.deepEqual(loadStoredEdges("esa_worldcover"), {
    rounding: 0.25,
    softnessCells: 0,
    outline: false,
  });
});

test("Edge smoothing defaults to geology radius and to zero elsewhere", () => {
  useStorage();

  assert.equal(isGeologyLayer("geology"), true);
  assert.equal(isGeologyLayer("geology_age"), true);
  assert.equal(isGeologyLayer("esa_worldcover"), false);
  assert.equal(loadStoredSmoothing("geology"), GEOLOGY_SMOOTH_RADIUS_CELLS);
  assert.equal(loadStoredSmoothing("geology_age"), GEOLOGY_SMOOTH_RADIUS_CELLS);
  assert.equal(loadStoredSmoothing("esa_worldcover"), 0);
});

test("Edge smoothing persists by dataset and rejects invalid values", () => {
  const items = useStorage();

  storeSmoothing("geology", 0.5);

  assert.equal(loadStoredSmoothing("geology"), 0.5);
  assert.equal(loadStoredSmoothing("geology_age"), GEOLOGY_SMOOTH_RADIUS_CELLS);

  storeSmoothing("geology", 4);

  assert.equal(loadStoredSmoothing("geology"), 4);

  for (const value of [-1, 4.5, Number.NaN, "1.5", null]) {
    items.set("soe.smoothing.v1", JSON.stringify({ geology: value }));
    assert.equal(loadStoredSmoothing("geology"), GEOLOGY_SMOOTH_RADIUS_CELLS);
  }

  items.set("soe.smoothing.v1", "broken JSON");

  assert.equal(loadStoredSmoothing("geology"), GEOLOGY_SMOOTH_RADIUS_CELLS);

  storeSmoothing("geology", 1);

  assert.equal(items.get("soe.smoothing.v1"), "broken JSON");

  useBlockedStorage();

  assert.equal(loadStoredSmoothing("geology"), GEOLOGY_SMOOTH_RADIUS_CELLS);
  assert.doesNotThrow(() => storeSmoothing("geology", 1));

  let writes = 0;
  useStorage({
    getItem: () => {
      throw new Error("blocked read");
    },
    setItem: () => writes++,
  });

  storeSmoothing("geology", 1);

  assert.equal(writes, 0);
});

test("geology edge storage ignores Rounding but keeps softness and outline", () => {
  const items = useStorage();
  items.set(
    "soe.edges.v1",
    JSON.stringify({
      geology: { rounding: 0.6, softnessCells: 1, outline: true },
      esa_worldcover: { rounding: 0.6, softnessCells: 1, outline: true },
    }),
  );

  assert.deepEqual(loadStoredEdges("geology"), {
    rounding: DEFAULT_EDGES.rounding,
    softnessCells: 1,
    outline: true,
  });
  assert.deepEqual(loadStoredEdges("esa_worldcover"), {
    rounding: 0.6,
    softnessCells: 1,
    outline: true,
  });

  items.set(
    "soe.edges.v1",
    JSON.stringify({ geology: { rounding: 0.65, softnessCells: 0, outline: false } }),
  );

  assert.deepEqual(loadStoredEdges("geology"), DEFAULT_EDGES);
});

test("edges persist by dataset independently of palettes and share links", () => {
  useStorage();

  const edges = { rounding: 0.6, softnessCells: 1, outline: true };
  storePalette("esa_worldcover", "esa");
  storeEdges("esa_worldcover", edges);

  const { display } = resolveDisplay(LAYERS, NO_TOKENS, loadStoredPalettes());

  assert.deepEqual(loadStoredEdges("esa_worldcover"), edges);
  assert.deepEqual(loadStoredEdges("other"), DEFAULT_EDGES);
  assert.deepEqual(loadStoredPalettes(), { esa_worldcover: "esa" });
  assert.equal(formatDisplayParams(display, LAYERS).includes("rounding"), false);
  assert.equal(formatDisplayParams(display, LAYERS).includes("edges"), false);

  storeEdges("esa_worldcover", { ...DEFAULT_EDGES });

  assert.deepEqual(loadStoredEdges("esa_worldcover"), DEFAULT_EDGES);
});

test("legacy pixel softness resets to zero but keeps the other edge choices", () => {
  const items = useStorage();
  const load = (value: object) => {
    items.set("soe.edges.v1", JSON.stringify({ esa_worldcover: value }));
    return loadStoredEdges("esa_worldcover");
  };

  assert.deepEqual(load({ rounding: 0.4, softnessPx: 0.5, outline: true }), {
    rounding: 0.4,
    softnessCells: 0,
    outline: true,
  });
  assert.deepEqual(load({ rounding: 0.25, softnessPx: 1.5, outline: false }), {
    rounding: 0.25,
    softnessCells: 0,
    outline: false,
  });
  assert.deepEqual(load({ rounding: 0.25, softnessCells: 0.75, softnessPx: 1.5, outline: false }), {
    rounding: 0.25,
    softnessCells: 0.75,
    outline: false,
  });
  assert.deepEqual(load({ rounding: 0.25, softnessPx: 1.6, outline: false }), DEFAULT_EDGES);
});

test("invalid or blocked edge storage uses defaults without preventing changes", () => {
  const items = useStorage();

  for (const value of [
    null,
    [],
    { rounding: 0.65, softnessCells: 0, outline: false },
    { rounding: 0.25, softnessCells: -1, outline: false },
    { rounding: 0.25, softnessCells: 1.5, outline: false },
    { rounding: "0.25", softnessCells: 0, outline: false },
    { rounding: 0.25, softnessCells: "0", outline: false },
    { rounding: 0.25, softnessCells: 0, outline: "false" },
    { rounding: 0.25, softnessPx: -1, outline: false },
    { rounding: 0.25, softnessPx: 1.6, outline: false },
    { rounding: 0.25, softnessPx: "0", outline: false },
  ]) {
    items.set("soe.edges.v1", JSON.stringify({ esa_worldcover: value }));
    assert.deepEqual(loadStoredEdges("esa_worldcover"), DEFAULT_EDGES);
  }

  items.set("soe.edges.v1", "broken JSON");

  assert.deepEqual(loadStoredEdges("esa_worldcover"), DEFAULT_EDGES);

  useBlockedStorage();

  assert.deepEqual(loadStoredEdges("esa_worldcover"), DEFAULT_EDGES);
  assert.doesNotThrow(() => storeEdges("esa_worldcover", { ...DEFAULT_EDGES }));
});

test("inks round trip through the link text and only non-default inks are written", () => {
  const tokens = { ...NO_TOKENS, ink: "chirps_monthly:deep-red,era5land_temperature:1a2b3c" };
  const { display, dropped } = resolveDisplay(COLOUR_LAYERS, tokens, {}, {}, {});

  assert.equal(dropped, false);
  assert.deepEqual(display.layers.chirps_monthly, { ink: "deep-red" });
  assert.deepEqual(display.layers.era5land_temperature, { ink: "#1a2b3c" });
  assert.match(
    formatDisplayParams(display, COLOUR_LAYERS),
    /&ink=chirps_monthly:deep-red,era5land_temperature:1a2b3c/,
  );

  const defaults = resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, ink: "chirps_monthly:navy,era5land_temperature:charcoal" },
    {},
    {},
    {},
  );

  assert.ok(!formatDisplayParams(defaults.display, COLOUR_LAYERS).includes("&ink="));
});

test("unknown or invalid inks are ignored", () => {
  const tokens = {
    ...NO_TOKENS,
    ink:
      "chirps_monthly:pink,chirps_monthly:12345,chirps_monthly:#1a2b3c,"
      + "chirps_monthly:1A2B3C,nowhere:navy,terrain:navy,esa_worldcover:black,x",
  };
  const { display, dropped } = resolveDisplay(LAYERS, tokens, {}, {}, {});

  assert.equal(dropped, true);
  assert.deepEqual(display.layers, {});
});

test("a linked ink beats a remembered one and a remembered one beats the default", () => {
  const stored = { chirps_monthly: "brown", era5land_temperature: "#102030", terrain: "black" };
  const remembered = resolveDisplay(COLOUR_LAYERS, NO_TOKENS, {}, {}, stored);
  const linked = resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, ink: "chirps_monthly:white" },
    {},
    {},
    stored,
  );

  assert.deepEqual(remembered.display.layers.chirps_monthly, { ink: "brown" });
  assert.deepEqual(remembered.display.layers.era5land_temperature, { ink: "#102030" });
  assert.equal(remembered.display.layers.terrain, undefined);
  assert.deepEqual(linked.display.layers.chirps_monthly, { ink: "white" });
});

test("a remembered ink that is no longer valid is ignored", () => {
  const { display } = resolveDisplay(LAYERS, NO_TOKENS, {}, {}, { chirps_monthly: "pink" });

  assert.deepEqual(display.layers, {});
});

test("stored ink values that are not strings are ignored", () => {
  const items = useStorage();
  items.set(
    "soe.ink.v1",
    JSON.stringify({
      chirps_monthly: ["#ffffff"],
      era5land_temperature: { toString: null },
      terrain: 7,
      esa_worldcover: null,
    }),
  );

  const stored = loadStoredInks();
  const { display, dropped } = resolveDisplay(COLOUR_LAYERS, NO_TOKENS, {}, {}, stored);
  const text = formatDisplayParams(display, COLOUR_LAYERS);

  assert.deepEqual(stored, {});
  assert.equal(dropped, false);
  assert.deepEqual(display.layers, {});
  assert.ok(!text.includes("&ink="));
});

test("the resolver reads no ambient ink storage unless the caller loads it", () => {
  const items = useStorage();
  items.set("soe.ink.v1", JSON.stringify({ chirps_monthly: "white" }));

  const implicit = resolveDisplay(LAYERS, NO_TOKENS, {});
  const explicit = resolveDisplay(LAYERS, NO_TOKENS, {}, {}, {});
  const applied = resolveDisplay(LAYERS, NO_TOKENS, {}, {}, loadStoredInks());

  assert.deepEqual(implicit.display.layers, {});
  assert.deepEqual(explicit.display.layers, {});
  assert.deepEqual(applied.display.layers.chirps_monthly, { ink: "white" });
});

test("an ink choice keeps the range and is remembered by layer", () => {
  useStorage();

  const tokens = { ...NO_TOKENS, range: "chirps_monthly:0:250" };
  const { display } = resolveDisplay(LAYERS, tokens, {}, {}, {});
  const menu = {
    palette: "ink-blue",
    defaultPalette: "ink-blue",
    range: { value: [0, 250] as [number, number] },
    ink: { value: "#102030", defaultInk: "navy" },
  };

  recordMenuChange(display, "chirps_monthly", menu, "ink");

  assert.deepEqual(display.layers.chirps_monthly, { range: [0, 250], ink: "#102030" });
  assert.deepEqual(loadStoredInks(), { chirps_monthly: "#102030" });

  const reset = { ...menu, ink: { ...menu.ink, value: "navy" } };
  recordMenuChange(display, "chirps_monthly", reset, "ink");

  assert.deepEqual(loadStoredInks(), {});
  assert.deepEqual(display.layers.chirps_monthly, { range: [0, 250] });
});

test("stored inks are written by layer and storage errors fall back to none", () => {
  useStorage();
  storeInk("chirps_monthly", "white");

  assert.deepEqual(loadStoredInks(), { chirps_monthly: "white" });

  useStorage({
    getItem: () => {
      throw new Error("blocked");
    },
  });

  assert.deepEqual(loadStoredInks(), {});
});

test("a dark ink gets a light halo and a light ink a dark one", () => {
  const light = [246, 239, 227];
  const dark = [31, 31, 31];

  for (const ink of ["navy", "charcoal", "black", "brown", "deep-red", "#102030"]) {
    assert.deepEqual(inkPaint(ink).halo, light, ink);
  }

  for (const ink of ["white", "#f0f0f0", "#ffe08a"]) {
    assert.deepEqual(inkPaint(ink).halo, dark, ink);
  }

  assert.deepEqual(inkPaint("navy").ink, [26, 54, 88]);
});

test("density links carry the normalised density including the explicit default", () => {
  const tokens = { ...NO_TOKENS, dens: "chirps_monthly:1.5" };
  const { display, dropped } = resolveDisplay(LAYERS, tokens, {});

  assert.equal(dropped, false);
  assert.deepEqual(display.layers.chirps_monthly, { density: MAX_DENSITY_RATIO });
  assert.ok(
    formatDisplayParams(display, LAYERS).includes(`&dens=chirps_monthly:${MAX_DENSITY_RATIO}`),
  );

  const defaults = resolveDisplay(LAYERS, { ...NO_TOKENS, dens: "chirps_monthly:1" }, {});

  assert.equal(defaults.dropped, false);
  assert.deepEqual(defaults.display.layers, {});
  assert.ok(formatDisplayParams(defaults.display, LAYERS).includes("&dens=chirps_monthly:1"));
});

test("default and reset density links beat receiver storage without saving", () => {
  const items = useStorage();
  const oldPreference = JSON.stringify({ chirps_monthly: 2 });
  items.set("soe.density.v1", oldPreference);

  const stored = loadStoredDensities();
  const defaultSender = resolveDisplay(COLOUR_LAYERS, NO_TOKENS, {}).display;
  const resetSender = resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, dens: "chirps_monthly:2" },
    {},
  ).display;
  setLayerDisplay(resetSender, "chirps_monthly", { density: undefined });

  for (const sender of [defaultSender, resetSender]) {
    const link = new URLSearchParams(formatDisplayParams(sender, COLOUR_LAYERS));
    const receiver = resolveDisplay(
      COLOUR_LAYERS,
      { ...NO_TOKENS, dens: link.get("dens")! },
      {},
      {},
      {},
      stored,
    );

    assert.deepEqual(receiver.display.layers, {});
    assert.equal(receiver.dropped, false);
    assert.equal(link.get("dens"), "chirps_monthly:1");
    assert.deepEqual(loadStoredDensities(), stored);
    assert.equal(items.get("soe.density.v1"), oldPreference);
    assert.equal(items.size, 1);
    assert.doesNotMatch(link.get("dens")!, /temperature|terrain|worldcover/);
  }
});

test("a density outside the slider's range is clamped to its ends", () => {
  const densityOf = (text: string) =>
    resolveDisplay(LAYERS, { ...NO_TOKENS, dens: `chirps_monthly:${text}` }, {}).display.layers
      .chirps_monthly?.density;

  assert.equal(densityOf("5"), MAX_DENSITY_RATIO);
  assert.equal(densityOf("0.1"), MIN_DENSITY_RATIO);
  assert.equal(densityOf("-3"), MIN_DENSITY_RATIO);
  assert.equal(densityOf("1.2345"), 2 ** 0.25);
});

test("a linked density reaches the control on the slider's step", () => {
  const { display } = resolveDisplay(LAYERS, { ...NO_TOKENS, dens: "chirps_monthly:1.23" }, {});
  const calls: number[] = [];
  const control = densityControl(
    () => display.layers.chirps_monthly.density!,
    (density) => calls.push(density),
  );

  assert.equal(control.value, 0.25);
  assert.equal((control.value - control.min) / control.step, 14);

  control.set(control.value);

  assert.deepEqual(calls, [2 ** 0.25]);
});

test("the logarithmic control has sixteen equal ratio steps and the default on a step", () => {
  let density = 1;
  const control = densityControl(
    () => density,
    (next) => {
      density = next;
    },
  );
  const steps = (control.max - control.min) / control.step;

  assert.equal(steps, 16);
  assert.equal(control.value, 0);
  assert.equal((control.value - control.min) / control.step, 12);

  for (let step = 0; step <= steps; step++) {
    control.set(control.min + step * control.step);
    assert.equal(density, 2 ** (control.min + step * DENSITY_STEP_LOG2));
    assert.equal(control.value, control.min + step * control.step);
  }

  control.set(-20);

  assert.equal(density, MIN_DENSITY_RATIO);

  control.set(20);

  assert.equal(density, MAX_DENSITY_RATIO);
});

test("densities are remembered by layer, with the link winning for the visit", () => {
  const items = useStorage();
  storeDensity("chirps_monthly", 1.5);
  storeDensity("era5land_temperature", 0.75);

  assert.deepEqual(loadStoredDensities(), {
    chirps_monthly: MAX_DENSITY_RATIO,
    era5land_temperature: quantiseDensity(0.75),
  });

  const remembered = resolveDisplay(LAYERS, NO_TOKENS, {}, {}, {}, loadStoredDensities());
  const linked = resolveDisplay(
    LAYERS,
    { ...NO_TOKENS, dens: "chirps_monthly:2" },
    {},
    {},
    {},
    loadStoredDensities(),
  );

  assert.deepEqual(remembered.display.layers.chirps_monthly, { density: MAX_DENSITY_RATIO });
  assert.deepEqual(linked.display.layers.chirps_monthly, { density: MAX_DENSITY_RATIO });
  assert.equal(items.size, 1);
});

test("old stored densities clamp while invalid or blocked storage falls back to defaults", () => {
  const items = useStorage();
  items.set(
    "soe.density.v1",
    JSON.stringify({ chirps_monthly: 3, era5land_temperature: "1.5", terrain: -1 }),
  );

  assert.deepEqual(loadStoredDensities(), {
    chirps_monthly: MAX_DENSITY_RATIO,
    terrain: MIN_DENSITY_RATIO,
  });

  items.set("soe.density.v1", JSON.stringify({ chirps_monthly: 1.23 }));

  assert.deepEqual(loadStoredDensities(), { chirps_monthly: 2 ** 0.25 });

  useBlockedStorage();

  assert.deepEqual(loadStoredDensities(), {});
  assert.doesNotThrow(() => storeDensity("chirps_monthly", 1.5));
});

test("forgetting a stored density removes it", () => {
  useStorage();
  storeDensity("chirps_monthly", 1.5);
  storeDensity("chirps_monthly", null);

  assert.deepEqual(loadStoredDensities(), {});
});

test("invalid densities and layers without dots fall back to the default", () => {
  const tokens = {
    ...NO_TOKENS,
    dens:
      "chirps_monthly:abc,chirps_monthly:,chirps_monthly:Infinity,chirps_monthly:1:2,"
      + "nowhere:1.5,terrain:1.5,esa_worldcover:1.5,x",
  };
  const { display, dropped } = resolveDisplay(LAYERS, tokens, {});
  const noDots = resolveDisplay(
    COLOUR_LAYERS,
    { ...NO_TOKENS, dens: "era5land_temperature:1.5" },
    {},
  );

  assert.equal(dropped, true);
  assert.deepEqual(display.layers, {});
  assert.equal(noDots.dropped, true);
  assert.deepEqual(noDots.display.layers, {});
});

test("the last density for a layer wins, even when it is the default", () => {
  const tokens = { ...NO_TOKENS, dens: "chirps_monthly:1.5,chirps_monthly:1" };

  assert.deepEqual(resolveDisplay(LAYERS, tokens, {}).display.layers, {});
});

test("a menu change keeps the layer's density", () => {
  useStorage();

  const { display } = resolveDisplay(LAYERS, { ...NO_TOKENS, dens: "chirps_monthly:1.5" }, {});
  const menu = { palette: "cividis", defaultPalette: "ink-blue" };

  recordMenuChange(display, "chirps_monthly", menu, "palette");

  assert.deepEqual(display.layers.chirps_monthly, {
    palette: "cividis",
    density: MAX_DENSITY_RATIO,
  });
});

test("linked units beat stored units which beat the bundle default", () => {
  const layers = unitsLayers();
  const stored = { rain: "in/month" };

  const linked = resolveDisplay(
    layers,
    { ...NO_TOKENS, units: "rain:in/month,temp:°F" },
    {},
    {},
    {},
    {},
    stored,
  );

  assert.deepEqual(linked.display.layers.rain, { units: "in/month" });
  assert.deepEqual(linked.display.layers.temp, { units: "°F" });

  const remembered = resolveDisplay(layers, NO_TOKENS, {}, {}, {}, {}, stored);

  assert.deepEqual(remembered.display.layers.rain, { units: "in/month" });
  assert.equal(remembered.display.layers.temp, undefined);

  const auto = resolveDisplay(layers, NO_TOKENS, {});

  assert.deepEqual(auto.display.layers, {});
});

test("unknown units in links and storage are ignored with the note", () => {
  const layers = unitsLayers();
  const { display, dropped } = resolveDisplay(
    layers,
    { ...NO_TOKENS, units: "rain:°F,nowhere:in/month,temp:kelvin,x" },
    {},
    {},
    {},
    {},
    { rain: "°F" },
  );

  assert.equal(dropped, true);
  assert.deepEqual(display.layers, {});
});

test("every convertible layer rides the link, including its native default", () => {
  const layers = unitsLayers();
  const { display } = resolveDisplay(layers, { ...NO_TOKENS, units: "rain:in/month,temp:°C" }, {});

  assert.ok(formatDisplayParams(display, layers).includes("&units=rain:in/month,temp:°C"));

  const auto = formatDisplayParams(resolveDisplay(layers, NO_TOKENS, {}).display, layers);

  assert.ok(auto.includes("&units=rain:mm/month,temp:°C"));
});

test("a linked native default beats a stored alternative", () => {
  const layers = unitsLayers();
  const { display } = resolveDisplay(
    layers,
    { ...NO_TOKENS, units: "rain:mm/month,temp:°C" },
    {},
    {},
    {},
    {},
    { rain: "in/month", temp: "°F" },
  );

  assert.deepEqual(display.layers, {});

  const relinked = formatDisplayParams(display, layers);

  assert.ok(relinked.includes("rain:mm/month"));
  assert.ok(relinked.includes("temp:°C"));

  const again = resolveDisplay(
    layers,
    { ...NO_TOKENS, units: "rain:mm/month,temp:°C" },
    {},
    {},
    {},
    {},
    { rain: "in/month" },
  );

  assert.deepEqual(again.display.layers, {});
});

test("a link after Reset layer still states the native default", () => {
  useStorage();

  const layers = unitsLayers();
  const { display } = resolveDisplay(layers, NO_TOKENS, {});
  const menu = {
    palette: "ink-blue",
    defaultPalette: "ink-blue",
    units: { value: "in/month", defaultUnit: "mm/month" },
  };
  recordMenuChange(display, "rain", menu, "units");

  assert.ok(formatDisplayParams(display, layers).includes("rain:in/month"));

  const reset = { ...menu, units: { value: "mm/month", defaultUnit: "mm/month" } };
  recordMenuChange(display, "rain", reset, "units");

  const relinked = formatDisplayParams(display, layers);

  assert.ok(relinked.includes("rain:mm/month"));

  const receiver = resolveDisplay(
    layers,
    { ...NO_TOKENS, units: "rain:mm/month,temp:°C" },
    {},
    {},
    {},
    {},
    { rain: "in/month" },
  );

  assert.deepEqual(receiver.display.layers, {});
});

test("a units change is remembered by layer and keeps the palette", () => {
  useStorage();

  const layers = unitsLayers();
  const { display } = resolveDisplay(layers, NO_TOKENS, {});
  const menu = {
    palette: "ink-blue",
    defaultPalette: "ink-blue",
    units: { value: "in/month", defaultUnit: "mm/month" },
  };

  recordMenuChange(display, "rain", menu, "units");

  assert.deepEqual(display.layers.rain, { units: "in/month" });
  assert.deepEqual(loadStoredUnits(), { rain: "in/month" });

  const reset = { ...menu, units: { value: "mm/month", defaultUnit: "mm/month" } };
  recordMenuChange(display, "rain", reset, "units");

  assert.deepEqual(loadStoredUnits(), {});
  assert.deepEqual(display.layers, {});
});

test("a palette change keeps the chosen units", () => {
  useStorage();

  const layers = unitsLayers();
  const { display } = resolveDisplay(layers, { ...NO_TOKENS, units: "rain:in/month" }, {});
  const menu = {
    palette: "batlow",
    defaultPalette: "ink-blue",
    units: { value: "in/month", defaultUnit: "mm/month" },
  };

  recordMenuChange(display, "rain", menu, "palette");

  assert.deepEqual(display.layers.rain, { units: "in/month", palette: "batlow" });
});

test("map details default to hidden and persist per browser", () => {
  useStorage();

  assert.equal(loadMapDetailsShown(), false);

  storeMapDetailsShown(true);

  assert.equal(loadMapDetailsShown(), true);

  storeMapDetailsShown(false);

  assert.equal(loadMapDetailsShown(), false);
});

test("invalid or blocked map details storage stays hidden without throwing", () => {
  const items = useStorage();
  items.set("soe.map-details.v1", "yes");

  assert.equal(loadMapDetailsShown(), false);

  useBlockedStorage();

  assert.equal(loadMapDetailsShown(), false);
  assert.doesNotThrow(() => storeMapDetailsShown(true));
  assert.equal(loadMapDetailsShown(), false);
});

test("map details changes notify subscribers until removed", () => {
  useStorage();

  const seen: boolean[] = [];
  const stop = subscribeMapDetails((shown) => seen.push(shown));

  storeMapDetailsShown(true);
  storeMapDetailsShown(false);
  stop();
  storeMapDetailsShown(true);

  assert.deepEqual(seen, [true, false]);
  assert.equal(loadMapDetailsShown(), true);
});

test("the outline offers graphite first with black, navy, brown, deep red and white", () => {
  assert.deepEqual(
    OUTLINE_COLORS.map(({ name }) => name),
    ["graphite", "black", "navy", "brown", "deep-red", "white"],
  );
  assert.equal(OUTLINE_COLORS[0].color, "#333333");
  assert.deepEqual(DEFAULT_OUTLINE, { shown: true, color: "graphite", widthPx: 1.5 });
});

test("outline CSS resolves presets and custom hexes and falls back to graphite", () => {
  assert.equal(outlineCss("graphite"), "#333333");
  assert.equal(outlineCss("white"), "#ffffff");
  assert.equal(outlineCss("#102030"), "#102030");
  assert.equal(outlineCss("pink"), "#333333");
  assert.equal(outlineCss(""), "#333333");
});

test("the width ramp holds the slider width to z5 and grows it after", () => {
  assert.deepEqual(outlineWidthRamp(1.5, 2), [
    "interpolate",
    ["linear"],
    ["zoom"],
    5,
    3,
    8,
    3.75,
    12,
    6,
    16,
    7.5,
  ]);
});

test("the width ramp without the border doubling keeps the slider width itself", () => {
  assert.deepEqual(outlineWidthRamp(2, 1), [
    "interpolate",
    ["linear"],
    ["zoom"],
    5,
    2,
    8,
    2.5,
    12,
    4,
    16,
    5,
  ]);
});

test("the stored outline round trips and starts absent", () => {
  useStorage();

  assert.equal(loadStoredOutline(), null);

  storeOutline({ shown: false, color: "#102030", widthPx: 2 });

  assert.deepEqual(loadStoredOutline(), { shown: false, color: "#102030", widthPx: 2 });

  storeOutline({ ...DEFAULT_OUTLINE });

  assert.deepEqual(loadStoredOutline(), DEFAULT_OUTLINE);
});

test("invalid or blocked outline storage falls back to null without throwing", () => {
  const items = useStorage();

  for (const value of [
    null,
    [],
    { shown: "yes", color: "graphite", widthPx: 1.5 },
    { shown: true, color: "pink", widthPx: 1.5 },
    { shown: true, color: "#10203G", widthPx: 1.5 },
    { shown: true, color: "graphite", widthPx: 0.25 },
    { shown: true, color: "graphite", widthPx: 5 },
    { shown: true, color: "graphite", widthPx: "1.5" },
    { shown: true, color: "graphite" },
  ]) {
    items.set("soe.outline.v1", JSON.stringify(value));
    assert.deepEqual(loadStoredOutline(), null);
  }

  items.set("soe.outline.v1", "broken JSON");

  assert.deepEqual(loadStoredOutline(), null);

  useBlockedStorage();

  assert.deepEqual(loadStoredOutline(), null);
  assert.doesNotThrow(() => storeOutline({ ...DEFAULT_OUTLINE }));
});

test("a linked outline beats a stored one which beats the default", () => {
  const stored = { shown: false, color: "navy", widthPx: 2 };
  const linked = resolveDisplay(
    LAYERS,
    { ...NO_TOKENS, outline: "off:navy:2" },
    {},
    {},
    {},
    {},
    {},
    stored,
  );

  assert.deepEqual(linked.display.outline, stored);
  assert.equal(linked.dropped, false);

  const remembered = resolveDisplay(LAYERS, NO_TOKENS, {}, {}, {}, {}, {}, stored);

  assert.deepEqual(remembered.display.outline, stored);
  assert.equal(remembered.dropped, false);

  const auto = resolveDisplay(LAYERS, NO_TOKENS, {});

  assert.deepEqual(auto.display.outline, DEFAULT_OUTLINE);
});

test("a malformed outline token drops with the note and keeps the default", () => {
  for (const outline of ["off:navy", "on:pink:1.5", "on:navy:9"]) {
    const { display, dropped } = resolveDisplay(LAYERS, { ...NO_TOKENS, outline }, {});

    assert.equal(dropped, true);
    assert.deepEqual(display.outline, DEFAULT_OUTLINE);
  }
});

test("the outline always rides the link and round trips", () => {
  const { display } = resolveDisplay(LAYERS, { ...NO_TOKENS, outline: "off:navy:2" }, {});
  const text = formatDisplayParams(display, LAYERS);
  const params = new URLSearchParams(text.replace(/^&/, ""));
  const back = resolveDisplay(LAYERS, { ...NO_TOKENS, outline: params.get("outline") ?? "" }, {});

  assert.ok(text.includes("&outline=off:navy:2"));
  assert.deepEqual(back.display.outline, { shown: false, color: "navy", widthPx: 2 });
});

test("an outline width snaps to the slider step", () => {
  const { display } = resolveDisplay(LAYERS, { ...NO_TOKENS, outline: "on:graphite:1.23" }, {});

  assert.equal(display.outline.widthPx, 1);
});

test("repeated outline tokens keep the last entry", () => {
  const tokens = { ...NO_TOKENS, outline: "on:graphite:1,off:black:2" };
  const { display } = resolveDisplay(LAYERS, tokens, {});

  assert.deepEqual(display.outline, { shown: false, color: "black", widthPx: 2 });
});

test("elevation units follow the terrain override and default to metres", () => {
  const terrain = {
    id: "terrain",
    units: "m",
    style: { kind: "terrain", encodings: ["shade"] },
  } as unknown as LayerDoc;
  const field = {
    id: "rain",
    units: "mm/month",
    style: { kind: "field", encodings: ["ramp"] },
  } as unknown as LayerDoc;

  assert.equal(elevationUnitFrom({ layers: {}, off: new Set(), showAs: {} }, [field]), "m");
  assert.equal(
    elevationUnitFrom({ layers: {}, off: new Set(), showAs: {} }, [field, terrain]),
    "m",
  );
  assert.equal(
    elevationUnitFrom({ layers: { terrain: { units: "ft" } }, off: new Set(), showAs: {} }, [
      field,
      terrain,
    ]),
    "ft",
  );

  const display = {
    layers: { terrain: { units: "ft" }, rain: { units: "" } },
    off: new Set<string>(),
    showAs: {},
  };
  const units = displayUnitsFrom(display, [field, terrain]);

  assert.deepEqual(units, { rain: "", terrain: "ft" });
  assert.deepEqual(Object.keys(units), ["rain", "terrain"]);

  units.terrain = "m";

  assert.equal(display.layers.terrain.units, "ft");
  assert.equal(displayUnitsFrom(display, [field, terrain]).terrain, "ft");
  assert.deepEqual(displayUnitsFrom({ ...display, layers: {} }, [field, terrain]), {
    rain: "mm/month",
    terrain: "m",
  });
  assert.deepEqual(displayUnitsFrom(display, []), {});
});

function unitsLayers() {
  return [
    { id: "rain", units: "mm/month", style: { kind: "field", encodings: ["ramp"] } },
    { id: "temp", units: "°C", style: { kind: "field", encodings: ["ramp"] } },
  ] as unknown as LayerDoc[];
}

function useBlockedStorage() {
  const blocked = () => {
    throw new Error("blocked");
  };
  useStorage({ getItem: blocked, setItem: blocked });
}

function useStorage(overrides: object = {}) {
  const items = new Map<string, string>();
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
      ...overrides,
    },
  });

  return items;
}

test("markers parse with labels and keep an empty token empty", () => {
  assert.deepEqual(parseMarkers(""), { markers: [], dropped: false });
  assert.deepEqual(parseMarkers("-1.2921:36.8219:Nairobi%20gauge"), {
    markers: [{ letter: "A", lat: -1.2921, lng: 36.8219, label: "Nairobi gauge" }],
    dropped: false,
  });
  assert.deepEqual(parseMarkers("1:2", [33, -5, 42, 5]).markers, []);
  assert.deepEqual(parseMarkers("1:2").markers, [{ letter: "A", lat: 1, lng: 2, label: "" }]);
  assert.deepEqual(parseMarkers("1:2:").markers, [{ letter: "A", lat: 1, lng: 2, label: "" }]);
});

test("markers read up to 6 decimals and write 4 without trailing zeros", () => {
  assert.deepEqual(parseMarkers("1.123456:2.55555").markers, [
    { letter: "A", lat: 1.1235, lng: 2.5556, label: "" },
  ]);
  assert.deepEqual(parseMarkers("1.1234567:2").dropped, true);
  assert.deepEqual(parseMarkers("-0.4:36.95").markers, [
    { letter: "A", lat: -0.4, lng: 36.95, label: "" },
  ]);
  assert.equal(
    formatMarkers([{ letter: "A", lat: 1.1235, lng: 2.5556, label: "" }]),
    "A~1.1235:2.5556",
  );
  assert.equal(formatMarkers([{ letter: "A", lat: -0.4, lng: 36.95, label: "" }]), "A~-0.4:36.95");
  assert.equal(formatMarkers([{ letter: "A", lat: 5, lng: -0.00004, label: "" }]), "A~5:0");
});

test("malformed markers drop with the note while extra fields read on", () => {
  for (const raw of ["abc", "1", "1:", ":2", "NaN:2", "1:Infinity", "1:2e3", "1.2.3:4"]) {
    const parsed = parseMarkers(raw);

    assert.deepEqual(parsed.markers, [], raw);
    assert.equal(parsed.dropped, true, raw);
  }

  assert.equal(parseMarkers("1:2,abc,3:4").dropped, true);
  assert.deepEqual(parseMarkers("1:2,abc,3:4").markers, [
    { letter: "A", lat: 1, lng: 2, label: "" },
    { letter: "B", lat: 3, lng: 4, label: "" },
  ]);

  // A future fourth field stays readable, so links never break for an older reader.
  assert.deepEqual(parseMarkers("1:2:x:y").markers, [{ letter: "A", lat: 1, lng: 2, label: "x" }]);
  assert.equal(parseMarkers("1:2:x:y").dropped, false);
});

test("latitudes outside ±90 drop while the poles stay", () => {
  assert.equal(parseMarkers("90:0").dropped, false);
  assert.equal(parseMarkers("-90:0").dropped, false);
  assert.equal(parseMarkers("90.0001:0").dropped, true);
  assert.equal(parseMarkers("-90.1:0").dropped, true);
});

test("longitudes wrap to canonical form and shift into an antimeridian bbox", () => {
  assert.deepEqual(parseMarkers("0:181.5").markers, [
    { letter: "A", lat: 0, lng: -178.5, label: "" },
  ]);
  assert.deepEqual(parseMarkers("0:-180").markers, [{ letter: "A", lat: 0, lng: -180, label: "" }]);

  const bbox: [number, number, number, number] = [179, -5, 181, 5];
  const parsed = parseMarkers("A~-1:179.9:A,B~0:-179.9:B", bbox);

  assert.deepEqual(parsed.markers, [
    { letter: "A", lat: -1, lng: 179.9, label: "A" },
    { letter: "B", lat: 0, lng: 180.1, label: "B" },
  ]);
  assert.equal(parsed.dropped, false);
  assert.equal(formatMarkers(parsed.markers), "A~-1:179.9:A,B~0:-179.9:B");

  const again = parseMarkers(formatMarkers(parsed.markers), bbox);

  assert.deepEqual(again.markers, parsed.markers);
});

test("markers outside the bbox drop while the area mask is not checked", () => {
  const bbox: [number, number, number, number] = [33, -5, 42, 5];

  assert.equal(parseMarkers("0:0", bbox).dropped, true);
  assert.deepEqual(parseMarkers("0:0", bbox).markers, []);
  assert.equal(parseMarkers("0:37", bbox).dropped, false);
  assert.deepEqual(parseMarkers("0:37", bbox).markers, [
    { letter: "A", lat: 0, lng: 37, label: "" },
  ]);
  assert.equal(parseMarkers("0:0").dropped, false);
});

test("labels decode, strip controls, trim and keep 32 characters", () => {
  assert.deepEqual(parseMarkers("1:2:caf%C3%A9").markers, [
    { letter: "A", lat: 1, lng: 2, label: "café" },
  ]);
  assert.deepEqual(parseMarkers(`1:2:${encodeURIComponent("a,b:c%d&e")}`).markers, [
    { letter: "A", lat: 1, lng: 2, label: "a,b:c%d&e" },
  ]);
  assert.deepEqual(parseMarkers("1:2:%00hi%7F").markers, [
    { letter: "A", lat: 1, lng: 2, label: "hi" },
  ]);
  assert.deepEqual(parseMarkers("1:2:%20%20").markers, [
    { letter: "A", lat: 1, lng: 2, label: "" },
  ]);
  assert.deepEqual(parseMarkers(`1:2:${"x".repeat(40)}`).markers, [
    { letter: "A", lat: 1, lng: 2, label: "x".repeat(32) },
  ]);
  assert.equal(parseMarkers("1:2:a%ZZ").dropped, true);
  assert.equal(
    formatMarkers([{ letter: "A", lat: 1, lng: 2, label: "a,b:c%d&e" }]),
    `A~1:2:${encodeURIComponent("a,b:c%d&e")}`,
  );
});

test("latitudes immediately outside the poles drop before rounding", () => {
  assert.equal(parseMarkers("90.000001:0").dropped, true);
  assert.equal(parseMarkers("-90.000001:0").dropped, true);
  assert.deepEqual(parseMarkers("90.000001:0").markers, []);
  assert.deepEqual(parseMarkers("-90.000001:0").markers, []);
  assert.equal(parseMarkers("90:0").dropped, false);
  assert.equal(parseMarkers("-90:0").dropped, false);
});

test("writing and repeated parsing stay canonical on either side of the antimeridian", () => {
  assert.equal(formatMarkers([{ letter: "A", lat: 0, lng: 179.999999, label: "" }]), "A~0:-180");
  assert.equal(formatMarkers([{ letter: "A", lat: 0, lng: -179.999999, label: "" }]), "A~0:-180");
  assert.deepEqual(parseMarkers("0:179.999999").markers, [
    { letter: "A", lat: 0, lng: -180, label: "" },
  ]);
  assert.deepEqual(parseMarkers("0:-179.999999").markers, [
    { letter: "A", lat: 0, lng: -180, label: "" },
  ]);

  const bbox: [number, number, number, number] = [179, -5, 181, 5];
  const parsed = parseMarkers("0:179.999999", bbox);

  assert.equal(parsed.dropped, false);
  assert.deepEqual(parsed.markers, [{ letter: "A", lat: 0, lng: 180, label: "" }]);
  assert.deepEqual(parseMarkers(formatMarkers(parsed.markers), bbox), parsed);
});

test("an emoji crossing the label limit survives parsing and a later share link", () => {
  const label = `${"x".repeat(31)}😀y`;
  const parsed = parseMarkers(`0:0:${encodeURIComponent(label)}`);

  assert.equal(parsed.dropped, false);
  assert.deepEqual(parsed.markers, [{ letter: "A", lat: 0, lng: 0, label: `${"x".repeat(31)}😀` }]);

  const written = formatMarkers(parsed.markers);
  const again = parseMarkers(written);

  assert.deepEqual(again, parsed);
  assert.equal(
    formatMarkers([{ letter: "A", lat: 0, lng: 0, label: "x".repeat(40) }]),
    `A~0:0:${"x".repeat(32)}`,
  );
});

test("at most ten markers ride a link with the extras dropped", () => {
  const raw = Array.from({ length: 11 }, (_, index) => `${index}:${index}`).join(",");
  const parsed = parseMarkers(raw);

  assert.equal(parsed.markers.length, MAX_MARKERS);
  assert.equal(parsed.dropped, true);
  assert.equal(parseMarkers(raw.split(",").slice(0, 10).join(",")).dropped, false);
});

test("letters ride the link and survive a round trip in letter order", () => {
  const raw = "C~1:2:three,A~3:4,J~5:6:last";
  const parsed = parseMarkers(raw);

  assert.deepEqual(
    parsed.markers.map((marker) => marker.letter),
    ["A", "C", "J"],
  );
  assert.equal(formatMarkers(parsed.markers), "A~3:4,C~1:2:three,J~5:6:last");
  assert.deepEqual(parseMarkers(formatMarkers(parsed.markers)), parsed);
});

test("old links without letters read in order and skip the letters named elsewhere", () => {
  const parsed = parseMarkers("1:2,A~3:4,5:6");

  assert.deepEqual(
    parsed.markers.map((marker) => [marker.letter, marker.lat]),
    [
      ["A", 3],
      ["B", 1],
      ["C", 5],
    ],
  );
  assert.equal(parsed.dropped, false);
});

test("duplicate and invalid letters take the lowest free letter without dropping", () => {
  const parsed = parseMarkers("B~1:2,B~3:4,Z~5:6,b~7:8");

  assert.deepEqual(
    parsed.markers.map((marker) => [marker.letter, marker.lat]),
    [
      ["A", 3],
      ["B", 1],
      ["C", 5],
      ["D", 7],
    ],
  );
  assert.equal(parsed.dropped, false);
  assert.equal(parseMarkers("1:2:a~b").markers[0].label, "a~b");
});

test("a new marker takes the lowest free letter and sorting follows the letters", () => {
  const marker = (letter: string) => ({ letter, lat: 0, lng: 0, label: "" });

  assert.equal(lowestFreeLetter([]), "A");
  assert.equal(lowestFreeLetter([marker("A"), marker("C")]), "B");
  assert.equal(
    lowestFreeLetter(MARKER_COLORS.map((_, index) => marker(markerLetter(index)!))),
    undefined,
  );
  assert.deepEqual(
    sortByLetter([marker("D"), marker("A")]).map((item) => item.letter),
    ["A", "D"],
  );
});

test("marker letters run A to J with a matching fixed colour", () => {
  assert.equal(markerLetter(0), "A");
  assert.equal(markerLetter(9), "J");
  assert.equal(markerLetter(10), undefined);
  assert.equal(markerColor(0), MARKER_COLORS[0]);
  assert.equal(markerColor(9), MARKER_COLORS[9]);
  assert.equal(markerColor(10), undefined);
  assert.equal(MARKER_COLORS.length, MAX_MARKERS);
  assert.equal(new Set(MARKER_COLORS).size, MAX_MARKERS);
});

test("resolved markers ride the link and dropped ones raise the note", () => {
  const bbox: [number, number, number, number] = [33, -5, 42, 5];
  const kept = resolveDisplay(
    LAYERS,
    { ...NO_TOKENS, markers: "0:37:base" },
    {},
    {},
    {},
    {},
    {},
    null,
    bbox,
  );

  assert.deepEqual(kept.display.markers, [{ letter: "A", lat: 0, lng: 37, label: "base" }]);
  assert.equal(kept.dropped, false);
  assert.ok(formatDisplayParams(kept.display, LAYERS).includes("&markers=A~0:37:base"));

  const lost = resolveDisplay(
    LAYERS,
    { ...NO_TOKENS, markers: "0:0" },
    {},
    {},
    {},
    {},
    {},
    null,
    bbox,
  );

  assert.deepEqual(lost.display.markers, []);
  assert.equal(lost.dropped, true);

  const plain = resolveDisplay(LAYERS, NO_TOKENS, {});

  assert.deepEqual(plain.display.markers, []);
  assert.equal(plain.dropped, false);
  assert.ok(!formatDisplayParams(plain.display, LAYERS).includes("markers"));
});
