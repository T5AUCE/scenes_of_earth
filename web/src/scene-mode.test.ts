import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";

import { Window } from "happy-dom";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".css")) {
      return { url: "data:text/javascript,export default {}", shortCircuit: true };
    }

    return next(specifier, context);
  },
});

import { entryStats, isPreloadDisabled } from "./dev-stats.ts";
import { DEFAULT_OUTLINE, storeMapDetailsShown } from "./display-state.ts";
import { REVEAL_MS } from "./entry-curtain.ts";
import type { Draw, Hidden } from "./layers/allocate.ts";
import { BORDER_DISPUTED_ID, BORDER_LINE_ID, BORDER_SOURCE_ID } from "./layers/borders.ts";
import { INLAND_WATER_ID } from "./layers/geology-water.ts";
import { currentScenePreload } from "./layers/tile-prefetch.ts";
import { assertSameNode } from "./testing/dom-assert.ts";
import type { TestMap } from "./testing/scene-mode-harness.ts";
import type { LayerView, Scene } from "./types.ts";

// The shared harness omits mount arguments, so expose them only in this test module.
const mountArgumentHooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.startsWith("data:text/javascript,")) return loaded;

    const source = decodeURIComponent(url.slice("data:text/javascript,".length));
    if (!source.includes("globalThis.sceneModeTest.onMount?.();")) return loaded;

    // The stubbed mountScene exposes the real contract, so the lens can ask mounted views.
    const withViews = source.includes("store: mountStore,")
      ? source.replace(
          "      return {\n        timeline,\n        layerIds,\n        store: mountStore,",
          "      return {\n        views: globalThis.sceneModeTest?.mountViews ?? [],\n        get blend() { return globalThis.sceneModeTest?.mountBlend ?? null; },\n        timeline,\n        layerIds,\n        store: mountStore,",
        )
      : source;

    return {
      ...loaded,
      source: withViews.replace(
        "globalThis.sceneModeTest.onMount?.();",
        "globalThis.sceneModeTest.onMount?.(slots);",
      ),
    };
  },
});
const { createHarness, DATA_IDS, exitActiveHarness, FEATURE, MASK_ID, resetHarness, SCENE } =
  await import("./testing/scene-mode-harness.ts");
mountArgumentHooks.deregister();

const FADE_ID = "soe-scene-fade";
// Matches the second mask in scene-mode.ts, which the harness stub cannot import directly.
const COAST_MASK_ID = "soe-coast-mask";
const FADE_OPACITY = 1;
const PREPARING = "Preparing scene…";

const BASEMAP_TEMPLATE = "https://tiles.example.test/planet/{z}/{x}/{y}.pbf";

const SCENE_TIMINGS = [
  "--entry-cards-start",
  "--entry-card-duration",
  "--entry-card-stagger",
  "--entry-time-bar-start",
  "--entry-time-bar-duration",
  "--entry-notices-start",
  "--entry-notices-duration",
  "--entry-top-bar-start",
  "--entry-top-bar-duration",
];

afterEach(resetHarness);

test("a scene preloads its basemap once the flight starts and frees it on exit", async (t) => {
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));

  const harness = createHarness();
  harness.map.sources.set("openmaptiles", { tiles: [BASEMAP_TEMPLATE], maxzoom: 14 });
  harness.enter();

  const preload = currentScenePreload()!;

  assert.deepEqual(preload.progress(), { done: 0, total: 0, bytes: 0 });

  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(preload.progress().total > 0);

  await exitActiveHarness();

  assert.equal(currentScenePreload(), null);
  assert.equal(preload.progress().total, 0);
  assert.equal(isPreloadDisabled(), false);
});

test("the preload switch off opens no preload and the badge says so", (t) => {
  const search = (globalThis as Record<string, unknown>).location;
  (globalThis as Record<string, unknown>).location = { search: "?preload=0" };
  t.after(() => {
    (globalThis as Record<string, unknown>).location = search;
  });

  const harness = createHarness();

  harness.enter();

  assert.equal(currentScenePreload(), null);
  assert.equal(isPreloadDisabled(), true);
});

test("basemap geometry stays below scene data with the mask above both", async () => {
  const harness = createHarness();
  (harness.map.layers.get("contours") as unknown as Record<string, unknown>).type = "symbol";
  harness.map.layers.set("soe-area-outline", {
    id: "soe-area-outline",
    layout: { visibility: "visible" },
  });

  // Liberty-like order: scene data mounts between early fills and the first symbol.
  const styleOrder = [
    "background",
    "landcover_wood",
    "relief",
    "contours",
    "rain",
    "overview",
    "soe-area-outline",
    "road_one_way_arrow",
    "bridge_motorway",
    "boundary_2",
    "highway-shield-non-us",
    "label_city",
  ];
  const types: Record<string, string> = {
    background: "background",
    landcover_wood: "fill",
    road_one_way_arrow: "symbol",
    bridge_motorway: "line",
    boundary_2: "line",
    "highway-shield-non-us": "symbol",
    label_city: "symbol",
  };
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: styleOrder.map((id) => ({ id, type: types[id] ?? "raster" })),
  });

  const basemapIds = [
    "background",
    "landcover_wood",
    "road_one_way_arrow",
    "bridge_motorway",
    "boundary_2",
    "highway-shield-non-us",
    "label_city",
  ];

  for (const id of basemapIds) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const order = [...styleOrder];
  const place = (id: string, beforeId?: string) => {
    const at = order.indexOf(id);

    if (at >= 0) order.splice(at, 1);

    const anchor = beforeId === undefined ? order.length : order.indexOf(beforeId);
    order.splice(anchor < 0 ? order.length : anchor, 0, id);
  };

  const originalAdd = harness.map.addLayer.bind(harness.map);
  harness.map.addLayer = (layer: { id: string }, beforeId?: string) => {
    place(layer.id, beforeId);
    return originalAdd(layer as never);
  };

  const originalMove = harness.map.moveLayer.bind(harness.map);
  harness.map.moveLayer = ((id: string, beforeId?: string) => {
    place(id, beforeId);
    return originalMove(id, beforeId);
  }) as typeof harness.map.moveLayer;

  const originalRemove = harness.map.removeLayer.bind(harness.map);
  harness.map.removeLayer = (id: string) => {
    const at = order.indexOf(id);
    if (at >= 0) order.splice(at, 1);
    return originalRemove(id);
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(harness.map.getLayer(MASK_ID));
  assertFadeCovers(harness.map);
  assert.deepEqual(order, [
    "background",
    "landcover_wood",
    "bridge_motorway",
    "boundary_2",
    "relief",
    "rain",
    "overview",
    "contours",
    MASK_ID,
    "road_one_way_arrow",
    "highway-shield-non-us",
    "label_city",
    FADE_ID,
    BORDER_LINE_ID,
    BORDER_DISPUTED_ID,
    COAST_MASK_ID,
    "soe-area-outline",
  ]);

  harness.mode.exit();
  await settle();

  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.getLayer(FADE_ID), undefined);
  assert.deepEqual(
    order.filter((id) => !["relief", "contours", "rain", "overview"].includes(id)),
    [
      "soe-area-outline",
      "background",
      "landcover_wood",
      "road_one_way_arrow",
      "bridge_motorway",
      "boundary_2",
      "highway-shield-non-us",
      "label_city",
    ],
  );
});

test("the borders and coast masks sit above scene data with the outline on top", async () => {
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(order.indexOf("overview") < order.indexOf(BORDER_LINE_ID));
  assert.ok(order.indexOf(MASK_ID) < order.indexOf(BORDER_LINE_ID));
  assert.ok(order.indexOf(FADE_ID) < order.indexOf(BORDER_LINE_ID));
  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(MASK_ID) < order.indexOf("label_city"));
  assert.ok(order.indexOf("label_city") < order.indexOf(FADE_ID));
  assert.ok(order.indexOf(FADE_ID) < order.indexOf("soe-area-outline"));
  assert.equal(harness.map.sources.size, 2);
  assert.ok(harness.map.sources.has("openmaptiles"));
  assert.equal(harness.map.getLayer("soe-ocean-cover"), undefined);
  assert.equal(harness.map.getLayer("soe-coast-stroke"), undefined);

  harness.mode.exit();
  await settle();

  assert.equal(harness.map.getLayer(BORDER_LINE_ID), undefined);
  assert.equal(harness.map.getLayer(COAST_MASK_ID), undefined);
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.getLayer(FADE_ID), undefined);
  assert.equal(harness.map.sources.size, 1);
});

test("inland water stays above scene data below the mask through entry and exit", async () => {
  storeMapDetailsShown(false);

  const harness = phasedHarness();
  const { order, waterFilter, waterPaint } = seedOceanBasemap(harness);
  (harness.map.layers.get("contours") as unknown as Record<string, unknown>).type = "symbol";

  harness.enter();
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));

  // A scrub after the curtain starts reprepares instead of staging stale work.
  const stale = harness.curtain!;
  harness.onTime!("2020-02-01", "2020-02");
  stale.cover();
  await settle();
  await settle();

  assert.deepEqual(harness.preparationTimes, [null, "2020-02-01"]);
  assert.ok(stale !== harness.curtain);

  const fresh = harness.curtain!;
  fresh.cover();

  assertSceneOrder(harness, order, ["relief", "contours", "rain", "overview"]);

  const cover = harness.map.layers.get(INLAND_WATER_ID) as unknown as Record<string, unknown>;

  assert.equal(cover.source, "openmaptiles");
  assert.equal(cover["source-layer"], "water");
  assert.deepEqual(cover.paint, waterPaint);
  assert.deepEqual(cover.filter, ["all", waterFilter, ["!=", ["get", "class"], "ocean"]]);

  fresh.fade();
  fresh.finish();

  assertSceneOrder(harness, order, ["relief", "contours", "rain", "overview"]);

  // A card display change keeps the staged order.
  const store = harness.mountStore as {
    dispatch(action: { kind: string; update(display: never): void }): void;
  };
  store.dispatch({
    kind: "display",
    update: (display) => {
      const state = display as { outline: { widthPx: number } };
      state.outline.widthPx = 3;
    },
  });

  assertSceneOrder(harness, order, ["relief", "contours", "rain", "overview"]);

  // The details toggle shows and hides basemap names without moving the covers.
  storeMapDetailsShown(true);

  assertSceneOrder(harness, order, ["relief", "contours", "rain", "overview"]);
  assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "visible");

  storeMapDetailsShown(false);

  assertSceneOrder(harness, order, ["relief", "contours", "rain", "overview"]);
  assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "none");

  // A units change swaps in new symbol layers below the inland cover.
  harness.map.layers.set("contours-ft", {
    id: "contours-ft",
    type: "symbol",
    layout: { visibility: "visible" },
  });
  harness.map.layers.delete("contours");
  harness.onUnits!("ft", { terrain: "ft" }, ["relief", "contours-ft", "rain", "overview"]);

  assertSceneOrder(harness, order, ["relief", "contours-ft", "rain", "overview"]);

  harness.mode.exit();
  await settle();

  assert.equal(harness.map.getLayer(INLAND_WATER_ID), undefined);
  assert.equal(harness.map.getLayer(COAST_MASK_ID), undefined);
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.getLayer(FADE_ID), undefined);
  assert.equal(harness.map.filters.size, 0);
  assert.deepEqual(
    order.filter(
      (id) =>
        ![
          MASK_ID,
          FADE_ID,
          INLAND_WATER_ID,
          BORDER_LINE_ID,
          BORDER_DISPUTED_ID,
          COAST_MASK_ID,
          ...DATA_IDS,
          "contours-ft",
        ].includes(id),
    ),
    [
      "soe-area-outline",
      "background",
      "water",
      "label_city",
      "water_name_point_label",
      "water_name_line_label",
    ],
  );

  storeMapDetailsShown(false);
});

test("sea labels stay below the fade with the coast stack above scene data", async () => {
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(order.indexOf(MASK_ID) < order.indexOf("water_name_point_label"));
  assert.ok(order.indexOf("water_name_point_label") < order.indexOf(FADE_ID));
  assert.ok(order.indexOf("water_name_line_label") < order.indexOf(FADE_ID));
  assert.ok(order.indexOf("water_name_point_label") < order.indexOf("water_name_line_label"));
  assert.ok(order.indexOf("water_name_point_label") < order.indexOf(BORDER_LINE_ID));
  assert.ok(order.indexOf(FADE_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));
});

test("the outline sits above the mask, the fade, and the coast stack", async () => {
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(order.indexOf(MASK_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(FADE_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf("water_name_point_label") < order.indexOf(FADE_ID));
});

test("a later layer update keeps new symbols below the masks and the coast below the outline", async () => {
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  harness.map.layers.set("contours-ft", {
    id: "contours-ft",
    type: "symbol",
    layout: { visibility: "visible" },
  });
  harness.onUnits!("ft", { terrain: "ft" }, ["relief", "contours-ft", "rain", "overview"]);

  assert.ok(order.indexOf("contours-ft") < order.indexOf(MASK_ID));
  assert.ok(order.indexOf("contours-ft") < order.indexOf(BORDER_LINE_ID));
  assert.ok(order.indexOf(MASK_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(FADE_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf("water_name_point_label") < order.indexOf("water_name_line_label"));
});

test("the border runs replace the outline under the coast mask at every zoom", async () => {
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(withRuns([[0, 0, 2, 0]]));
  await settle();

  const line = harness.map.layers.get(BORDER_LINE_ID)!;
  const disputed = harness.map.layers.get(BORDER_DISPUTED_ID)!;

  assert.equal(line.source, BORDER_SOURCE_ID);
  assert.equal(line.minzoom, undefined);
  assert.equal(line.maxzoom, undefined);
  assert.equal(disputed.source, BORDER_SOURCE_ID);
  assert.deepEqual(harness.map.sources.get(BORDER_SOURCE_ID), {
    type: "geojson",
    tolerance: 0,
    data: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { disputed: 0 },
          geometry: {
            type: "LineString",
            coordinates: [
              [42, 5],
              [33, 5],
              [33, -5],
              [42, -5],
              [42, 5],
            ],
          },
        },
      ],
    },
  });
  assert.equal(harness.map.getLayer("soe-area-outline")!.layout.visibility, "none");

  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(BORDER_DISPUTED_ID));
  assert.ok(order.indexOf(BORDER_DISPUTED_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));

  harness.mode.exit();
  await settle();

  for (const id of [BORDER_LINE_ID, BORDER_DISPUTED_ID]) {
    assert.equal(harness.map.getLayer(id), undefined, id);
  }
  assert.equal(harness.map.getSource(BORDER_SOURCE_ID), undefined);
});

test("a scene with border runs draws them even when the basemap has no water", async () => {
  const harness = createHarness();
  harness.map.layers.set("soe-area-outline", {
    id: "soe-area-outline",
    layout: { visibility: "visible" },
  });

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(withRuns([[0, 0, 2, 0]]));
  await settle();

  assert.ok(harness.map.getLayer(BORDER_LINE_ID));
  assert.equal(harness.map.getLayer("soe-area-outline")!.layout.visibility, "none");
});

test("a scene without border runs draws its whole outline as a solid line", async () => {
  const harness = createHarness();
  seedOceanBasemap(harness, { boundary: true });

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.deepEqual(
    (harness.map.sources.get(BORDER_SOURCE_ID) as { data: { features: unknown[] } }).data.features,
    [
      {
        type: "Feature",
        properties: { disputed: 0 },
        geometry: {
          type: "LineString",
          coordinates: [
            [33, -5],
            [42, -5],
            [42, 5],
            [33, 5],
            [33, -5],
          ],
        },
      },
    ],
  );
  assert.equal(harness.map.getLayer("soe-area-outline")!.layout.visibility, "none");
});

test("an island with no land borders draws its coast as the border line", async () => {
  const harness = createHarness();
  seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(withRuns([]));
  await settle();

  const { features } = (
    harness.map.sources.get(BORDER_SOURCE_ID) as {
      data: { features: { properties: { disputed: number } }[] };
    }
  ).data;

  assert.equal(features.length, 1);
  assert.equal(features[0].properties.disputed, 0);
  assert.ok(harness.map.getLayer(BORDER_LINE_ID));
  assert.equal(harness.map.getLayer("soe-area-outline")!.layout.visibility, "none");
});

test("the borders and the coast mask mount inside the curtain", async () => {
  const harness = phasedHarness();
  seedOceanBasemap(harness);

  harness.enter();
  await settle();
  await finishPreparation(harness);

  assert.equal(harness.map.getLayer(BORDER_LINE_ID), undefined);
  assert.equal(harness.map.getLayer(COAST_MASK_ID), undefined);

  harness.land();
  await settle();

  assert.equal(harness.map.getLayer(BORDER_LINE_ID), undefined);
  assert.equal(harness.map.getLayer(COAST_MASK_ID), undefined);

  harness.curtain!.cover();

  assert.ok(harness.map.getLayer(BORDER_LINE_ID));
  assert.ok(harness.map.getLayer(COAST_MASK_ID));

  harness.curtain!.fade();
  harness.curtain!.finish();

  await exitActiveHarness();
});

test("a theme change refills the masks and exit stops watching", async () => {
  storeMapDetailsShown(false);
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  const callbacks = new Set<(records: unknown) => void>();
  const disconnected: object[] = [];
  const previousObserver = (globalThis as Record<string, unknown>).MutationObserver;
  (globalThis as Record<string, unknown>).MutationObserver = class {
    constructor(private readonly callback: (records: unknown) => void) {}
    observe() {
      callbacks.add(this.callback);
    }
    disconnect() {
      disconnected.push(this);
    }
  };

  try {
    harness.enter();
    harness.data.resolve();
    harness.geometry.resolve(FEATURE);
    await settle();

    assert.equal(callbacks.size, 1);

    const painted: [string, unknown][] = [];
    const stub = harness.map as unknown as Record<string, unknown>;
    const originalSetPaint = harness.map.setPaintProperty.bind(harness.map);
    stub.setPaintProperty = (id: string, name: string, value: unknown) => {
      painted.push([id, value]);
      return originalSetPaint(id, name, value);
    };

    const orderBefore = [...order];

    const repaintWith = async (color: string) => {
      const previousStyle = globalThis.getComputedStyle;
      (globalThis as Record<string, unknown>).getComputedStyle = () => ({
        getPropertyValue: () => color,
      });

      try {
        for (const callback of [...callbacks]) callback([]);
      } finally {
        globalThis.getComputedStyle = previousStyle;
      }
      await settle();
    };

    await repaintWith("#111111");

    assert.deepEqual(painted, []);
    assert.deepEqual(order, orderBefore);
    assert.equal(maskFillOpacity(harness.map), 1);
    assert.equal(fadeFillOpacity(harness.map), 1);
    assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "none");

    storeMapDetailsShown(true);

    assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "visible");

    painted.length = 0;
    const orderOn = [...order];
    await repaintWith("#222222");

    assert.deepEqual(painted, []);
    assert.deepEqual(order, orderOn);
    assert.equal(maskFillOpacity(harness.map), 1);
    assert.equal(fadeFillOpacity(harness.map), 1);
    assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "visible");

    storeMapDetailsShown(false);

    assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "none");

    painted.length = 0;
    const orderOff = [...order];
    await repaintWith("#333333");

    assert.deepEqual(painted, []);
    assert.deepEqual(order, orderOff);
    assert.equal(maskFillOpacity(harness.map), 1);
    assert.equal(fadeFillOpacity(harness.map), 1);
    assert.equal(harness.map.getLayer(FADE_ID)?.layout.visibility, "none");

    harness.mode.exit();
    await settle();

    assert.equal(disconnected.length, 1);
  } finally {
    storeMapDetailsShown(false);
    if (previousObserver === undefined) {
      Reflect.deleteProperty(globalThis, "MutationObserver");
    } else {
      (globalThis as Record<string, unknown>).MutationObserver = previousObserver;
    }
  }
});

test("scene entry without basemap water adds no inland cover", async () => {
  const harness = createHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.equal(harness.map.getLayer(INLAND_WATER_ID), undefined);
  assert.ok(harness.map.getLayer(COAST_MASK_ID));

  harness.mode.exit();
  await settle();

  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.getLayer(INLAND_WATER_ID), undefined);
  assert.equal(harness.map.getLayer(COAST_MASK_ID), undefined);
});

test("the borders share the outline paint and the second mask is kept through context loss", async () => {
  const harness = createHarness();
  const { order } = seedOceanBasemap(harness);

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));
  assert.deepEqual([...harness.keptLayers].sort(), [COAST_MASK_ID, FADE_ID, MASK_ID]);

  harness.mode.exit();
  await settle();

  assert.equal(harness.map.getLayer(COAST_MASK_ID), undefined);
  assert.deepEqual([...harness.keptLayers], []);
});

test("scene entry hides fully-outside basemap features and exit restores filters", async () => {
  const harness = createHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "road_minor", type: "line" },
      { id: "building_3d", type: "fill-extrusion" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "road_minor", "building_3d", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const filters = new Map<string, unknown>([["road_minor", ["==", ["get", "class"], "minor"]]]);
  const writes: [string, unknown][] = [];
  const stub = harness.map as unknown as Record<string, unknown>;
  stub.getFilter = (id: string) => filters.get(id);
  stub.setFilter = (id: string, filter: unknown) => {
    writes.push([id, filter]);
    if (filter === null || filter === undefined) filters.delete(id);
    else filters.set(id, filter);
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  const clipped = new Map(writes);

  for (const id of ["background", "road_minor", "building_3d", "label_city"]) {
    assert.ok(JSON.stringify(clipped.get(id)).includes("within"), id);
  }

  assert.ok(JSON.stringify(clipped.get("road_minor")).includes("minor"));
  assert.ok(!clipped.has("relief") && !clipped.has(MASK_ID) && !clipped.has(FADE_ID));

  writes.length = 0;
  harness.mode.exit();
  await settle();

  const restored = new Map(writes);

  assert.deepEqual(restored.get("road_minor"), ["==", ["get", "class"], "minor"]);
  assert.equal(restored.get("background"), null);
  assert.equal(restored.get("label_city"), null);
});

test("a camera gesture hides basemap symbols and restores the details choice", async () => {
  const harness = createHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });
  harness.map.layers.set("label_city", { id: "label_city", layout: { visibility: "visible" } });

  const visibilities = new Map<string, unknown>();
  const stub = harness.map as unknown as Record<string, unknown>;
  stub.getLayoutProperty = (id: string) => visibilities.get(id);
  stub.setLayoutProperty = (id: string, _property: string, value: unknown) => {
    visibilities.set(id, value);
  };

  const storage = new Map<string, string>();
  const globals = globalThis as Record<string, unknown>;
  const previousStorage = globals.localStorage;
  globals.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  };

  try {
    harness.enter();
    storeMapDetailsShown(true);
    harness.data.resolve();
    harness.geometry.resolve(FEATURE);
    await settle();

    assert.equal(visibilities.get("label_city"), "visible");

    visibilities.clear();
    harness.map.emit("movestart");

    assert.equal(visibilities.get("label_city"), "none");

    // A details change mid-gesture waits for moveend instead of showing symbols.
    storeMapDetailsShown(false);

    assert.equal(visibilities.get("label_city"), "none");

    storeMapDetailsShown(true);
    harness.map.emit("moveend");

    assert.equal(visibilities.get("label_city"), "visible");
  } finally {
    if (previousStorage === undefined) Reflect.deleteProperty(globals, "localStorage");
    else globals.localStorage = previousStorage;
    storeMapDetailsShown(false);
  }
});

test("basemap symbols stay visible until the curtain stages when details are off", async () => {
  storeMapDetailsShown(false);

  const harness = phasedHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const visibilityOf = () => harness.map.getLayer("label_city")?.layout.visibility;
  harness.enter();
  await settle();

  assert.equal(visibilityOf(), "visible");

  // An early toggle or gesture must not hide the names before the curtain.
  storeMapDetailsShown(false);

  assert.equal(visibilityOf(), "visible");

  harness.map.emit("movestart");
  harness.map.emit("moveend");

  assert.equal(visibilityOf(), "visible");

  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);
  assert.equal(visibilityOf(), "visible");

  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assert.equal(visibilityOf(), "visible");

  harness.curtain!.cover();

  assert.equal(visibilityOf(), "none");

  harness.curtain!.fade();
  harness.curtain!.finish();

  assert.equal(visibilityOf(), "none");

  storeMapDetailsShown(false);
});

test("the basemap clip keeps an area crossing 180 in its 0 to 360 frame", async () => {
  const harness = createHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const writes: [string, unknown][] = [];
  const stub = harness.map as unknown as Record<string, unknown>;
  stub.getFilter = () => undefined;
  stub.setFilter = (id: string, filter: unknown) => {
    writes.push([id, filter]);
  };

  const crossing = {
    ...(SCENE as unknown as Record<string, unknown>),
    area: { bbox: [179, -5, 181, 5], geometry_href: "/area.geojson" },
  } as unknown as Scene;
  harness.mode.enter(crossing, { time: null, entry: "replace" });
  harness.data.resolve();
  harness.geometry.resolve({
    ...FEATURE,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [179, -5],
          [181, -5],
          [181, 5],
          [179, 5],
          [179, -5],
        ],
      ],
    },
  });
  await settle();

  const clipped = new Map(writes);

  for (const id of ["background", "label_city"]) {
    const dumped = JSON.stringify(clipped.get(id));

    assert.ok(dumped.includes("within"), id);
    assert.ok(dumped.includes("179"), id);
    assert.ok(dumped.includes("181"), id);
  }

  assert.ok(!clipped.has("relief") && !clipped.has(MASK_ID) && !clipped.has(FADE_ID));
});

test("the basemap clip covers every part of a multi-part area", async () => {
  const harness = createHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const writes: [string, unknown][] = [];
  const stub = harness.map as unknown as Record<string, unknown>;
  stub.getFilter = () => undefined;
  stub.setFilter = (id: string, filter: unknown) => {
    writes.push([id, filter]);
  };

  const scattered = {
    ...(SCENE as unknown as Record<string, unknown>),
    area: { bbox: [0, 0, 11, 11], geometry_href: "/area.geojson" },
  } as unknown as Scene;
  harness.mode.enter(scattered, { time: null, entry: "replace" });
  harness.data.resolve();
  // A hole exercises the multi-ring path through the stubbed polygon parts.
  harness.geometry.resolve({
    ...FEATURE,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [11, 0],
          [11, 11],
          [0, 11],
          [0, 0],
        ],
        [
          [4, 4],
          [6, 4],
          [6, 6],
          [4, 6],
          [4, 4],
        ],
      ],
    },
  });
  await settle();

  const clipped = new Map(writes);

  for (const id of ["background", "label_city"]) {
    const dumped = JSON.stringify(clipped.get(id));
    assert.ok(dumped.includes("within"), id);
    assert.ok(dumped.includes("11"), id);
  }

  const mask = (clipped.get("background") as unknown[])[1] as unknown[];
  const vertices = JSON.stringify(mask).split("[").length;

  assert.ok(vertices < 100, `the bbox clip stays cheap, got ${vertices} brackets`);
  assert.ok(!clipped.has("relief") && !clipped.has(MASK_ID) && !clipped.has(FADE_ID));
});

test("exiting a scene removes the fade and shows details again", async () => {
  const harness = createHarness();
  const layouts: [string, string | undefined][] = [];
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "poi_transit", type: "symbol" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["poi_transit", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  (harness.map as unknown as Record<string, unknown>).getLayoutProperty = (id: string) =>
    (harness.map.layers.get(id) as unknown as { layout: { visibility?: string } })?.layout
      ?.visibility;
  (harness.map as unknown as Record<string, unknown>).setLayoutProperty = (
    id: string,
    _name: string,
    value: string | undefined,
  ) => {
    if (id.startsWith("soe-border") || id === "soe-area-outline") return;

    layouts.push([id, value]);
    const layer = harness.map.layers.get(id) as unknown as { layout?: { visibility?: string } };
    if (layer) {
      layer.layout ??= {};
      layer.layout.visibility = value;
    }
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(harness.map.getLayer(FADE_ID));

  harness.mode.exit();
  await settle();

  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.getLayer(FADE_ID), undefined);
  assert.ok(layouts.some(([id, value]) => id === "poi_transit" && value === "visible"));
});

test("every basemap symbol hides in scenes and follows the toggle", async () => {
  const { storeMapDetailsShown } = await import("./display-state.ts");
  storeMapDetailsShown(false);

  const harness = createHarness();
  const layouts: [string, string | undefined][] = [];
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "poi_transit", type: "symbol" },
      { id: "road_one_way_arrow", type: "symbol" },
      { id: "highway-shield-non-us", type: "symbol" },
      { id: "highway-name-minor", type: "symbol" },
      { id: "label_city", type: "symbol" },
      { id: "airport", type: "symbol" },
      { id: "highway-name-major", type: "symbol" },
    ],
  });

  for (const id of [
    "poi_transit",
    "road_one_way_arrow",
    "highway-shield-non-us",
    "highway-name-minor",
    "label_city",
    "airport",
    "highway-name-major",
  ]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  (harness.map as unknown as Record<string, unknown>).getLayoutProperty = (id: string) =>
    (harness.map.layers.get(id) as unknown as { layout: { visibility?: string } })?.layout
      ?.visibility;
  (harness.map as unknown as Record<string, unknown>).setLayoutProperty = (
    id: string,
    _name: string,
    value: string | undefined,
  ) => {
    if (id.startsWith("soe-border") || id === "soe-area-outline") return;

    layouts.push([id, value]);
    const layer = harness.map.layers.get(id) as unknown as { layout?: { visibility?: string } };
    if (layer) {
      layer.layout ??= {};
      layer.layout.visibility = value;
    }
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  const hidden = layouts
    .filter(([, value]) => value === "none")
    .map(([id]) => id)
    .filter((id) => id !== FADE_ID)
    .sort();

  assert.deepEqual(hidden, [
    "airport",
    "highway-name-major",
    "highway-name-minor",
    "highway-shield-non-us",
    "label_city",
    "poi_transit",
    "road_one_way_arrow",
  ]);
  assert.ok(layouts.some(([id, value]) => id === FADE_ID && value === "none"));

  layouts.length = 0;
  storeMapDetailsShown(true);

  const shown = layouts
    .filter(([, value]) => value === "visible")
    .map(([id]) => id)
    .filter((id) => id !== FADE_ID)
    .sort();

  assert.deepEqual(shown, [
    "airport",
    "highway-name-major",
    "highway-name-minor",
    "highway-shield-non-us",
    "label_city",
    "poi_transit",
    "road_one_way_arrow",
  ]);
  assert.ok(layouts.some(([id, value]) => id === FADE_ID && value === "visible"));

  storeMapDetailsShown(false);
});

test("the fade hides when details are off and shows with them", async () => {
  const { storeMapDetailsShown } = await import("./display-state.ts");
  storeMapDetailsShown(false);

  const harness = createHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [{ id: "label_city", type: "symbol" }],
  });
  harness.map.layers.set("label_city", { id: "label_city", layout: { visibility: "visible" } });

  const layouts: [string, string | undefined][] = [];
  (harness.map as unknown as Record<string, unknown>).getLayoutProperty = (id: string) =>
    (harness.map.layers.get(id) as unknown as { layout: { visibility?: string } })?.layout
      ?.visibility;
  (harness.map as unknown as Record<string, unknown>).setLayoutProperty = (
    id: string,
    _name: string,
    value: string | undefined,
  ) => {
    if (id.startsWith("soe-border") || id === "soe-area-outline") return;

    layouts.push([id, value]);
    const layer = harness.map.layers.get(id) as unknown as { layout?: { visibility?: string } };
    if (layer) {
      layer.layout ??= {};
      layer.layout.visibility = value;
    }
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(layouts.some(([id, value]) => id === FADE_ID && value === "none"));

  layouts.length = 0;
  storeMapDetailsShown(true);

  assert.ok(layouts.some(([id, value]) => id === FADE_ID && value === "visible"));

  layouts.length = 0;
  storeMapDetailsShown(false);

  assert.ok(layouts.some(([id, value]) => id === FADE_ID && value === "none"));

  storeMapDetailsShown(false);
});

test("an originally hidden symbol shows with the toggle but exit restores it", async () => {
  const harness = createHarness();
  const layouts: [string, string | undefined][] = [];

  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "poi_hidden", type: "symbol" },
      { id: "poi_plain", type: "symbol" },
      { id: "label_city", type: "symbol" },
    ],
  });

  harness.map.layers.set("poi_hidden", { id: "poi_hidden", layout: { visibility: "none" } });
  harness.map.layers.set("poi_plain", { id: "poi_plain", layout: {} });
  harness.map.layers.set("label_city", { id: "label_city", layout: { visibility: "visible" } });

  (harness.map as unknown as Record<string, unknown>).getLayoutProperty = (id: string) =>
    (harness.map.layers.get(id) as unknown as { layout: { visibility?: string } })?.layout
      ?.visibility;
  (harness.map as unknown as Record<string, unknown>).setLayoutProperty = (
    id: string,
    _name: string,
    value: string | undefined,
  ) => {
    if (id.startsWith("soe-border") || id === "soe-area-outline") return;

    layouts.push([id, value]);
    const layer = harness.map.layers.get(id) as unknown as { layout?: { visibility?: string } };
    if (layer) {
      layer.layout ??= {};
      layer.layout.visibility = value;
    }
  };

  const { storeMapDetailsShown } = await import("./display-state.ts");

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.deepEqual(layouts, [
    ["poi_hidden", "none"],
    ["poi_plain", "none"],
    ["label_city", "none"],
    [FADE_ID, "none"],
  ]);

  layouts.length = 0;
  storeMapDetailsShown(true);

  assert.deepEqual(layouts, [
    ["poi_hidden", "visible"],
    ["poi_plain", "visible"],
    ["label_city", "visible"],
    [FADE_ID, "visible"],
  ]);

  layouts.length = 0;
  harness.mode.exit();
  await settle();

  assert.deepEqual(layouts, [
    ["poi_hidden", "none"],
    ["poi_plain", undefined],
    ["label_city", "visible"],
  ]);

  layouts.length = 0;
  storeMapDetailsShown(false);

  // The stub unmount removes scene layers without re-adding them, so reseed them.
  for (const id of DATA_IDS) {
    if (!harness.map.layers.has(id)) harness.map.layers.set(id, { id, layout: {} });
  }

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.deepEqual(layouts, [
    ["poi_hidden", "none"],
    ["poi_plain", "none"],
    ["label_city", "none"],
    [FADE_ID, "none"],
  ]);
});

test("scene symbols stay out of the details toggle", async () => {
  const { storeMapDetailsShown } = await import("./display-state.ts");
  storeMapDetailsShown(false);

  const harness = createHarness();
  (harness.map.layers.get("contours") as unknown as Record<string, unknown>).type = "symbol";
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "contours", type: "symbol" },
      { id: "rain", type: "raster" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const layouts: [string, string | undefined][] = [];
  (harness.map as unknown as Record<string, unknown>).getLayoutProperty = (id: string) =>
    (harness.map.layers.get(id) as unknown as { layout: { visibility?: string } })?.layout
      ?.visibility;
  (harness.map as unknown as Record<string, unknown>).setLayoutProperty = (
    id: string,
    _name: string,
    value: string | undefined,
  ) => {
    if (id.startsWith("soe-border") || id === "soe-area-outline") return;

    layouts.push([id, value]);
    const layer = harness.map.layers.get(id) as unknown as { layout?: { visibility?: string } };
    if (layer) {
      layer.layout ??= {};
      layer.layout.visibility = value;
    }
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.deepEqual(layouts, [
    ["label_city", "none"],
    [FADE_ID, "none"],
  ]);

  layouts.length = 0;
  storeMapDetailsShown(true);

  assert.deepEqual(layouts, [
    ["label_city", "visible"],
    [FADE_ID, "visible"],
  ]);

  layouts.length = 0;
  harness.mode.exit();
  await settle();

  assert.deepEqual(layouts, [["label_city", "visible"]]);

  storeMapDetailsShown(false);
});

test("the Map details toggle defaults off and persists per browser", async (context) => {
  const window = new Window({ url: "http://localhost" });
  context.after(() => void window.happyDOM.abort());
  installBrowser(context, window);
  window.localStorage.clear();

  const { act } = await import("react");
  const { mountSceneColumn } = await import("./ui/scene-column.tsx");
  const { createSceneStore } = await import("./scene-store.ts");
  const { loadMapDetailsShown } = await import("./display-state.ts");

  const rain = {
    id: "rain",
    title: "Rainfall",
    units: "",
    style: { kind: "field", encodings: ["ramp"] },
  } as unknown as Scene;
  const store = createSceneStore([rain] as never, {
    layers: {},
    off: new Set(),
    showAs: {},
    outline: { ...DEFAULT_OUTLINE },
  });

  const container = document.createElement("div");
  document.body.append(container);

  let column: { unmount(): void } | null = null;
  await act(async () => {
    column = mountSceneColumn(container, {
      mounted: [
        {
          layer: rain as never,
          view: {
            parts: [{ id: "rain", label: "rain", layerIds: ["rain"] }],
            options: [],
            time: null,
            setTime: () => {},
            legend: () => null,
            destroy: () => {},
          },
        },
      ],
      blend: null,
      store,
      onOutline: () => {},
    });
  });

  const card = [...container.querySelectorAll(".card")].find((element) =>
    (element.textContent ?? "").includes("Map details"),
  )!;
  const input = card.querySelector('input[role="switch"]') as HTMLInputElement;

  assert.equal(input.checked, false);
  assert.equal(loadMapDetailsShown(), false);

  await act(async () => {
    input.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  assert.equal(input.checked, true);
  assert.equal(loadMapDetailsShown(), true);
  assertSameNode(
    card,
    [...container.querySelectorAll(".card")].find((element) =>
      (element.textContent ?? "").includes("Map details"),
    ),
  );

  window.localStorage.clear();
  await act(async () => column!.unmount());
});

test("a static entry with no linked time still flies once ready", async () => {
  const harness = createHarness();
  harness.enter(null);
  harness.geometry.resolve(FEATURE);
  harness.data.resolve();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assert.equal(harness.statuses.at(-1), "");
});

test("closing during the wait starts no flight", async () => {
  const harness = createHarness();
  harness.enter();
  harness.mode.exit();

  const writes = harness.map.rangeWrites;
  harness.geometry.resolve(FEATURE);
  harness.data.resolve();
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(harness.events, []);
  assert.deepEqual(harness.notes, []);
  assert.equal(harness.map.rangeWrites, writes);
  assertListenersRemoved(harness.map);
});

test("closing during geometry loading ignores late completion", async () => {
  const harness = createHarness();
  harness.enter();
  harness.mode.exit();

  const writes = harness.map.rangeWrites;
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.rangeWrites, writes);
  assert.deepEqual(harness.notes, []);
  assertListenersRemoved(harness.map);
});

test("closing right after the masks are added cannot reveal disposed layers", async () => {
  const harness = createHarness();
  harness.enter();
  harness.geometry.resolve(FEATURE);
  await settle();
  harness.mode.exit();

  const writes = harness.map.rangeWrites;
  await settle();

  assert.equal(harness.map.rangeWrites, writes);
  assert.equal(harness.map.getLayer(FADE_ID), undefined);
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.deepEqual(harness.notes, []);
  assertListenersRemoved(harness.map);
});

test("the masks get every outline of the area, lakes included", async () => {
  const harness = createHarness();
  harness.enter();
  harness.data.resolve();

  const lake = [
    [36, -1],
    [38, -1],
    [38, 1],
    [36, 1],
    [36, -1],
  ];
  harness.geometry.resolve({
    ...FEATURE,
    geometry: { type: "Polygon", coordinates: [FEATURE.geometry.coordinates[0], lake] },
  });
  await settle();

  assert.deepEqual(harness.maskRings, [FEATURE.geometry.coordinates[0], lake]);
});

test("the masks are kept through a context loss until the scene closes", async () => {
  const harness = createHarness();
  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.deepEqual([...harness.keptLayers].sort(), [COAST_MASK_ID, FADE_ID, MASK_ID]);

  harness.mode.exit();

  assert.deepEqual([...harness.keptLayers], []);
});

test("scene entry adds no tile warm-up listeners", async () => {
  const harness = createHarness();
  harness.enter();

  assert.equal(harness.map.listeners.get("zoom")?.size ?? 0, 0);
  assert.equal(harness.map.listeners.get("move")?.size ?? 0, 0);

  harness.mode.exit();

  assert.equal(harness.map.listeners.get("zoom")?.size ?? 0, 0);
  assert.equal(harness.map.listeners.get("move")?.size ?? 0, 0);
  assertListenersRemoved(harness.map);
});

test("the panel owner pushes history and forwards notice options to reopen", () => {
  const harness = createHarness();
  const pushedEntries: [unknown, string][] = [];
  const backCalls: string[] = [];
  let historyState: { panel?: string } | null = null;
  // The stubbed history records the owner boundary without browser navigation.
  Object.assign(globalThis, {
    history: {
      get state() {
        return historyState;
      },
      pushState(next: unknown, _title: string, url: string) {
        pushedEntries.push([next, url]);
        historyState = next as { panel?: string } | null;
      },
      replaceState(next: unknown) {
        historyState = next as { panel?: string } | null;
      },
      back() {
        backCalls.push("back");
      },
    },
  });

  harness.enter();

  const hooks = harness.panelHooks as {
    requestOpen(tab: string, options?: { scrollToNotices?: boolean }): void;
    requestClose(): void;
  };
  const recorded = harness as unknown as {
    panelCalls: [string, string?, { scrollToNotices?: boolean }?][];
    panelState: { open: boolean };
  };

  hooks.requestOpen("about", { scrollToNotices: true });

  assert.deepEqual(pushedEntries.at(-1), [{ panel: "about" }, "?scene=test"]);
  assert.deepEqual(recorded.panelCalls.at(-1), ["open", "about", { scrollToNotices: true }]);
  assert.equal(recorded.panelState.open, true);

  hooks.requestOpen("credits");

  assert.deepEqual(pushedEntries.at(-1), [{ panel: "credits" }, "?scene=test"]);
  assert.deepEqual(recorded.panelCalls.at(-1), ["open", "credits", undefined]);

  const callsBeforeBack = recorded.panelCalls.length;
  hooks.requestClose();

  assert.deepEqual(backCalls, ["back"]);
  assert.equal(recorded.panelCalls.length, callsBeforeBack);

  harness.mode.showFullscreen(null);

  assert.deepEqual(recorded.panelCalls.at(-1), ["close"]);
  assert.equal(recorded.panelState.open, false);

  harness.mode.showFullscreen("credits");

  assert.deepEqual(recorded.panelCalls.at(-1), ["open", "credits", undefined]);
  assert.equal(recorded.panelState.open, true);

  const callsWhileOpen = recorded.panelCalls.length;
  harness.mode.showFullscreen("credits");

  assert.equal(recorded.panelCalls.length, callsWhileOpen);

  harness.mode.showFullscreen(null);
  harness.mode.showFullscreen("unknown-tab");

  assert.deepEqual(recorded.panelCalls.at(-1), ["open", "about", undefined]);

  historyState = null;

  const callsBeforeDirect = recorded.panelCalls.length;
  const backsBeforeDirect = backCalls.length;
  hooks.requestClose();

  assert.equal(recorded.panelCalls.length, callsBeforeDirect + 1);
  assert.deepEqual(recorded.panelCalls.at(-1), ["close"]);
  assert.equal(backCalls.length, backsBeforeDirect);
});

test("the owner and real panel keep history through Back and Forward", async (context) => {
  const window = new Window({ url: "http://localhost/?scene=test" });
  context.after(async () => {
    await exitActiveHarness();
    void window.happyDOM.abort();
  });

  const harness = createHarness();
  installBrowser(context, window);
  (globalThis as Record<string, unknown>).location = window.location;

  const previousHistory = (globalThis as Record<string, unknown>).history;
  (globalThis as Record<string, unknown>).history = window.history;
  context.after(() => {
    (globalThis as Record<string, unknown>).history = previousHistory;
  });

  const { act } = await import("react");
  const { createScenePanel: realCreate } = await import("./ui/scene-panel.tsx");
  const testState = harness as unknown as Record<string, unknown>;
  testState.useRealPanel = true;
  testState.realCreateScenePanel = realCreate;

  const column = document.createElement("div");
  const timeBar = document.createElement("div");
  const dialog = makeIntegrationDialog();
  document.body.append(column, timeBar, dialog);

  const roots = harness.roots as unknown as Record<string, unknown>;
  roots.column = column;
  roots.timeBar = timeBar;
  roots.dialog = dialog;

  const scrolled = installScrollSpy(context);
  const backCalls: string[] = [];
  const originalBack = window.history.back.bind(window.history);
  window.history.back = () => {
    backCalls.push("back");
    originalBack();
  };

  const originalReplace = window.history.replaceState.bind(window.history);
  window.history.replaceState = (next: unknown, title: string, url: string) => {
    // Happy-dom drops forward entries on a no-op replace while real browsers keep them.
    const candidate = new URL(url, window.location.href).href;
    if (candidate === window.location.href && next === window.history.state) return;

    return (originalReplace as (...replaceArgs: [unknown, string, string]) => void)(
      next,
      title,
      url,
    );
  };

  window.addEventListener("popstate", () => {
    const tab = (history.state as { panel?: string } | null)?.panel ?? null;
    harness.mode.showFullscreen(tab);
  });

  const scene = makeIntegrationScene();
  await act(async () => {
    harness.mode.enter(scene, { time: null, entry: "replace" });
  });

  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();
  await act(async () => {});

  assert.equal(history.state, null);
  assert.equal(dialog.open, false);

  const badge = [...column.querySelectorAll("button")].find((button) =>
    (button.textContent ?? "").includes("note"),
  )!;
  await act(async () => {
    badge.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  assert.deepEqual(history.state, { panel: "about" });
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "About");

  const aboutTab = [...dialog.querySelectorAll('[role="tab"]')].find(
    (button) => button.textContent === "About",
  ) as HTMLButtonElement;

  assertSameNode(document.activeElement, aboutTab);

  const main = dialog.querySelector("main") as HTMLElement;

  assert.equal(main.scrollTop, 0);
  assert.equal(dialog.querySelector("#notices-heading")?.textContent, "Notices and Limits");
  assert.ok(scrolled.includes("notices-heading"));

  main.scrollTop = 123;

  const closed = waitForPopstate(window, "closing the dialog did not navigate");
  await act(async () => {
    const event = new window.Event("cancel", { bubbles: true, cancelable: true });
    dialog.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  });

  assert.deepEqual(backCalls, ["back"]);

  await closed;
  await act(async () => {});

  assert.equal(dialog.open, false);
  assertSameNode(document.activeElement, column.querySelector(".expand"));

  main.scrollTop = 123;
  scrolled.length = 0;

  const reopened = waitForPopstate(window, "forward did not reopen the dialog");
  await act(async () => {
    history.forward();
  });

  await reopened;
  await act(async () => {});

  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "About");
  assertSameNode(document.activeElement, aboutTab);
  assert.equal(main.scrollTop, 0);
  assert.deepEqual(scrolled, []);

  await act(async () => {
    harness.mode.exit();
  });
});

test("chart commits update the share link without clobbering display or history", () => {
  const harness = createHarness();
  const replaced: [unknown, string][] = [];
  let historyState: { panel?: string } | null = null;
  Object.assign(globalThis, {
    history: {
      get state() {
        return historyState;
      },
      pushState(next: unknown, _title: string, url: string) {
        historyState = next as { panel?: string } | null;
        replaced.push([next, url]);
      },
      replaceState(next: unknown, _title: string, url: string) {
        historyState = next;
        replaced.push([next, url]);
      },
      back() {},
    },
  });

  harness.enter();
  replaced.length = 0;
  historyState = { panel: "charts" };

  harness.onCharts!("token123");

  assert.equal(replaced.length, 1);
  assert.equal(replaced[0][0], historyState);
  assert.match(replaced[0][1], /charts=token123/);
  assert.match(replaced[0][1], /scene=test/);
});

test("oversized chart commits keep a safe URL and recover through the owner", () => {
  const harness = createHarness();
  (globalThis as Record<string, unknown>).location = new URL("https://example.test/a-path/");

  const replaced: string[] = [];
  Object.assign(globalThis, {
    history: {
      get state() {
        return null;
      },
      pushState() {},
      replaceState(_next: unknown, _title: string, url: string) {
        replaced.push(url);
      },
      back() {},
    },
  });

  harness.enter();
  replaced.length = 0;

  harness.onCharts!("token123");

  assert.equal(replaced.length, 1);
  assert.match(replaced[0], /charts=token123/);

  const fittingUrl = replaced[0];

  assert.ok(fittingUrl.length <= 8192);
  assert.equal(harness.syncNotices.at(-1), undefined);

  harness.onCharts!("a".repeat(9000));

  assert.equal(replaced.length, 2);
  assert.equal(replaced[1], fittingUrl);
  assert.ok(replaced[1].length <= 8192);
  assert.match(replaced[1], /charts=token123/);
  assert.equal(harness.syncNotices.at(-1), "The share link is too long to include these charts.");

  harness.onCharts!("token123");

  assert.equal(replaced.length, 3);
  assert.match(replaced[2], /charts=token123/);
  assert.equal(replaced[2], fittingUrl);
  assert.equal(harness.syncNotices.at(-1), null);
});

test("a dirty editor holds the entry on browser back", () => {
  const harness = createHarness();
  Object.assign(globalThis, {
    history: {
      get state() {
        return null;
      },
      pushState(next: unknown) {
        (globalThis.sceneModeTest as Record<string, unknown>).pushed = next;
      },
      replaceState() {},
      back() {},
    },
  });

  harness.enter();
  (globalThis.sceneModeTest as Record<string, unknown>).editorDirty = true;

  const recorded = harness as unknown as { confirmCalls?: string[] };

  harness.mode.showFullscreen(null);

  assert.deepEqual(recorded.confirmCalls, ["confirm"]);
  assert.deepEqual((globalThis.sceneModeTest as Record<string, unknown>).pushed, {
    panel: "charts",
  });
});

test("entering a scene of a named area publishes its request link and exposes its target", () => {
  const harness = createHarness();
  const replaced: string[] = [];
  Object.assign(globalThis, {
    history: {
      state: null,
      pushState() {},
      replaceState(_state: unknown, _title: string, url: string) {
        replaced.push(url);
      },
      back() {},
    },
  });
  const named = {
    ...SCENE,
    area: { ...SCENE.area, boundary: { id: "ovt:NAIROBI" } },
    layers: [{ id: "terrain" }],
    period: null,
  } as unknown as Scene;

  harness.mode.enter(named, { time: null, entry: "replace", buildPanel: harness.buildPanel });

  assert.deepEqual(replaced.at(-1), "?area=ovt:NAIROBI&layers=terrain");
  assert.deepEqual(harness.mode.target(), {
    kind: "request",
    request: { area: "ovt:NAIROBI", layers: ["terrain"], from: null, to: null },
  });
});

test("a kept old scene id entry is rewritten to the request link", () => {
  const harness = createHarness();
  const replaced: string[] = [];
  Object.assign(globalThis, {
    history: {
      state: null,
      pushState() {},
      replaceState(_state: unknown, _title: string, url: string) {
        replaced.push(url);
      },
      back() {},
    },
    location: {
      pathname: "/",
      search: "?scene=0123456789abcdef0123",
      href: "http://localhost/?scene=0123456789abcdef0123",
    },
  });
  const named = {
    ...SCENE,
    area: { ...SCENE.area, boundary: { id: "ovt:NAIROBI" } },
    layers: [{ id: "terrain" }],
    period: null,
  } as unknown as Scene;

  harness.mode.enter(named, { time: null, entry: "keep", buildPanel: harness.buildPanel });

  assert.deepEqual(replaced.at(-1), "http://localhost/?area=ovt:NAIROBI&layers=terrain");
});

test("a kept entry that already reads the request link is left alone", () => {
  const harness = createHarness();
  const replaced: string[] = [];
  Object.assign(globalThis, {
    history: {
      state: null,
      pushState() {},
      replaceState(_state: unknown, _title: string, url: string) {
        replaced.push(url);
      },
      back() {},
    },
    location: {
      pathname: "/",
      search: "?area=ovt:NAIROBI&layers=terrain",
      href: "http://localhost/?area=ovt:NAIROBI&layers=terrain",
    },
  });
  const named = {
    ...SCENE,
    area: { ...SCENE.area, boundary: { id: "ovt:NAIROBI" } },
    layers: [{ id: "terrain" }],
    period: null,
  } as unknown as Scene;

  harness.mode.enter(named, { time: null, entry: "keep", buildPanel: harness.buildPanel });

  assert.deepEqual(replaced, []);
});

test("complete urls keep time display and panel at the exact boundary", async () => {
  const { isCompleteUrlOversized } = await import("./charts/state.ts");
  const { sceneUrl, withChartsToken } = await import("./scene-url.ts");

  const base = "https://example.test/a-long-application-path/?scene=test";
  const display = "&units=rain%3A%C2%B0F";
  const timeLabel = "2020-02";
  const relative = sceneUrl("test", timeLabel, display);
  const emptyAbsolute = new URL(withChartsToken(relative, ""), base).href;
  const tokenLength = 8192 - emptyAbsolute.length;

  assert.ok(tokenLength > 0);

  const token8192 = "a".repeat(tokenLength);
  const absolute8192 = new URL(withChartsToken(relative, token8192), base).href;

  assert.equal(absolute8192.length, 8192);
  assert.equal(isCompleteUrlOversized(absolute8192), false);
  assert.ok(absolute8192.includes("/a-long-application-path/"));
  assert.ok(absolute8192.includes("%C2%B0"));
  assert.ok(absolute8192.includes(timeLabel));

  const absolute8193 = new URL(withChartsToken(relative, `${token8192}a`), base).href;

  assert.equal(absolute8193.length, 8193);
  assert.equal(isCompleteUrlOversized(absolute8193), true);
});

test("exact-boundary chart tokens keep display and time in controller history", async () => {
  const { isCompleteUrlOversized } = await import("./charts/state.ts");
  const { sceneUrl } = await import("./scene-url.ts");
  const page = "https://example.test/a-long-application-path/?scene=test";
  (globalThis as Record<string, unknown>).location = new URL(page);

  const display = "&units=rain%3A%C2%B0F";
  const emptyComplete = new URL(sceneUrl("test", "2020-02", display), page).href;
  const fittingLength = 8192 - emptyComplete.length - "&charts=".length;

  assert.ok(fittingLength > 0);

  const harness = createHarness();
  const replaced: { state: unknown; url: string }[] = [];
  let historyState: { panel?: string } | null = null;
  Object.assign(globalThis, {
    history: {
      get state() {
        return historyState;
      },
      pushState() {},
      replaceState(next: unknown, _title: string, url: string) {
        historyState = next as { panel?: string } | null;
        replaced.push({ state: next, url });
      },
      back() {},
    },
  });

  harness.enter("2020-02");

  assert.deepEqual(harness.restoredTimes, ["2020-02-01"]);

  harness.onDisplay!(display);
  harness.onTime!("2020-02-01", "2020-02");
  historyState = { panel: "charts" };
  replaced.length = 0;

  const fitting = "c".repeat(fittingLength);
  harness.onCharts!(fitting);

  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].url.length, 8192);
  assert.equal(isCompleteUrlOversized(replaced[0].url), false);
  assert.ok(replaced[0].url.includes("/a-long-application-path/"));
  assert.ok(replaced[0].url.includes("%C2%B0"));
  assert.ok(replaced[0].url.includes("t=2020-02"));
  assert.deepEqual(replaced[0].state, { panel: "charts" });

  harness.onCharts!(`${fitting}d`);

  assert.equal(replaced.length, 2);
  assert.equal(replaced[1].url, replaced[0].url);
  assert.ok(replaced[1].url.length <= 8192);
  assert.match(replaced[1].url, /charts=c+/);
  assert.deepEqual(replaced[1].state, { panel: "charts" });
  assert.equal(harness.syncNotices.at(-1), "The share link is too long to include these charts.");

  harness.onDisplay!("");

  assert.equal(replaced.length, 3);
  assert.ok(replaced[2].url.length <= 8192);
  assert.equal(isCompleteUrlOversized(replaced[2].url), false);
  assert.match(replaced[2].url, /charts=c+d/);
  assert.ok(replaced[2].url.includes("t=2020-02"));
  assert.equal(replaced[2].url.includes("%C2%B0"), false);
  assert.deepEqual(replaced[2].state, { panel: "charts" });
  assert.equal(harness.syncNotices.at(-1), null);

  harness.onDisplay!(display);

  assert.equal(replaced.length, 4);
  assert.equal(replaced[3].url, replaced[2].url);
  assert.ok(replaced[3].url.length <= 8192);
  assert.deepEqual(replaced[3].state, { panel: "charts" });
  assert.equal(harness.syncNotices.at(-1), "The share link is too long to include these charts.");

  harness.onTime!(null as unknown as string, null as unknown as string);

  assert.equal(replaced.length, 5);
  assert.ok(replaced[4].url.length <= 8192);
  assert.equal(isCompleteUrlOversized(replaced[4].url), false);
  assert.match(replaced[4].url, /charts=c+d/);
  assert.ok(replaced[4].url.includes("%C2%B0"));
  assert.equal(replaced[4].url.includes("t=2020-02"), false);
  assert.deepEqual(replaced[4].state, { panel: "charts" });
  assert.equal(harness.syncNotices.at(-1), null);

  harness.onCharts!(fitting);

  assert.equal(replaced.length, 6);
  assert.ok(replaced[5].url.length <= 8192);
  assert.match(replaced[5].url, /charts=c+/);
  assert.equal(harness.syncNotices.at(-1), null);

  for (const entry of replaced) assert.ok(entry.url.length <= 8192);
});

test("a throwing renderer keeps charts while the working layer keeps colour", async (context) => {
  const window = new Window({ url: "https://example.test/?scene=test" });
  context.after(async () => {
    const { act } = await import("react");
    await act(async () => {});
    void window.happyDOM.abort();
  });

  installBrowser(context, window);

  const mountScene = await importViewWithStubs(THROWING_REGISTRY_STUB);
  const { defaultSlice, encodeSlice } = await import("./charts/state.ts");
  const { NO_TOKENS } = await import("./display-state.ts");

  const rain = {
    id: "rain",
    title: "Rainfall",
    units: "mm/month",
    style: { kind: "field", encodings: ["ramp"], palette: "batlow" },
    time: { step: "P1M", values: ["2020-01-01", "2020-02-01"], end: "2020-03-01", method: "sum" },
    area_series: {
      statistic: "mean",
      weights: "cell_area_inside_outline",
      values: [1, 2],
      valid_fraction: [1, 1],
    },
    arrays: {},
  } as unknown as Scene;
  const temp = {
    ...(rain as unknown as Record<string, unknown>),
    id: "temp",
    title: "Temperature",
    units: "°C",
    style: { kind: "field", encodings: ["ramp", "isolines"] },
    time: { step: "P1M", values: ["2020-01-01", "2020-02-01"], end: "2020-03-01", method: "mean" },
  } as unknown as Scene;
  const scene = {
    id: "test",
    layers: [rain, temp],
    area: { bbox: [0, -1, 1, 1], geometry_href: "area.geojson" },
    data: { format: "zarr" },
    period: { start: "2020-01-01", end: "2020-03-01", step: "P1M" },
  } as unknown as Scene;

  const slice = defaultSlice((scene as unknown as { layers: never[] }).layers);
  (slice.definitions[0] as { title: string }).title = "Custom retained source";

  const map = {
    addSource() {},
    addLayer() {},
    setLayoutProperty() {},
    setPaintProperty() {},
    addControl() {},
    removeControl() {},
    getSource() {},
    getLayer() {},
    removeLayer() {},
    removeSource() {},
  };

  const cards = document.createElement("div");
  const timeBar = document.createElement("div");
  const mounted = mountScene(map as never, scene, {
    cards,
    timeBar,
    display: { ...NO_TOKENS, charts: encodeSlice(slice) },
    onDisplay() {},
    onCharts() {},
    onTime() {},
  });

  assert.ok(
    mounted.store
      .getSnapshot()
      .charts.definitions.some((entry) => entry.title === "Custom retained source"),
  );
  assert.equal(mounted.store.getSnapshot().charts.definitions.length, slice.definitions.length);
  assert.equal(mounted.store.getSnapshot().allocation.owner, "rain");
  assert.equal(mounted.store.getSnapshot().allocation.draws.get("rain"), "colour");

  mounted.unmount();
});

test("a throwing geology mount keeps others mounted while the view adds no water copy", async (context) => {
  const window = new Window({ url: "https://example.test/?scene=test" });
  context.after(async () => {
    const { act } = await import("react");
    await act(async () => {});
    void window.happyDOM.abort();
  });

  installBrowser(context, window);

  const mountScene = await importViewWithStubs(THROWING_REGISTRY_STUB);
  const { NO_TOKENS } = await import("./display-state.ts");

  const rain = {
    id: "rain",
    title: "Rainfall",
    units: "mm/month",
    style: { kind: "field", encodings: ["ramp"], palette: "batlow" },
    time: { step: "P1M", values: ["2020-01-01", "2020-02-01"], end: "2020-03-01", method: "sum" },
    area_series: {
      statistic: "mean",
      weights: "cell_area_inside_outline",
      values: [1, 2],
      valid_fraction: [1, 1],
    },
    arrays: {},
  } as unknown as Scene;
  const geology = {
    ...(rain as unknown as Record<string, unknown>),
    id: "geology",
    title: "Geology",
    units: "",
    style: { kind: "categorical", encodings: ["fill"] },
  } as unknown as Scene;
  const scene = {
    id: "test",
    layers: [rain, geology],
    area: { bbox: [0, -1, 1, 1], geometry_href: "area.geojson" },
    data: { format: "zarr" },
    period: { start: "2020-01-01", end: "2020-03-01", step: "P1M" },
  } as unknown as Scene;

  const cards = document.createElement("div");
  const timeBar = document.createElement("div");
  const failedMap = makeWaterMap();
  const failed = mountScene(failedMap as never, scene, {
    cards,
    timeBar,
    display: NO_TOKENS,
    onDisplay() {},
    onCharts() {},
    onTime() {},
  });

  assert.equal(failed.layerIds.includes("rain"), true);
  assert.equal(failed.layerIds.includes("geology"), false);
  assert.equal(failedMap.getLayer(INLAND_WATER_ID), undefined);
  assert.match(cards.textContent ?? "", /renderer failed/);

  failed.unmount();

  const age = { ...(geology as unknown as Record<string, unknown>), id: "geology_age" };
  const wateredMap = makeWaterMap();
  const watering = mountScene(
    wateredMap as never,
    { ...(scene as unknown as Record<string, unknown>), layers: [rain, age] } as unknown as Scene,
    {
      cards: document.createElement("div"),
      timeBar: document.createElement("div"),
      display: NO_TOKENS,
      onDisplay() {},
      onCharts() {},
      onTime() {},
    },
  );

  assert.equal(watering.layerIds.includes("geology_age"), true);
  assert.equal(wateredMap.getLayer(INLAND_WATER_ID), undefined);

  watering.unmount();
});

test("a denied storage write stays visible until the retry succeeds", async (context) => {
  const window = new Window({ url: "https://example.test/a/?scene=test" });
  installBrowser(context, window);

  const mountScene = await importViewWithStubs(FIELD_REGISTRY_STUB);
  const { NO_TOKENS } = await import("./display-state.ts");
  const { STORAGE_DENIED_NOTICE, encodeSlice } = await import("./charts/state.ts");
  const { formatDisplayParams } = await import("./display-state.ts");
  const { act } = await import("react");
  const { createScenePanel } = await import("./ui/scene-panel.tsx");

  const scene = makeChartableIntegrationScene();
  scene.id = "test-storage";

  const previousStorage = (globalThis as Record<string, unknown>).localStorage;

  const deniedStorage = {
    getItem: (() => null) as () => null,
    setItem: (() => {
      throw new Error("storage unavailable");
    }) as () => void,
    removeItem: (() => {}) as () => void,
    clear: (() => {}) as () => void,
    key: (() => null) as () => null,
    get length() {
      return 0;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: deniedStorage,
    configurable: true,
    writable: true,
  });

  const notices: (string | null)[] = [];
  let panel: ReturnType<typeof createScenePanel> | null = null;
  let mounted: ReturnType<typeof mountScene> | null = null;
  context.after(async () => {
    const { act } = await import("react");
    await act(async () => {
      panel?.destroy();
    });
    panel = null;

    await act(async () => {
      mounted?.unmount();
    });
    mounted = null;

    await act(async () => {});
    void window.happyDOM.abort();
  });

  const map = {
    addSource() {},
    addLayer() {},
    setLayoutProperty() {},
    setPaintProperty() {},
    addControl() {},
    removeControl() {},
    getSource() {},
    getLayer() {},
    removeLayer() {},
    removeSource() {},
  };

  const cards = document.createElement("div");
  const timeBar = document.createElement("div");
  let lastCharts: string | null = null;
  let lastDisplay = "";
  mounted = mountScene(map as never, scene, {
    cards,
    timeBar,
    display: NO_TOKENS,
    onDisplay: (params) => {
      lastDisplay = params;
    },
    onCharts: (token) => {
      lastCharts = token;
    },
    onTime() {},
    onChartSync: (notice) => {
      notices.push(notice);
      panel?.setSyncNotice(notice);
    },
  });

  assert.equal(lastCharts, encodeSlice(mounted.store.getSnapshot().charts));
  assert.equal(lastDisplay, formatDisplayParams(mounted.store.getSnapshot().display, scene.layers));

  const dialog = makeIntegrationDialog();
  document.body.append(dialog);
  await act(async () => {
    panel = createScenePanel(scene, dialog, mounted.store, {
      requestOpen: () => {},
      requestClose: () => {},
      stepTime: () => {},
    });
    document.body.append(panel.element);
    panel.openFull("charts");
  });

  const definition = {
    id: "denied-chart",
    title: "Denied chart",
    source: { layerId: "rain", shape: "time_series" },
    chartType: "line",
    options: {},
  } as never;
  await act(async () => {
    mounted!.store.dispatch({ kind: "saveChart", definition });
  });

  assert.ok(notices.length >= 1);
  assert.equal(notices.at(-1), STORAGE_DENIED_NOTICE);
  assert.equal(lastCharts, encodeSlice(mounted.store.getSnapshot().charts));
  assert.match(dialog.textContent ?? "", /kept for this visit/);

  const edit = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent === "Edit",
  )!;
  await act(async () => {
    edit.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  assert.ok(dialog.querySelector(".chart-editor"));
  assert.match(dialog.textContent ?? "", /kept for this visit/);
  assert.equal([...dialog.textContent.matchAll(/kept for this visit/g)].length, 1);

  await act(async () => {
    mounted!.store.dispatch({
      kind: "display",
      update: (next) => {
        next.layers.rain = { palette: "cividis" };
      },
    });
  });

  assert.equal(notices.at(-1), STORAGE_DENIED_NOTICE);
  assert.equal(lastDisplay, formatDisplayParams(mounted.store.getSnapshot().display, scene.layers));
  assert.ok(lastDisplay.includes("cividis"));
  assert.match(dialog.textContent ?? "", /kept for this visit/);

  Object.defineProperty(globalThis, "localStorage", {
    value: previousStorage,
    configurable: true,
    writable: true,
  });

  const recovery = {
    ...(definition as unknown as Record<string, unknown>),
    title: "Recovered chart",
  } as never;
  await act(async () => {
    mounted!.store.dispatch({ kind: "saveChart", definition: recovery });
  });

  assert.equal(notices.at(-1), null);
  assert.equal(lastCharts, encodeSlice(mounted.store.getSnapshot().charts));
  assert.equal((dialog.textContent ?? "").includes("kept for this visit"), false);

  await act(async () => {
    panel!.destroy();
  });

  mounted.unmount();
  panel = null;
  mounted = null;
});

test("oversized charts keep the dirty Back entry through Keep editing", async (context) => {
  const pending = await openOversizedPendingClose(context, "Oversized draft");
  const { window, dialog, act, urls, input, store } = pending;
  const keep = [...dialog.querySelectorAll(".chart-confirm button")].find(
    (button) => button.textContent === "Keep editing",
  )!;
  await act(async () => {
    keep.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  assert.ok(dialog.querySelector(".chart-editor"));
  assert.equal(input.value, "Oversized draft");
  assert.ok(document.activeElement === input, "Keep editing restores focus to the invoker");
  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.equal(window.history.length, 2);
  assert.match(dialog.textContent ?? "", /too long to include these charts/);

  for (const url of urls) assert.ok(url.length <= 8192);

  const retainedUrl = window.location.href;

  const secondPopped = waitForPopstate(window, "second Back did not navigate");
  await act(async () => {
    window.history.back();
  });

  await secondPopped;
  await act(async () => {});

  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.equal(window.history.length, 2);
  assert.ok(dialog.querySelector(".chart-confirm"));
  assert.equal(window.location.href, retainedUrl);

  for (const url of urls) assert.ok(url.length <= 8192);

  const secondSave = [...dialog.querySelectorAll(".chart-confirm button")].find(
    (button) => button.textContent === "Save",
  ) as HTMLButtonElement;
  const secondClosed = waitForPopstate(window, "second Save did not navigate back");
  await act(async () => {
    secondSave.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  await secondClosed;
  await act(async () => {});

  assert.equal(dialog.open, false);
  assert.equal(window.history.state, null);
  assert.equal(pending.pushedUrls.length, 3);
  assert.equal(window.location.href, pending.retainedUrl);

  const savedTitles = store.getSnapshot().charts.definitions.map((entry) => entry.title);

  assert.ok(savedTitles.includes("Oversized draft"));
  assert.ok(window.location.href.length <= 8192);

  for (const url of urls) assert.ok(url.length <= 8192);
});

test("oversized pending close completes through Discard", async (context) => {
  const pending = await openOversizedPendingClose(context, "Discarded draft");
  const { window, dialog, column, act, urls, store, before } = pending;

  assert.equal(window.history.length, 2);
  assert.deepEqual(window.history.state, { panel: "charts" });

  const discard = [...dialog.querySelectorAll(".chart-confirm button")].find(
    (button) => button.textContent === "Discard",
  )!;
  const closed = waitForPopstate(window, "discard did not navigate back");
  await act(async () => {
    discard.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  await closed;
  await act(async () => {});

  assert.equal(dialog.open, false);
  assert.ok(dialog.querySelector(".chart-gallery"));
  assert.equal(JSON.stringify(store.getSnapshot().charts), before);
  assert.equal(window.history.state, null);
  assert.equal(pending.pushedUrls.length, 2);
  assert.equal(window.location.href, pending.retainedUrl);
  assert.ok(window.location.href.length <= 8192);
  assert.equal(window.location.href.includes("charts="), false);

  const expand = column.querySelector(".expand") as HTMLButtonElement;

  assert.ok(document.activeElement === expand, "closing returns focus to Expand");

  for (const url of urls) assert.ok(url.length <= 8192);
});

test("oversized pending close completes through Save", async (context) => {
  const pending = await openOversizedPendingClose(context, "Pending save draft");
  const { window, dialog, column, act, urls, store } = pending;
  const save = pending.save;

  assert.equal(window.history.length, 2);
  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.match(dialog.textContent ?? "", /too long to include these charts/);

  const closed = waitForPopstate(window, "save did not navigate back");
  await act(async () => {
    save.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  await closed;
  await act(async () => {});

  assert.equal(dialog.open, false);

  const savedTitles = store.getSnapshot().charts.definitions.map((entry) => entry.title);

  assert.ok(savedTitles.includes("Pending save draft"));
  assert.equal(store.getSnapshot().charts.definitions.length, 32);
  assert.equal(window.history.state, null);
  assert.equal(pending.pushedUrls.length, 2);
  assert.equal(window.location.href, pending.retainedUrl);
  assert.ok(window.location.href.length <= 8192);
  assert.equal(window.location.href.includes("charts="), false);

  const expand = column.querySelector(".expand") as HTMLButtonElement;

  assert.ok(document.activeElement === expand, "closing returns focus to Expand");

  for (const url of urls) assert.ok(url.length <= 8192);
});

test("initial oversized entry clears its warning on a fitting edit", async (context) => {
  const scene = makeChartableIntegrationScene();
  const oversized = await oversizedSlice(scene.layers);
  const { createSceneStore } = await import("./scene-store.ts");
  const { encodeSlice, STORAGE_DENIED_NOTICE } = await import("./charts/state.ts");

  const store = createSceneStore(
    scene.layers,
    { layers: {}, off: new Set(), showAs: {}, outline: { ...DEFAULT_OUTLINE } },
    oversized,
  );

  const huge = encodeSlice(oversized);
  const setup = await enterOwnerPanel(context, { chartsToken: huge, mountStore: store, scene });
  const { window, harness, dialog, column, act, urls } = setup;

  assert.equal(window.location.href.includes("charts="), false);
  assert.equal(window.history.length, 1);
  assert.equal(window.history.state, null);

  const chartsTab = [...column.querySelectorAll("button")].find(
    (button) => button.textContent === "Charts",
  )!;
  await act(async () => {
    chartsTab.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  const expand = column.querySelector(".expand") as HTMLButtonElement;
  await act(async () => {
    expand.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.equal(window.history.length, 2);
  assert.match(dialog.textContent ?? "", /too long to include these charts/);

  const entryUrl = window.location.href;

  assert.ok(entryUrl.length <= 8192);
  assert.equal(entryUrl.includes("charts="), false);

  await act(async () => {
    harness.onChartSync!(STORAGE_DENIED_NOTICE);
  });

  assert.match(dialog.textContent ?? "", /kept for this visit/);

  await act(async () => {
    harness.onChartSync!(null);
  });

  assert.match(dialog.textContent ?? "", /too long to include these charts/);
  assert.equal((dialog.textContent ?? "").includes("kept for this visit"), false);

  await act(async () => {
    store.dispatch({
      kind: "display",
      update: (next) => {
        next.layers.rain = { palette: "cividis" };
      },
    });
  });

  assert.equal(window.location.href, entryUrl);
  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.equal(window.history.length, 2);
  assert.match(dialog.textContent ?? "", /too long to include these charts/);

  await act(async () => {
    (harness.onTime as (time: string | null, label: string | null) => void)(
      "2020-02-01",
      "2020-02",
    );
  });

  assert.equal(window.location.href, entryUrl);
  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.equal(window.history.length, 2);

  await act(async () => {
    store.dispatch({ kind: "resetCharts" });
  });

  assert.match(window.location.href, /charts=/);
  assert.ok(window.location.href.includes("cividis"));
  assert.ok(window.location.href.includes("t=2020-02"));
  assert.ok(window.location.href.length <= 8192);
  assert.equal((dialog.textContent ?? "").includes("too long to include these charts"), false);
  assert.ok(dialog.querySelector(".chart-gallery"));
  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.equal(window.history.length, 2);

  for (const url of urls) assert.ok(url.length <= 8192);
});

test("the flight waits for preparation but never for the warmer", async () => {
  const harness = phasedHarness();
  harness.enter();

  let release!: (blob: Blob | undefined) => void;
  const gate = new Promise<Blob | undefined>((resolve) => {
    release = resolve;
  });
  currentScenePreload()!.add({
    id: "delayed",
    layer: "terrain",
    lanes: 1,
    tasks: () => [{ key: "delayed-tile", run: () => gate }],
  });
  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);
  assert.deepEqual(harness.statuses, [PREPARING, ""]);
  assert.ok(harness.bodyClasses.has("scene-flying"));
  assert.equal(harness.legendsReady, true);

  release(new Blob(["x"]));
  await settle();

  assert.deepEqual(harness.events, ["fly"]);
  assert.ok(harness.bodyClasses.has("scene-flying"));
});

test("deeper preload levels do not hold the flight or the spinner", async () => {
  const harness = phasedHarness();
  harness.enter();
  currentScenePreload()!.add({
    id: "deep",
    layer: "terrain",
    lanes: 1,
    tasks: () => [
      { key: "deep-tile", zoom: 9, run: () => new Promise<Blob | undefined>(() => {}) },
    ],
  });

  assert.equal(harness.busyPanel, true);

  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);
  assert.equal(harness.busyPanel, false);
});

test("closing while preparing clears the spinner with the status", async () => {
  const harness = phasedHarness();
  harness.enter();

  assert.equal(harness.busyPanel, true);

  await exitActiveHarness();

  assert.equal(harness.busyPanel, false);
  assert.deepEqual(harness.statuses, [PREPARING, ""]);
});

test("the basemap preload registers after the layer sources", async () => {
  const harness = createHarness();
  harness.map.sources.set("openmaptiles", { tiles: [BASEMAP_TEMPLATE], maxzoom: 14 });

  const registered: string[] = [];
  (harness as unknown as Record<string, unknown>).onMount = () => {
    currentScenePreload()!.add({ id: "dem", layer: "terrain", lanes: 1, tasks: () => [] });
  };

  harness.enter();

  const sources = (currentScenePreload() as unknown as { sources: Map<string, unknown> }).sources;
  registered.push(...sources.keys());

  assert.equal(registered[0], "dem");
  assert.equal(registered.length, 2);
});

test("entry waits, flies with the panel, then stages and reveals the UI together", async () => {
  const harness = phasedHarness();
  harness.enter();

  assert.ok(harness.bodyClasses.has("scene-mode"));
  assert.ok(harness.bodyClasses.has("scene-entering"));
  assert.ok(!harness.bodyClasses.has("scene-flying"));
  assertInputLocked(harness, true);
  assert.deepEqual(harness.statuses, [PREPARING]);
  assert.deepEqual(harness.events, []);
  assertDataHidden(harness.map);

  await settle();

  assert.deepEqual(harness.events, []);
  assert.ok(!harness.bodyClasses.has("scene-flying"));
  assert.deepEqual(harness.statuses, [PREPARING]);
  assert.deepEqual(harness.styleWrites, []);

  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);
  assert.equal(harness.flight.holds, 0);
  // Only the build panel leaves with the flight; the scene UI stays hidden and inert.
  assert.ok(harness.bodyClasses.has("scene-entering"));
  assert.ok(harness.bodyClasses.has("scene-flying"));
  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
  assertInputLocked(harness, true);
  assert.deepEqual(harness.statuses, [PREPARING, ""]);
  assert.deepEqual(harness.styleWrites, [["--entry-flight-ms", "1200ms"]]);
  assert.notEqual(entryStats.waitMs, null);
  assertDataHidden(harness.map);

  harness.land();
  await settle();

  assert.deepEqual(harness.events, ["fly", "land", "curtain"]);
  assertDataHidden(harness.map);
  assert.equal(maskFillOpacity(harness.map), 0);
  assert.equal(fadeFillOpacity(harness.map), 0);
  assert.equal(harness.flight.holds, 0);
  assertInputLocked(harness, true);

  harness.curtain!.cover();

  assert.deepEqual(harness.events, ["fly", "land", "curtain", "cover", "hold"]);
  assertRanges(harness.map, [
    [0, 24],
    [6, 12],
    [0, 24],
    [1, 4],
  ]);
  assert.equal(maskFillOpacity(harness.map), 1);
  assert.equal(fadeFillOpacity(harness.map), FADE_OPACITY);
  assert.ok(harness.bodyClasses.has("scene-entering"));
  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
  assertInputLocked(harness, true);

  harness.curtain!.fade();

  assert.ok(!harness.bodyClasses.has("scene-entering"));
  assert.ok(harness.bodyClasses.has("scene-flying"));
  assert.ok(harness.bodyClasses.has("scene-ui-sliding"));
  assert.deepEqual(harness.styleWrites.at(-1), ["--entry-reveal-ms", `${REVEAL_MS}ms`]);
  assert.notEqual(entryStats.gapMs, null);
  assertInputLocked(harness, true);
  assert.deepEqual(harness.statuses, [PREPARING, ""]);

  harness.curtain!.finish();

  assert.ok(harness.bodyClasses.has("scene-flying"));
  assertInputLocked(harness, false);
  assert.deepEqual(harness.statuses, [PREPARING, ""]);
});

test("the scene UI starts with the fade, on the shared duration, with legends filled", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);
  harness.land();
  await settle();
  harness.curtain!.cover();

  assert.equal(harness.atFade, null);
  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));

  harness.curtain!.fade();

  assert.ok(harness.atFade);
  assert.equal(harness.atFade.legendsReady, true);
  assert.ok(harness.atFade.classes.includes("scene-ui-sliding"));
  assert.ok(!harness.atFade.classes.includes("scene-entering"));
  assert.deepEqual(harness.atFade.styleWrites.at(-1), ["--entry-reveal-ms", `${REVEAL_MS}ms`]);
  assert.ok(harness.events.indexOf("cover") < harness.events.indexOf("fade"));
});

test("the panel phase scales to the flight duration but unlocks only at the reveal", async () => {
  const harness = phasedHarness();
  harness.flight.durationMs = 1500;
  harness.enter();
  await finishPreparation(harness);

  assert.ok(harness.bodyClasses.has("scene-entering"));
  assert.ok(harness.bodyClasses.has("scene-flying"));
  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
  assertInputLocked(harness, true);
  assert.deepEqual(harness.styleWrites, [["--entry-flight-ms", "1500ms"]]);

  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assertInputLocked(harness, true);

  harness.curtain!.cover();

  assertInputLocked(harness, true);

  harness.curtain!.fade();

  assertInputLocked(harness, true);

  harness.curtain!.finish();

  assertInputLocked(harness, false);

  await exitActiveHarness();
});

test("the flight duration reaches the slides instead of the fixed default", () => {
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const rootBlocks = cssBlocks(sheet, ":root");
  const bodyBlocks = cssBlocks(sheet, "body");

  // The defaults live on :root, the element carrying the runtime overrides.
  assert.ok(rootBlocks.some((block) => block.includes("--entry-flight-ms: 850ms")));
  assert.ok(rootBlocks.some((block) => block.includes(`--entry-reveal-ms: ${REVEAL_MS}ms`)));
  // Body must not declare its own values, or the overrides could never reach the slides below.
  assert.ok(bodyBlocks.every((block) => !block.includes("--entry-flight-ms:")));
  assert.ok(bodyBlocks.every((block) => !block.includes("--entry-reveal-ms:")));

  // The panel scales with the flight while every scene slide scales with the shared reveal.
  const [panelTimes, panelOver] = timingFactors(bodyBlocks, "--entry-panel-out", "flight");

  assert.ok((1700 * panelTimes) / panelOver > (850 * panelTimes) / panelOver);

  for (const name of SCENE_TIMINGS) {
    const [times, over] = timingFactors(bodyBlocks, name, "reveal");
    assert.equal(over, REVEAL_MS);
    assert.ok(times >= 0);
  }

  // The reveal window holds the whole stagger, from the first slide to the last.
  assert.ok(
    cssBlocks(sheet, "body.scene-ui-sliding").some((block) => {
      return block.includes("animation: entry-slides-end var(--entry-reveal-ms) linear;");
    }),
  );

  const factor = (name: string) => timingFactors(bodyBlocks, name, "reveal")[0];

  assert.equal(factor("--entry-cards-start"), 0);
  assert.equal(factor("--entry-top-bar-start") + factor("--entry-top-bar-duration"), REVEAL_MS);
});

test("the sliding styles end with the slide animation and a later close clears them", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);

  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));

  harness.land();
  await settle();
  harness.curtain!.cover();
  harness.curtain!.fade();

  assert.ok(harness.bodyClasses.has("scene-ui-sliding"));

  harness.curtain!.finish();

  assertInputLocked(harness, false);

  const end = (animationName: string, target: object = document.body) => {
    for (const listener of [...(harness.bodyListeners.get("animationend") ?? [])]) {
      listener({ target, animationName });
    }
  };
  end("another-animation");
  end("entry-slides-end", {});

  assert.ok(harness.bodyClasses.has("scene-ui-sliding"));

  end("entry-slides-end");

  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
  assert.ok(harness.bodyClasses.has("scene-flying"));
  assert.equal(harness.bodyListeners.get("animationend")?.size, 0);

  await exitActiveHarness();

  assert.ok(!harness.bodyClasses.has("scene-flying"));
  assert.deepEqual(harness.styleWrites.at(-1), ["--entry-reveal-ms", ""]);
});

test("the flight waits for preparation and the curtain waits for the landing", async () => {
  const early = phasedHarness();
  early.landImmediately = true;
  early.enter();
  await settle();

  assert.deepEqual(early.events, []);
  assertDataHidden(early.map);

  await finishPreparation(early);

  assert.deepEqual(early.events, ["fly", "land", "curtain"]);

  await exitActiveHarness();

  const late = phasedHarness();
  late.enter();
  await settle();
  await finishPreparation(late);
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.deepEqual(late.events, ["fly"]);
});

test("slow data and slow geometry each hold the curtain back", async () => {
  const first = phasedHarness();
  first.landImmediately = true;
  first.enter();
  first.geometry.resolve(FEATURE);
  await settle();

  assert.ok(!first.events.includes("curtain"));

  first.data.resolve();
  await settle();

  assert.ok(first.events.includes("curtain"));

  await exitActiveHarness();

  const second = phasedHarness();
  second.landImmediately = true;
  second.enter();
  second.data.resolve();
  await settle();

  assert.ok(!second.events.includes("curtain"));

  second.geometry.resolve(FEATURE);
  await settle();

  assert.ok(second.events.includes("curtain"));
});

test("the outline read starts before layer sources exist", () => {
  const harness = createHarness();
  const order: string[] = [];
  const deferred = harness.geometry;
  Object.defineProperty(harness, "geometry", {
    get() {
      order.push("geometry");

      return deferred;
    },
    configurable: true,
  });
  (harness as unknown as Record<string, unknown>).onMount = () => {
    order.push("mount");
  };

  harness.enter();

  assert.deepEqual(order, ["geometry", "mount"]);
});

test("scene entry shares one outline read between the layer and the masks", async () => {
  const harness = createHarness();
  let geometryCalls = 0;
  const deferred = harness.geometry;
  let mountedOutline: unknown;
  Object.assign(harness, {
    onMount(slots: { outlineFeature?: unknown }) {
      mountedOutline = slots.outlineFeature;
    },
  });

  Object.defineProperty(harness, "geometry", {
    get() {
      geometryCalls += 1;

      return deferred;
    },
    configurable: true,
  });

  harness.enter();

  assert.equal(geometryCalls, 1);
  assert.equal(mountedOutline, deferred.promise);

  harness.data.resolve();
  deferred.resolve(FEATURE);
  await settle();

  assert.equal(geometryCalls, 1);
  assert.ok(harness.map.getLayer(MASK_ID));
});

test("delayed geometry holds the curtain through resize", async () => {
  const harness = phasedHarness();
  harness.enter();

  const baseline = captureListeners(harness.map);
  await settle();
  harness.data.resolve();
  harness.resize();

  assertDataHidden(harness.map);
  assert.equal(harness.map.getLayer(MASK_ID), undefined);

  harness.geometry.resolve(FEATURE);
  await settle();

  assert.ok(harness.map.getLayer(MASK_ID));
  assert.ok(harness.map.getLayer(FADE_ID));
  assert.equal(harness.flight.refits, 1);

  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assertListenersRemoved(harness.map, baseline);
});

test("a scrub while preparing is caught before the curtain and prepared again", async () => {
  const harness = phasedHarness();
  harness.enter("2020-01-01");
  await settle();
  harness.geometry.resolve(FEATURE);
  await settle();
  harness.onTime!("2020-02-01", "2020-02");
  harness.data.resolve();
  await settle();

  assert.deepEqual(harness.preparationTimes, ["2020-01-01", "2020-02-01"]);
  assert.deepEqual(harness.events, ["fly"]);

  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assert.deepEqual(harness.restoredTimes, ["2020-01-01"]);
});

test("a failure before the flight shows in the build panel and no scene UI", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  harness.data.reject(new Error("data unavailable"));
  await settle();
  await settle();

  assert.deepEqual(harness.statuses, [PREPARING, "data unavailable"]);
  assertEntryClosed(harness);
  assertSceneUiNeverShown(harness);
  assert.ok(!harness.events.includes("fly"));

  harness.geometry.resolve(FEATURE);
  harness.land();
  await settle();

  assert.ok(!harness.events.includes("curtain"));
  assert.deepEqual(harness.statuses, [PREPARING, "data unavailable"]);
});

test("a failure during the flight brings the build panel back with the error", async () => {
  const harness = phasedHarness();
  let backed = false;
  Object.assign(globalThis, {
    history: {
      get state() {
        return null;
      },
      pushState() {},
      replaceState() {},
      back() {
        backed = true;
      },
    },
  });

  harness.mode.enter(SCENE, { time: null, entry: "push", buildPanel: harness.buildPanel });
  await finishPreparation(harness);

  assert.ok(harness.bodyClasses.has("scene-flying"));
  assert.deepEqual(harness.statuses, [PREPARING, ""]);

  harness.map.loseContext();
  await settle();

  assert.equal(backed, true);
  assert.ok(!harness.bodyClasses.has("scene-flying"));
  assert.ok(harness.bodyClasses.has("scene-entering"));
  assert.equal(harness.statuses.at(-1), "WebGL context was lost during entry");
  assertSceneUiNeverShown(harness);
  assertInputLocked(harness, true);

  harness.land();
  await settle();

  assert.ok(!harness.events.includes("curtain"));
});

test("a pushed-entry failure keeps the error for Back and shows no scene UI", async () => {
  const harness = phasedHarness();
  let backed = false;
  Object.assign(globalThis, {
    history: {
      get state() {
        return null;
      },
      pushState() {},
      replaceState() {},
      back() {
        backed = true;
      },
    },
  });

  harness.mode.enter(SCENE, { time: null, entry: "push", buildPanel: harness.buildPanel });
  await settle();

  harness.data.reject(new Error("data unavailable"));
  await settle();
  await settle();

  assert.equal(backed, true);
  assert.ok(harness.bodyClasses.has("scene-entering"));
  assert.ok(!harness.bodyClasses.has("scene-flying"));
  assert.equal(harness.statuses.at(-1), "data unavailable");
  assertSceneUiNeverShown(harness);
  assertInputLocked(harness, true);

  harness.mode.exit();
  await settle();

  assertEntryClosed(harness);
  assert.equal(harness.statuses.at(-1), "data unavailable");
});

test("an abort the entry did not cause still fails it with a message", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();

  const error = new Error("Entry preparation was cancelled");
  error.name = "AbortError";
  harness.data.reject(error);
  await settle();
  await settle();

  assert.deepEqual(harness.statuses, [PREPARING, "Entry preparation was cancelled"]);
  assertEntryClosed(harness);
});

test("rejected geometry closes the scene with its message and removes listeners", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  harness.data.resolve();
  harness.geometry.reject(new Error("geometry unavailable"));
  await settle();
  harness.land();
  harness.resize();

  assert.equal(harness.statuses.at(-1), "Area outline: geometry unavailable");
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assertEntryClosed(harness);
  assertListenersRemoved(harness.map);
});

test("a mask GPU failure closes the scene even after the flight lands", async () => {
  const harness = phasedHarness();
  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();
  harness.maskFail!(new Error("compile failed"));
  await settle();
  harness.land();
  await settle();

  assert.equal(harness.statuses.at(-1), "Area mask: compile failed");
  assert.ok(!harness.events.includes("curtain"));
  assertEntryClosed(harness);
  assertListenersRemoved(harness.map);
});

test("a mask GPU failure after the reveal closes the scene and keeps no layers", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);
  harness.land();
  await settle();
  harness.curtain!.cover();
  harness.curtain!.fade();
  harness.curtain!.finish();

  harness.maskFail!(new Error("target lost"));
  await settle();

  assert.equal(harness.statuses.at(-1), "Area mask: target lost");
  assert.deepEqual([...harness.keptLayers], []);
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assertEntryClosed(harness);
  assertListenersRemoved(harness.map);
});

test("a synchronous mask setup failure closes the scene and removes listeners", async () => {
  const harness = phasedHarness();
  harness.map.failMaskLayer = true;
  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  assert.equal(harness.statuses.at(-1), "mask setup failed");
  assertEntryClosed(harness);
  assertListenersRemoved(harness.map);
});

test("a required failure shows at once while optional work is stalled", async () => {
  const harness = phasedHarness();
  harness.enter();

  const preload = currentScenePreload()!;
  preload.add({
    id: "stalled",
    layer: "terrain",
    lanes: 1,
    tasks: () => [{ key: "stalled-tile", run: () => new Promise<Blob | undefined>(() => {}) }],
  });

  harness.data.resolve();
  await settle();
  harness.geometry.reject(new Error("mask unavailable"));
  await settle();
  await settle();

  assert.equal(harness.statuses.at(-1), "Area outline: mask unavailable");
  assertEntryClosed(harness);
});

test("leaving during preparation clears the status and restores input", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();

  assert.ok(!harness.bodyClasses.has("scene-flying"));

  harness.mode.exit();

  assert.deepEqual(harness.statuses, [PREPARING, ""]);
  assertEntryClosed(harness);
  assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
});

test("leaving during the flight restores the page and starts nothing", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);

  assert.ok(harness.bodyClasses.has("scene-flying"));

  harness.mode.exit();

  assert.deepEqual(harness.statuses, [PREPARING, ""]);
  assertEntryClosed(harness);
  assert.ok(!harness.bodyClasses.has("scene-flying"));

  harness.land();
  await settle();

  assert.ok(!harness.events.includes("curtain"));
});

test("the picked outline stays during Preparing and hides at flight start", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();

  assert.deepEqual(harness.statuses, [PREPARING]);
  assert.equal(harness.outlineHides, 0);

  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);
  assert.deepEqual(harness.statuses, [PREPARING, ""]);
  assert.equal(harness.outlineHides, 1);
  assert.equal(harness.outlineShows, 0);
});

test("the picked outline hides at flight start with reduced motion", async () => {
  const previous = (globalThis as Record<string, unknown>).matchMedia;
  (globalThis as Record<string, unknown>).matchMedia = (query: string) => ({
    matches: query.includes("reduce"),
  });

  try {
    const harness = phasedHarness();
    harness.enter();
    await finishPreparation(harness);

    assert.ok(harness.bodyClasses.has("scene-flying"));
    assert.equal(harness.outlineHides, 1);
    assert.deepEqual(harness.statuses, [PREPARING, ""]);

    await exitActiveHarness();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, "matchMedia");
    else (globalThis as Record<string, unknown>).matchMedia = previous;
  }
});

test("the picked outline returns after leaving the scene", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);

  assert.equal(harness.outlineHides, 1);

  harness.mode.exit();
  await settle();

  assert.equal(harness.outlineShows, 1);
  assertEntryClosed(harness);
});

test("the picked outline returns after a failed entry", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  harness.data.reject(new Error("data unavailable"));
  await settle();
  await settle();

  assert.equal(harness.statuses.at(-1), "data unavailable");
  assert.equal(harness.outlineShows, 1);
  assertEntryClosed(harness);
});

test("a replaced scene shows the outline on close and hides it at the next flight", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);

  assert.equal(harness.outlineHides, 1);

  harness.enter();
  await settle();

  assert.equal(harness.outlineShows, 1);

  await finishPreparation(harness);

  assert.equal(harness.outlineHides, 2);
});

test("leaving while the curtain covers finishes it and releases every lock", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();
  harness.curtain!.cover();
  harness.mode.exit();

  assert.equal(harness.curtain!.isCancelled, true);
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assertEntryClosed(harness);
  assert.ok(!harness.bodyClasses.has("scene-flying"));
});

test("a replaced entry never reveals the scene it replaced", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  await finishPreparation(harness);

  const staleLand = harness.land;
  harness.enter();
  staleLand();
  await settle();

  assert.ok(!harness.events.includes("curtain"));
  assert.equal(harness.flight.holds, 0);
});

test("a resize during entry only refits the flight", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  harness.resize();

  assert.equal(harness.flight.refits, 1);
  assert.ok(!harness.events.includes("curtain"));
  assertDataHidden(harness.map);
});

test("a context loss before landing closes the entry and releases input", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);

  harness.map.loseContext();
  await settle();
  await settle();

  assert.equal(harness.statuses.at(-1), "WebGL context was lost during entry");
  assertEntryClosed(harness);
  assert.equal(harness.map.canvasListeners.get("webglcontextlost")?.size ?? 0, 0);
  assertListenersRemoved(harness.map);
});

test("a context loss after the curtain starts still releases input", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assert.ok(!harness.events.includes("cover"));

  harness.map.loseContext();
  await settle();

  assert.ok(harness.events.includes("cover"));
  assert.ok(harness.events.includes("hold"));
  assert.ok(harness.events.includes("fade"));
  assertInputLocked(harness, false);
  assert.equal(harness.map.canvasListeners.get("webglcontextlost")?.size ?? 0, 0);

  await exitActiveHarness();

  assertEntryClosed(harness);
});

test("a resize after landing waits for the new fit before staging", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);

  assert.deepEqual(harness.events, ["fly"]);

  harness.land();
  harness.resize();
  await settle();

  assert.deepEqual(harness.events, ["fly", "land"]);
  assert.equal(harness.flight.refits, 1);

  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));

  await exitActiveHarness();
});

test("a direct-link entry refits the relief base to the fitted zoom after landing", async () => {
  const harness = phasedHarness();
  // The camera still flies from the world view, so the fitted zoom differs from the map zoom.
  harness.map.getZoom = () => 1;
  harness.enter();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assert.equal(harness.flight.zoom, 5);
  assert.equal(harness.terrainBaseZooms.length, 1);
  assert.equal(harness.terrainBaseZooms[0][0], harness.map);
  assert.equal(harness.terrainBaseZooms[0][1], 5);

  await exitActiveHarness();
});

test("entry pins the GPU relief base at the flight zoom before preparation starts", async () => {
  const harness = phasedHarness();
  harness.map.getZoom = () => 1;
  harness.enter();
  await settle();

  assert.deepEqual(harness.pinsAtPreparation, [1]);
  assert.equal(harness.terrainPins.length, 1);
  assert.equal(harness.terrainPins[0][0], harness.map);
  assert.equal(harness.terrainPins[0][1], 5);
  assert.deepEqual(harness.events, []);

  await exitActiveHarness();
});

test("a refit after landing moves the relief base with the flight", async () => {
  const harness = phasedHarness();
  harness.enter();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.deepEqual(
    harness.terrainBaseZooms.map(([, zoom]) => zoom),
    [5],
  );

  harness.flight.zoom = 7;
  harness.resize();

  assert.equal(harness.flight.refits, 1);
  assert.deepEqual(
    harness.terrainBaseZooms.map(([, zoom]) => zoom),
    [5, 7],
  );

  await exitActiveHarness();
});

test("a change after the curtain starts reprepares instead of staging stale work", async () => {
  const harness = phasedHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const writes: [string, unknown][] = [];
  const stub = harness.map as unknown as Record<string, unknown>;
  stub.getFilter = () => undefined;
  stub.setFilter = (id: string, filter: unknown) => {
    writes.push([id, filter]);
  };

  const moved: [string, string | undefined][] = [];
  const originalMove = harness.map.moveLayer.bind(harness.map);
  harness.map.moveLayer = ((id: string, beforeId?: string) => {
    moved.push([id, beforeId]);
    return originalMove(id, beforeId);
  }) as typeof harness.map.moveLayer;

  harness.enter("2020-01-01");
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
  assert.equal(harness.flight.holds, 0);

  const stale = harness.curtain!;
  harness.onTime!("2020-02-01", "2020-02");
  stale.cover();
  await settle();
  await settle();

  assert.equal(harness.flight.holds, 0);
  assertDataHidden(harness.map);
  assert.deepEqual(harness.preparationTimes, ["2020-01-01", "2020-02-01"]);
  assert.equal(harness.events.filter((event) => event === "curtain").length, 2);
  assert.ok(stale !== harness.curtain);

  const fresh = harness.curtain!;
  fresh.cover();

  assert.equal(harness.flight.holds, 1);
  assertRanges(harness.map, [
    [0, 24],
    [6, 12],
    [0, 24],
    [1, 4],
  ]);
  assert.ok(writes.length > 0);

  fresh.fade();

  assertInputLocked(harness, true);

  fresh.finish();

  assertInputLocked(harness, false);

  const curtains = harness.events.filter((event) => event === "curtain").length;
  const preparations = harness.preparationTimes.length;
  const fades = harness.events.filter((event) => event === "fade").length;
  stale.fade();
  await settle();

  assert.equal(harness.events.filter((event) => event === "curtain").length, curtains);
  assert.equal(harness.preparationTimes.length, preparations);
  assert.equal(harness.events.filter((event) => event === "fade").length, fades);
  assert.equal(harness.flight.holds, 1);
  assertInputLocked(harness, false);

  harness.mode.exit();
  await settle();

  assertEntryClosed(harness);

  const restored = new Map(writes);

  assert.equal(restored.get("background"), null);
  assert.equal(restored.get("label_city"), null);
  assert.ok(moved.some(([id, before]) => id === "background" && before === undefined));
  assert.ok(moved.some(([id, before]) => id === "label_city" && before === undefined));
  assert.equal(harness.map.getLayer(MASK_ID), undefined);
  assert.equal(harness.map.getLayer(FADE_ID), undefined);
});

test("reduced motion skips sliding and a later preference change starts nothing", async () => {
  const previous = (globalThis as Record<string, unknown>).matchMedia;
  (globalThis as Record<string, unknown>).matchMedia = (query: string) => ({
    matches: query.includes("reduce"),
  });

  try {
    const harness = phasedHarness();
    harness.enter();
    await settle();

    assert.ok(!harness.bodyClasses.has("scene-flying"));

    await finishPreparation(harness);

    assert.ok(harness.bodyClasses.has("scene-flying"));
    assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
    assert.deepEqual(harness.styleWrites, []);
    assertInputLocked(harness, true);

    harness.land();
    await settle();
    harness.curtain!.cover();
    harness.curtain!.fade();

    assertInputLocked(harness, true);

    harness.curtain!.finish();

    assert.ok(harness.bodyClasses.has("scene-flying"));
    assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));
    assert.equal(harness.bodyListeners.get("animationend")?.size ?? 0, 0);
    assertInputLocked(harness, false);
    assert.deepEqual(harness.statuses, [PREPARING, ""]);

    (globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false });

    for (const listener of [...(harness.bodyListeners.get("animationend") ?? [])]) {
      listener({ target: document.body, animationName: "entry-slides-end" });
    }

    assert.ok(!harness.bodyClasses.has("scene-ui-sliding"));

    await exitActiveHarness();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, "matchMedia");
    else (globalThis as Record<string, unknown>).matchMedia = previous;
  }
});

test("the outline waits for the stage and keeps the display choice it was given", async () => {
  const harness = phasedHarness();
  harness.map.layers.set("soe-area-outline", {
    id: "soe-area-outline",
    minzoom: 0,
    maxzoom: 24,
    layout: { visibility: "visible" },
  });
  harness.enter();

  const outline = harness.map.layers.get("soe-area-outline")!;

  assert.deepEqual([outline.minzoom, outline.maxzoom], [24, 24]);

  const store = harness.mountStore as {
    dispatch(action: { kind: string; update(display: never): void }): void;
  };
  store.dispatch({
    kind: "display",
    update: (display) => {
      const state = display as { outline: { shown: boolean; color: string; widthPx: number } };
      state.outline.shown = false;
      state.outline.color = "#ff0000";
      state.outline.widthPx = 3;
    },
  });

  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.deepEqual([outline.minzoom, outline.maxzoom], [24, 24]);

  harness.curtain!.cover();

  assert.deepEqual([outline.minzoom, outline.maxzoom], [0, 24]);
  assert.equal(outline.layout.visibility, "none");
  assert.equal(outline.paint?.["line-color"], "#ff0000");
  assert.equal(outline.paint?.["line-width"], 3);
});

test("the stage keeps each layer's own range and visibility", async () => {
  const harness = phasedHarness();
  harness.enter();
  harness.map.getLayer("relief")!.layout.visibility = "none";

  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  harness.map.emit("error", { sourceId: "rain", error: new Error("unrelated") });
  harness.curtain!.cover();
  harness.map.getLayer("rain")!.layout.visibility = "none";
  harness.resize();

  assertRanges(harness.map, [
    [0, 24],
    [6, 12],
    [0, 24],
    [1, 4],
  ]);
  assert.equal(harness.map.getLayer("relief")!.layout.visibility, "none");
  assert.equal(harness.map.getLayer("rain")!.layout.visibility, "none");
});

test("the stage hides basemap features and orders layers only inside the curtain", async () => {
  const harness = phasedHarness();
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: [
      { id: "background", type: "background" },
      { id: "label_city", type: "symbol" },
    ],
  });

  for (const id of ["background", "label_city"]) {
    harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
  }

  const writes: [string, unknown][] = [];
  const stub = harness.map as unknown as Record<string, unknown>;
  stub.getFilter = () => undefined;
  stub.setFilter = (id: string, filter: unknown) => {
    writes.push([id, filter]);
  };

  harness.enter();
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.equal(writes.length, 0);

  harness.curtain!.cover();

  assert.ok(writes.length > 0);
  assertRanges(harness.map, [
    [0, 24],
    [6, 12],
    [0, 24],
    [1, 4],
  ]);
  assertFadeCovers(harness.map);
});

test("the masks stay transparent until the stage and then draw at full strength", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  await finishPreparation(harness);
  harness.resize();

  assert.equal(maskFillOpacity(harness.map), 0);
  assert.equal(fadeFillOpacity(harness.map), 0);

  harness.land();
  await settle();
  harness.curtain!.cover();

  assert.equal(maskFillOpacity(harness.map), 1);
  assert.equal(fadeFillOpacity(harness.map), FADE_OPACITY);
});

test("a failed preload task never blocks the entry", async () => {
  const harness = phasedHarness();
  harness.enter();
  currentScenePreload()!.add({
    id: "missing",
    layer: "terrain",
    lanes: 1,
    tasks: () => [
      {
        key: "missing-tile",
        run: () => Promise.reject(new Error("Bad response: 404 for missing-tile")),
      },
    ],
  });
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();

  assert.ok(harness.events.includes("curtain"));
});

test("scene labels stay under the mask after a units change", async () => {
  const harness = createHarness();
  (harness.map.layers.get("contours") as unknown as Record<string, unknown>).type = "symbol";

  const order: string[] = [];
  const place = (id: string, beforeId?: string) => {
    const at = order.indexOf(id);

    if (at >= 0) order.splice(at, 1);

    const anchor = beforeId === undefined ? -1 : order.indexOf(beforeId);
    order.splice(anchor < 0 ? order.length : anchor, 0, id);
  };
  harness.map.moveLayer = place as typeof harness.map.moveLayer;

  const originalAdd = harness.map.addLayer.bind(harness.map);
  harness.map.addLayer = (layer: { id: string }, beforeId?: string) => {
    place(layer.id, beforeId);
    return originalAdd(layer as never);
  };

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  harness.onUnits!("ft", { terrain: "ft" }, ["relief", "contours", "rain", "overview"]);

  assert.ok(order.indexOf("contours") < order.indexOf(MASK_ID));
});

test("a units change after the stage keeps each layer's own range", async () => {
  const harness = phasedHarness();
  harness.enter();
  await settle();
  await finishPreparation(harness);
  harness.land();
  await settle();
  harness.curtain!.cover();

  // Every symbol move also restacks the borders and the coast mask above the scene.
  const coastGroupMoves = [
    [COAST_MASK_ID, undefined],
    [BORDER_LINE_ID, COAST_MASK_ID],
    [BORDER_DISPUTED_ID, COAST_MASK_ID],
  ];
  const moved: [string, string | undefined][] = [];
  const originalMove = harness.map.moveLayer.bind(harness.map);
  harness.map.moveLayer = ((id: string, beforeId?: string) => {
    moved.push([id, beforeId]);
    return originalMove(id, beforeId);
  }) as typeof harness.map.moveLayer;

  harness.map.layers.set("contours-ft", {
    id: "contours-ft",
    minzoom: 7,
    maxzoom: 12,
    layout: { visibility: "visible" },
    type: "symbol",
  });
  harness.map.layers.delete("contours");
  harness.onUnits!("ft", { terrain: "ft" }, ["relief", "contours-ft", "rain", "overview"]);

  assert.equal(harness.map.getLayer("contours-ft")!.minzoom, 7);

  harness.resize();

  assert.equal(harness.map.getLayer("contours-ft")!.minzoom, 7);
  assert.equal(harness.map.getLayer("contours"), undefined);
  assert.ok(harness.map.getLayer(FADE_ID));
  assert.deepEqual(moved, [["contours-ft", MASK_ID], ...coastGroupMoves]);

  moved.length = 0;
  harness.map.layers.set("contours", {
    id: "contours",
    minzoom: 6,
    maxzoom: 12,
    layout: { visibility: "visible" },
    type: "symbol",
  });
  harness.map.layers.delete("contours-ft");
  harness.onUnits!("m", { terrain: "m" }, ["relief", "contours", "rain", "overview"]);

  assert.equal(harness.map.getLayer("contours")!.minzoom, 6);
  assert.deepEqual(moved, [["contours", MASK_ID], ...coastGroupMoves]);
});

test("the toolbar mounts on entry and resets on exit", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);

  const harness = createHarness();
  const stubDocument = globalThis.document as unknown as Record<string, unknown>;
  const previousGetter = stubDocument.getElementById;
  stubDocument.getElementById = (id: unknown) => (id === "scene-tools" ? bar : null);

  try {
    harness.enter();

    assert.equal(bar.hidden, false);
    assert.deepEqual(
      [...bar.querySelectorAll("button")]
        .filter((button) => button.hasAttribute("aria-pressed"))
        .map((button) => button.textContent),
      ["Pointer", "Inspect", "Marker"],
    );
    assert.equal(bar.querySelector('[aria-haspopup="menu"]')?.textContent, "Options ▾");

    const pressed = () =>
      [...bar.querySelectorAll("button")]
        .filter((button) => button.hasAttribute("aria-pressed"))
        .map((button) => button.getAttribute("aria-pressed"));
    const pressM = () =>
      window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "m" }));

    // Shortcuts wait for the reveal while the entry lock holds the bar.
    bar.setAttribute("inert", "");
    pressM();
    assert.deepEqual(pressed(), ["true", "false", "false"]);

    bar.removeAttribute("inert");
    pressM();
    assert.deepEqual(pressed(), ["false", "false", "true"]);

    harness.mode.exit();
    await settle();

    assert.equal(bar.hidden, true);
    assert.equal(bar.childElementCount, 0);
    assert.equal(window.document.body.className.includes("scene-tool"), false);
  } finally {
    if (previousGetter === undefined) Reflect.deleteProperty(stubDocument, "getElementById");
    else stubDocument.getElementById = previousGetter;
  }
});

test("the toolbar bar clears the badge and the column and hides during entry", () => {
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const blocks = cssBlocks(sheet, "#scene-tools").join("\n");

  // Below the status badge and ending where the right column starts.
  assert.ok(blocks.includes("top: 40px"));
  assert.ok(blocks.includes("right: 316px"));
  assert.match(sheet, /#scene-tools\[hidden\]\s*\{\s*display:\s*none/);
  assert.ok(
    cssBlocks(sheet, "body.scene-entering #scene-tools").some((block) =>
      block.includes("visibility: hidden"),
    ),
  );
  assert.ok(sheet.includes("cursor: crosshair"));
});

test("the lens mounts on entry beside the toolbar and clears on exit", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);

  const harness = createHarness();
  const stubDocument = globalThis.document as unknown as Record<string, unknown>;
  const previousGetter = stubDocument.getElementById;
  const previousBody = stubDocument.body;
  stubDocument.getElementById = (id: unknown) => (id === "scene-tools" ? bar : null);
  stubDocument.body = window.document.body;

  try {
    harness.enter();

    const lens = window.document.body.querySelector(".inspect-lens") as HTMLElement | null;
    assert.ok(lens);
    assert.equal(lens.hidden, true);

    // Time and unit changes without a pointer position never show the lens.
    harness.onTime!("2020-01-01", "2020-01");
    harness.onUnits!("m", {}, ["relief"]);
    assert.equal(lens.hidden, true);

    // Switching tools without a pointer position keeps the lens hidden.
    const inspect = [...bar.querySelectorAll("button")].find(
      (button) => button.textContent === "Inspect",
    )!;
    inspect.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.equal(lens.hidden, true);

    harness.mode.exit();
    await settle();

    assert.equal(window.document.body.querySelector(".inspect-lens"), null);
    for (const type of ["movestart", "moveend", "zoomstart", "zoomend"]) {
      assert.equal(harness.map.listeners.get(type)?.size ?? 0, 0);
    }
  } finally {
    if (previousGetter === undefined) Reflect.deleteProperty(stubDocument, "getElementById");
    else stubDocument.getElementById = previousGetter;
    stubDocument.body = previousBody;
  }
});

test("the lens skips terrain with both parts off and keeps it for one drawn part", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const previousFrame = (globalThis as Record<string, unknown>).requestAnimationFrame;
  const frames: (() => void)[] = [];
  (globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  };
  context.after(() => {
    (globalThis as Record<string, unknown>).requestAnimationFrame = previousFrame;
  });

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);
  const canvas = window.document.createElement("canvas");
  window.document.body.append(canvas);

  const samplerRequests: [number, number][] = [];
  const terrainView = {
    parts: [
      { id: "terrain", label: "Relief", layerIds: ["terrain-relief"] },
      { id: "terrain.contours", label: "Contours", layerIds: ["terrain-contour-lines"] },
    ],
    options: [],
    time: null,
    setTime: () => {},
    readout: (lng: number, lat: number) => {
      samplerRequests.push([lng, lat]);
      return { title: "Terrain", text: "1,234", unit: "m", sourceNote: null };
    },
    legend: () => null,
    destroy: () => {},
  } as unknown as LayerView;
  const draws = new Map<string, Draw | Hidden>();
  const on = new Set<string>();

  const harness = createHarness();
  (harness as unknown as { mountViews: unknown }).mountViews = [terrainView];
  (harness as unknown as { mountStore: unknown }).mountStore = {
    getSnapshot: () => ({
      allocation: { owner: null, draws, as: new Map() },
      on,
      display: {},
      charts: {},
    }),
    subscribe: () => () => {},
    dispatch: () => {},
  };
  harness.map.getCanvas = (() => canvas) as unknown as TestMap["getCanvas"];
  harness.map.getContainer = (() => ({
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  })) as unknown as TestMap["getContainer"];
  (
    harness.map as unknown as {
      unproject: (point: [number, number]) => { lng: number; lat: number };
    }
  ).unproject = ([x, y]) => ({ lng: x, lat: y });

  const stubDocument = globalThis.document as unknown as Record<string, unknown>;
  const previousGetter = stubDocument.getElementById;
  const previousBody = stubDocument.body;
  stubDocument.getElementById = (id: unknown) => (id === "scene-tools" ? bar : null);
  stubDocument.body = window.document.body;

  const flushFrames = () => {
    for (const frame of frames.splice(0)) frame();
  };
  const movePointer = (clientX: number, clientY: number) => {
    canvas.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX, clientY }));
    flushFrames();
  };
  const rowTexts = () =>
    [...window.document.body.querySelectorAll(".inspect-row")]
      .filter((row) => !(row as HTMLElement).hidden)
      .map((row) => [...row.querySelectorAll("span")].map((cell) => cell.textContent));
  const emptyText = () => {
    const empty = window.document.body.querySelector(".inspect-empty") as HTMLElement | null;
    return empty && !empty.hidden ? empty.textContent : null;
  };

  try {
    harness.enter();

    const inspect = [...bar.querySelectorAll("button")].find(
      (button) => button.textContent === "Inspect",
    )!;
    inspect.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    // Both parts off: no Terrain row and no DEM request.
    movePointer(100, 200);

    assert.equal(samplerRequests.length, 0);
    assert.deepEqual(rowTexts(), []);
    assert.equal(emptyText(), "Outside the area");

    // Contours alone keep the row and start one sampler request.
    on.add("terrain.contours");
    draws.set("terrain.contours", "contours");
    movePointer(104, 204);

    assert.deepEqual(rowTexts(), [["Terrain", "1,234 m", ""]]);
    assert.equal(samplerRequests.length, 1);

    // Relief alone keeps the row too.
    on.delete("terrain.contours");
    draws.delete("terrain.contours");
    on.add("terrain");
    draws.set("terrain", "shade");
    movePointer(108, 208);

    assert.deepEqual(rowTexts(), [["Terrain", "1,234 m", ""]]);
    assert.equal(samplerRequests.length, 2);

    // Switching both parts back off hides the row without another request.
    on.delete("terrain");
    draws.delete("terrain");
    movePointer(112, 212);

    assert.deepEqual(rowTexts(), []);
    assert.equal(samplerRequests.length, 2);

    // Leaving the map and exiting makes no further requests.
    bar.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true }));
    harness.mode.exit();
    await settle();

    assert.equal(samplerRequests.length, 2);
  } finally {
    if (previousGetter === undefined) Reflect.deleteProperty(stubDocument, "getElementById");
    else stubDocument.getElementById = previousGetter;
    stubDocument.body = previousBody;
  }
});

test("Show all layers reads hidden views in the lens", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const previousFrame = (globalThis as Record<string, unknown>).requestAnimationFrame;
  const frames: (() => void)[] = [];
  (globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  };
  context.after(() => {
    (globalThis as Record<string, unknown>).requestAnimationFrame = previousFrame;
  });

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);
  const canvas = window.document.createElement("canvas");
  window.document.body.append(canvas);

  const shownView = {
    parts: [{ id: "rain", label: "Rainfall", layerIds: ["rain"] }],
    options: [],
    time: null,
    setTime: () => {},
    readout: () => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }),
    legend: () => null,
    destroy: () => {},
  } as unknown as LayerView;
  const hiddenView = {
    parts: [{ id: "temp", label: "Temperature", layerIds: ["temp"] }],
    options: [],
    time: null,
    setTime: () => {},
    readout: () => ({ title: "Temperature", text: "21", unit: "°C", sourceNote: null }),
    legend: () => null,
    destroy: () => {},
  } as unknown as LayerView;
  const draws = new Map<string, Draw | Hidden>([["rain", "colour"]]);
  const on = new Set<string>(["rain"]);

  const harness = createHarness();
  (harness as unknown as { mountViews: unknown }).mountViews = [shownView, hiddenView];
  (harness as unknown as { mountStore: unknown }).mountStore = {
    getSnapshot: () => ({
      allocation: { owner: "rain", draws, as: new Map([["rain", "colour"]]) },
      on,
      display: {},
      charts: {},
    }),
    subscribe: () => () => {},
    dispatch: () => {},
  };
  harness.map.getCanvas = (() => canvas) as unknown as TestMap["getCanvas"];
  harness.map.getContainer = (() => ({
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  })) as unknown as TestMap["getContainer"];
  (
    harness.map as unknown as {
      unproject: (point: [number, number]) => { lng: number; lat: number };
    }
  ).unproject = ([x, y]) => ({ lng: x, lat: y });

  const stubDocument = globalThis.document as unknown as Record<string, unknown>;
  const previousGetter = stubDocument.getElementById;
  const previousBody = stubDocument.body;
  stubDocument.getElementById = (id: unknown) => (id === "scene-tools" ? bar : null);
  stubDocument.body = window.document.body;

  const flushFrames = () => {
    for (const frame of frames.splice(0)) frame();
  };
  const rowTexts = () =>
    [...window.document.body.querySelectorAll(".inspect-row")]
      .filter((row) => !(row as HTMLElement).hidden)
      .map((row) => [...row.querySelectorAll("span")].map((cell) => cell.textContent));

  try {
    harness.enter();

    const inspect = [...bar.querySelectorAll("button")].find(
      (button) => button.textContent === "Inspect",
    )!;
    inspect.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    canvas.dispatchEvent(
      new window.MouseEvent("mousemove", { bubbles: true, clientX: 100, clientY: 200 }),
    );
    flushFrames();

    assert.deepEqual(rowTexts(), [["Rainfall", "12 mm", ""]]);

    const showAll = bar.querySelector('[role="menuitemcheckbox"]') as HTMLButtonElement;
    showAll.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    canvas.dispatchEvent(
      new window.MouseEvent("mousemove", { bubbles: true, clientX: 104, clientY: 204 }),
    );
    flushFrames();

    assert.deepEqual(rowTexts(), [
      ["Rainfall", "12 mm", ""],
      ["Temperature", "21 °C", ""],
    ]);

    harness.mode.exit();
    await settle();
  } finally {
    if (previousGetter === undefined) Reflect.deleteProperty(stubDocument, "getElementById");
    else stubDocument.getElementById = previousGetter;
    stubDocument.body = previousBody;
  }
});

test("Show all layers prefers a drawing blend over its two inputs", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const previousFrame = (globalThis as Record<string, unknown>).requestAnimationFrame;
  const frames: (() => void)[] = [];
  (globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  };
  context.after(() => {
    (globalThis as Record<string, unknown>).requestAnimationFrame = previousFrame;
  });

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);
  const canvas = window.document.createElement("canvas");
  window.document.body.append(canvas);

  const fieldCalls: string[] = [];
  const blendCalls: string[] = [];
  const fieldViewOf = (id: string, label: string, title: string, text: string) =>
    ({
      parts: [{ id, label, layerIds: [id] }],
      options: [],
      time: null,
      setTime: () => {},
      readout: () => {
        fieldCalls.push(id);
        return { title, text, unit: id === "rain" ? "mm" : "°C", sourceNote: null };
      },
      legend: () => null,
      destroy: () => {},
    }) as unknown as LayerView;
  const blendView = {
    parts: [{ id: "blend", label: "Blend", layerIds: ["blend"] }],
    inputIds: ["rain", "temperature"],
    options: [],
    time: null,
    setTime: () => {},
    readouts: () => {
      blendCalls.push("blend");
      return [
        { title: "Rainfall", text: "12", unit: "mm", sourceNote: null },
        { title: "Temperature", text: "21", unit: "°C", sourceNote: null },
      ];
    },
    legend: () => null,
    destroy: () => {},
  } as unknown as LayerView;
  const draws = new Map<string, Draw | Hidden>([
    ["rain", "colour"],
    ["temperature", "colour"],
    ["blend", "colour"],
  ]);
  const on = new Set<string>(["rain", "temperature", "blend"]);

  const harness = createHarness();
  (harness as unknown as { mountViews: unknown }).mountViews = [
    fieldViewOf("rain", "Rainfall", "Rainfall", "12"),
    fieldViewOf("temperature", "Temperature", "Temperature", "21"),
  ];
  (harness as unknown as { mountBlend: unknown }).mountBlend = blendView;
  (harness as unknown as { mountStore: unknown }).mountStore = {
    getSnapshot: () => ({
      allocation: { owner: "blend", draws, as: new Map() },
      on,
      display: {},
      charts: {},
    }),
    subscribe: () => () => {},
    dispatch: () => {},
  };
  harness.map.getCanvas = (() => canvas) as unknown as TestMap["getCanvas"];
  harness.map.getContainer = (() => ({
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  })) as unknown as TestMap["getContainer"];
  (
    harness.map as unknown as {
      unproject: (point: [number, number]) => { lng: number; lat: number };
    }
  ).unproject = ([x, y]) => ({ lng: x, lat: y });

  const stubDocument = globalThis.document as unknown as Record<string, unknown>;
  const previousGetter = stubDocument.getElementById;
  const previousBody = stubDocument.body;
  stubDocument.getElementById = (id: unknown) => (id === "scene-tools" ? bar : null);
  stubDocument.body = window.document.body;

  const flushFrames = () => {
    for (const frame of frames.splice(0)) frame();
  };
  const rowTexts = () =>
    [...window.document.body.querySelectorAll(".inspect-row")]
      .filter((row) => !(row as HTMLElement).hidden)
      .map((row) => [...row.querySelectorAll("span")].map((cell) => cell.textContent));

  try {
    harness.enter();

    const inspect = [...bar.querySelectorAll("button")].find(
      (button) => button.textContent === "Inspect",
    )!;
    inspect.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    const showAll = bar.querySelector('[role="menuitemcheckbox"]') as HTMLButtonElement;
    showAll.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    // The blend draws, so its two rows replace its inputs without duplicating them.
    canvas.dispatchEvent(
      new window.MouseEvent("mousemove", { bubbles: true, clientX: 100, clientY: 200 }),
    );
    flushFrames();

    assert.deepEqual(rowTexts(), [
      ["Rainfall", "12 mm", ""],
      ["Temperature", "21 °C", ""],
    ]);
    assert.equal(fieldCalls.length, 0);
    assert.ok(blendCalls.length > 0);

    // A hidden blend reads nothing, so its inputs read instead.
    draws.delete("blend");
    fieldCalls.length = 0;
    blendCalls.length = 0;
    canvas.dispatchEvent(
      new window.MouseEvent("mousemove", { bubbles: true, clientX: 104, clientY: 204 }),
    );
    flushFrames();

    assert.deepEqual(rowTexts(), [
      ["Rainfall", "12 mm", ""],
      ["Temperature", "21 °C", ""],
    ]);
    assert.equal(blendCalls.length, 0);
    assert.ok(fieldCalls.length > 0);

    harness.mode.exit();
    await settle();
  } finally {
    if (previousGetter === undefined) Reflect.deleteProperty(stubDocument, "getElementById");
    else stubDocument.getElementById = previousGetter;
    stubDocument.body = previousBody;
  }
});

test("the lens floats above the map without taking pointer events", () => {
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const blocks = cssBlocks(sheet, ".inspect-lens").join("\n");

  assert.ok(blocks.includes("position: fixed"));
  assert.ok(blocks.includes("pointer-events: none"));
  assert.match(sheet, /.inspect-lens\[hidden\]\s*\{\s*display:\s*none/);
  assert.ok(
    cssBlocks(sheet, "body.scene-entering .inspect-lens").some((block) =>
      block.includes("visibility: hidden"),
    ),
  );
});

test("the marker dock stays above the time bar and footer", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);

  const previous = {
    document: globalThis.document,
    history: globalThis.history,
    getComputedStyle: globalThis.getComputedStyle,
    window: (globalThis as Record<string, unknown>).window,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    Element: (globalThis as Record<string, unknown>).Element,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
  };
  context.after(() => {
    Object.assign(globalThis, {
      document: previous.document,
      history: previous.history,
      getComputedStyle: previous.getComputedStyle,
    });
    (globalThis as Record<string, unknown>).window = previous.window;
    (globalThis as Record<string, unknown>).ResizeObserver = previous.ResizeObserver;
    (globalThis as Record<string, unknown>).Element = previous.Element;
    (globalThis as Record<string, unknown>).HTMLElement = previous.HTMLElement;
  });

  const INNER_HEIGHT_PX = 800;
  const TIME_BAR_BOTTOM_PX = 28;
  const SCALE_TOP_PX = 720; // the scale rides above the footer by a transform
  let footerHeight = 40;
  let barHeight = 50;
  const values: Record<string, string> = {};
  let update: (() => void) | null = null;
  class DockingElement {
    constructor(private readonly kind: string) {}

    getBoundingClientRect() {
      if (this.kind === "scale") {
        return {
          top: SCALE_TOP_PX,
          bottom: SCALE_TOP_PX + 20,
          height: 20,
          left: 8,
          right: 108,
          width: 100,
        };
      }

      const height = this.kind === "footer" ? footerHeight : barHeight;
      const top =
        this.kind === "footer"
          ? INNER_HEIGHT_PX - height
          : INNER_HEIGHT_PX - TIME_BAR_BOTTOM_PX - height;
      return { top, bottom: top + height, height, left: 8, right: 400, width: 392 };
    }
  }
  const footer = new DockingElement("footer");
  const scale = new DockingElement("scale");
  const timeBar = new DockingElement("bar") as unknown as HTMLElement;

  (globalThis as Record<string, unknown>).Element = DockingElement;
  (globalThis as Record<string, unknown>).HTMLElement = DockingElement;
  (globalThis as Record<string, unknown>).window = {
    innerHeight: INNER_HEIGHT_PX,
    addEventListener() {},
    removeEventListener() {},
  };
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    constructor(callback: () => void) {
      update = callback;
    }

    observe() {}
    disconnect() {}
  };

  const harness = createHarness();
  harness.roots.timeBar = timeBar;
  Object.assign(globalThis, {
    document: {
      body: window.document.body,
      createElement: (tag: string) => window.document.createElement(tag),
      documentElement: {
        style: {
          setProperty: (name: string, value: string) => {
            values[name] = value;
          },
        },
      },
      getElementById: (id: unknown) => (id === "scene-tools" ? bar : null),
      querySelector: (selector: string) => {
        if (selector === ".maplibregl-ctrl-bottom-left") return footer;
        return selector === ".maplibregl-ctrl-scale" ? scale : null;
      },
    },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    getComputedStyle: () => ({ getPropertyValue: () => "#faf8f3" }),
  });

  harness.enter();
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();

  // The lifted scale reaches 80 px, above the footer's 48 px and the time bar's 86 px.
  assert.equal(values["--marker-dock-bottom"], "88px");

  footerHeight = 100;
  update!();

  assert.equal(values["--marker-dock-bottom"], "108px");

  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const dock = cssBlocks(sheet, "#marker-dock").join("\n");

  assert.ok(dock.includes("overflow-y: auto"));
  assert.ok(dock.includes("var(--marker-dock-bottom"));

  harness.mode.exit();
  await settle();
});

test("markers mount from the store, refresh on time and clear on exit", async (context) => {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const bar = window.document.createElement("div");
  bar.hidden = true;
  window.document.body.append(bar);

  const harness = createHarness();
  const stubDocument = globalThis.document as unknown as Record<string, unknown>;
  const previousGetter = stubDocument.getElementById;
  const previousBody = stubDocument.body;
  stubDocument.getElementById = (id: unknown) => (id === "scene-tools" ? bar : null);
  stubDocument.body = window.document.body;

  try {
    harness.enter();
    harness.data.resolve();
    harness.geometry.resolve(FEATURE);
    await settle();

    const store = harness.mountStore as {
      dispatch(action: { kind: string; update(display: never): void }): void;
      getSnapshot(): { display: { markers?: { lat: number; lng: number; label: string }[] } };
    };
    const markerButton = () =>
      [...bar.querySelectorAll("button")].find((button) => button.textContent === "Marker")!;

    assert.equal(window.document.body.querySelector(".marker-window"), null);

    store.dispatch({
      kind: "display",
      update: (display) => {
        (display as { markers: unknown }).markers = [{ letter: "A", lat: 0, lng: 37, label: "" }];
      },
    });

    const win = window.document.body.querySelector(".marker-window") as HTMLElement | null;
    assert.ok(win);
    assert.equal(win.querySelector(".marker-name")?.textContent, "A");

    store.dispatch({
      kind: "display",
      update: (display) => {
        (display as { markers: unknown }).markers = Array.from({ length: 10 }, (_, index) => ({
          letter: String.fromCharCode(65 + index),
          lat: 0,
          lng: 33 + index,
          label: "",
        }));
      },
    });

    assert.equal(markerButton().title, "10 markers at most");

    // Time and unit changes without marker edits keep the windows and re-read them.
    harness.onTime!("2020-01-01", "2020-01");
    harness.onUnits!("m", {}, ["relief"]);
    assert.ok(window.document.body.querySelector(".marker-window"));

    harness.mode.exit();
    await settle();

    assert.equal(window.document.body.querySelector(".marker-window"), null);
    assert.equal(bar.childElementCount, 0);
  } finally {
    if (previousGetter === undefined) Reflect.deleteProperty(stubDocument, "getElementById");
    else stubDocument.getElementById = previousGetter;
    stubDocument.body = previousBody;
  }
});

/** A harness whose landing and curtain wait for the test, so each phase can be inspected. */
function phasedHarness() {
  const harness = createHarness();
  harness.landImmediately = false;
  harness.autoReveal = false;

  return harness;
}

/** Seed a basemap with a water fill, sea-name labels, and optionally a boundary line. */
function seedOceanBasemap(harness: ReturnType<typeof createHarness>, { boundary = false } = {}) {
  const waterFilter = ["!=", ["get", "brunnel"], "tunnel"];
  const waterPaint = { "fill-color": "rgb(158,189,255)" };
  const styleOrder = [
    "background",
    "water",
    "relief",
    "contours",
    "rain",
    "overview",
    "label_city",
    "water_name_point_label",
    "water_name_line_label",
    ...(boundary ? ["boundary_2"] : []),
    "soe-area-outline",
  ];
  const types: Record<string, string> = {
    background: "background",
    water: "fill",
    relief: "raster",
    contours: "raster",
    rain: "raster",
    overview: "raster",
    label_city: "symbol",
    water_name_point_label: "symbol",
    water_name_line_label: "symbol",
    boundary_2: "line",
    "soe-area-outline": "line",
  };
  (harness.map as unknown as Record<string, unknown>).getStyle = () => ({
    layers: styleOrder.map((id) => ({
      id,
      type: types[id],
      ...(id === "water"
        ? {
            source: "openmaptiles",
            "source-layer": "water",
            filter: waterFilter,
            paint: waterPaint,
          }
        : {}),
      ...(id === "boundary_2" ? { source: "openmaptiles", "source-layer": "boundary" } : {}),
    })),
  });

  for (const id of styleOrder) {
    if (!harness.map.layers.has(id)) {
      harness.map.layers.set(id, { id, layout: { visibility: "visible" } });
    }
  }
  harness.map.sources.set("openmaptiles", { tiles: [BASEMAP_TEMPLATE], maxzoom: 14 });

  return { order: trackOrder(harness, styleOrder), waterFilter, waterPaint };
}

/** The test area with the given border runs in its properties. */
function withRuns(runs: number[][]) {
  return { ...FEATURE, properties: { border_runs: runs } };
}

/** Track layer order through adds, moves, and removals for ocean cover assertions. */
function trackOrder(harness: ReturnType<typeof createHarness>, initial: string[]) {
  const order = [...initial];
  const place = (id: string, beforeId?: string) => {
    const at = order.indexOf(id);

    if (at >= 0) order.splice(at, 1);

    const anchor = beforeId === undefined ? order.length : order.indexOf(beforeId);
    order.splice(anchor < 0 ? order.length : anchor, 0, id);
  };

  const originalAdd = harness.map.addLayer.bind(harness.map);
  harness.map.addLayer = (layer: { id: string }, beforeId?: string) => {
    place(layer.id, beforeId);
    return originalAdd(layer as never);
  };

  const originalMove = harness.map.moveLayer.bind(harness.map);
  harness.map.moveLayer = ((id: string, beforeId?: string) => {
    place(id, beforeId);
    return originalMove(id, beforeId);
  }) as typeof harness.map.moveLayer;

  const originalRemove = harness.map.removeLayer.bind(harness.map);
  harness.map.removeLayer = (id: string) => {
    const at = order.indexOf(id);
    if (at >= 0) order.splice(at, 1);
    return originalRemove(id);
  };

  return order;
}

/** Prove the scene UI never started, since a failure leaves only the build panel visible. */
function assertSceneUiNeverShown(harness: ReturnType<typeof createHarness>) {
  assert.ok(!harness.classLog.includes("scene-ui-sliding"));
  const reveals = harness.styleWrites.filter(
    ([name, value]) => name === "--entry-reveal-ms" && value,
  );
  assert.deepEqual(reveals, []);
}

/** Complete preparation of the layer data and hidden mask needed for entry. */
async function finishPreparation(harness: ReturnType<typeof createHarness>) {
  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();
}

/** Collect every declaration block for one selector from the style sheet. */
function cssBlocks(sheet: string, selector: string): string[] {
  const pattern = new RegExp(`${selector}\\s*\\{([^}]*)\\}`, "g");

  return [...sheet.matchAll(pattern)].map((match) => match[1]);
}

/** Read the scaling factors of one derived entry timing for the flight or reveal base. */
function timingFactors(blocks: string[], name: string, base: string): [number, number] {
  for (const block of blocks) {
    const match = new RegExp(
      `${name}: calc\\(var\\(--entry-${base}-ms\\) \\* (\\d+) / (\\d+)\\)`,
    ).exec(block);
    if (match) return [Number(match[1]), Number(match[2])];
  }
  assert.fail(`expected ${name} to scale the ${base} duration`);
}

function assertInputLocked(harness: ReturnType<typeof createHarness>, isLocked: boolean) {
  assert.equal(harness.map.container.inert, isLocked);
  assert.equal((harness.roots.column as { inert?: boolean }).inert, isLocked);
  assert.equal((harness.roots.timeBar as { inert?: boolean }).inert, isLocked);
  assert.equal(harness.inertPanel, isLocked);
}

function assertEntryClosed(harness: ReturnType<typeof createHarness>) {
  assertInputLocked(harness, false);
  assert.ok(!harness.bodyClasses.has("scene-mode"));
  assert.ok(!harness.bodyClasses.has("scene-entering"));
  assert.equal(harness.flight.isStopped, true);
  assert.equal(harness.roots.column.hidden, true);
}

function maskFillOpacity(map: TestMap) {
  const layer = map.getLayer(MASK_ID) as unknown as { paint?: Record<string, unknown> };
  return layer?.paint?.["fill-opacity"];
}

function fadeFillOpacity(map: TestMap) {
  const layer = map.getLayer(FADE_ID) as unknown as { paint?: Record<string, unknown> };
  return layer?.paint?.["fill-opacity"];
}

function assertDataHidden(map: TestMap) {
  for (const id of DATA_IDS) {
    const layer = map.getLayer(id)!;
    assert.equal(layer.minzoom, layer.maxzoom, `${id} must have an empty zoom range`);
  }
}

function assertRanges(map: TestMap, expected: number[][]) {
  const actual = DATA_IDS.map((id) => {
    const layer = map.getLayer(id)!;
    return [layer.minzoom, layer.maxzoom];
  });
  assert.deepEqual(actual, expected);
}

function assertFadeCovers(map: TestMap) {
  assert.ok(map.getLayer(FADE_ID), "the fade layer exists above basemap labels");
  assert.equal(fadeFillOpacity(map), FADE_OPACITY);
}

/** Every scene layer sits below the inland cover, which sits below the mask and the coast stack. */
function assertSceneOrder(
  harness: ReturnType<typeof createHarness>,
  order: string[],
  sceneIds: string[],
) {
  for (const id of sceneIds) {
    assert.ok(harness.map.getLayer(id), `${id} is still mounted`);
    assert.ok(order.indexOf(id) < order.indexOf(INLAND_WATER_ID), `${id} sits below inland water`);
  }

  assert.ok(order.indexOf("water") < order.indexOf(sceneIds[0]));
  assert.ok(order.indexOf(INLAND_WATER_ID) < order.indexOf(MASK_ID));
  assert.ok(order.indexOf(MASK_ID) < order.indexOf(FADE_ID));
  assert.ok(order.indexOf(FADE_ID) < order.indexOf("soe-area-outline"));
  assert.ok(order.indexOf(BORDER_LINE_ID) < order.indexOf(COAST_MASK_ID));
  assert.ok(order.indexOf(COAST_MASK_ID) < order.indexOf("soe-area-outline"));
}

function captureListeners(map: TestMap) {
  return {
    sourcedata: new Set(map.listeners.get("sourcedata") ?? []),
    error: new Set(map.listeners.get("error") ?? []),
  };
}

function assertListenersRemoved(
  map: TestMap,
  baseline?: { sourcedata: Set<(event: object) => void>; error: Set<(event: object) => void> },
) {
  const expectedSourcedata = baseline?.sourcedata ?? new Set();
  const expectedError = baseline?.error ?? new Set();

  assert.deepEqual(map.listeners.get("sourcedata") ?? new Set(), expectedSourcedata);
  assert.deepEqual(map.listeners.get("error") ?? new Set(), expectedError);
}

async function settle() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function installBrowser(
  context: { after(hook: () => void | Promise<void>): void },
  window: Window,
): void {
  const previous = {
    node: (globalThis as Record<string, unknown>).Node,
    element: (globalThis as Record<string, unknown>).Element,
    htmlElement: (globalThis as Record<string, unknown>).HTMLElement,
    dialogElement: (globalThis as Record<string, unknown>).HTMLDialogElement,
    svgElement: (globalThis as Record<string, unknown>).SVGElement,
    fragment: (globalThis as Record<string, unknown>).DocumentFragment,
    event: (globalThis as Record<string, unknown>).Event,
    customEvent: (globalThis as Record<string, unknown>).CustomEvent,
    mouseEvent: (globalThis as Record<string, unknown>).MouseEvent,
    keyboardEvent: (globalThis as Record<string, unknown>).KeyboardEvent,
    browser: (globalThis as Record<string, unknown>).window,
    document: globalThis.document,
    navigator: (globalThis as Record<string, unknown>).navigator,
    storage: (globalThis as Record<string, unknown>).localStorage,
    actEnvironment: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  context.after(async () => {
    const { act } = await import("react");
    await act(async () => {});

    const globals = globalThis as Record<string, unknown>;
    globals.Node = previous.node;
    globals.Element = previous.element;
    globals.HTMLElement = previous.htmlElement;
    globals.HTMLDialogElement = previous.dialogElement;
    globals.SVGElement = previous.svgElement;
    globals.DocumentFragment = previous.fragment;
    globals.Event = previous.event;
    globals.CustomEvent = previous.customEvent;
    globals.MouseEvent = previous.mouseEvent;
    globals.KeyboardEvent = previous.keyboardEvent;
    globals.window = previous.browser;
    globals.document = previous.document;
    globals.navigator = previous.navigator;
    globals.localStorage = previous.storage;
    globals.IS_REACT_ACT_ENVIRONMENT = previous.actEnvironment;
  });

  const names = [
    "Node",
    "Element",
    "HTMLElement",
    "HTMLDialogElement",
    "SVGElement",
    "DocumentFragment",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "KeyboardEvent",
  ] as const;

  for (const name of names) defineGlobal(name, window[name]);

  defineGlobal("window", window);
  defineGlobal("document", window.document);
  defineGlobal("navigator", window.navigator);
  defineGlobal("localStorage", window.localStorage);
  defineGlobal("IS_REACT_ACT_ENVIRONMENT", true);
}

function defineGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function installScrollSpy(context: { after(hook: () => void): void }): string[] {
  const scrolled: string[] = [];
  const prototype = globalThis.Element.prototype as unknown as { scrollIntoView?: () => void };
  const original = prototype.scrollIntoView;
  prototype.scrollIntoView = function (this: Element) {
    scrolled.push((this as HTMLElement).id);
  };

  context.after(() => {
    prototype.scrollIntoView = original!;
  });

  return scrolled;
}

function makeIntegrationDialog(): HTMLDialogElement {
  const dialog = document.createElement("dialog");

  if (typeof dialog.showModal !== "function") {
    let open = false;
    Object.defineProperty(dialog, "open", { get: () => open, configurable: true });
    dialog.showModal = () => {
      open = true;
    };
    dialog.close = () => {
      open = false;
    };
  }

  if (typeof dialog.scrollIntoView !== "function") {
    (dialog as unknown as Record<string, unknown>).scrollIntoView = () => {};
  }

  return dialog;
}

function makeIntegrationScene(): Scene {
  return {
    id: "test",
    title: "Test scene",
    generator: { name: "soe", version: "0.9.0" },
    version: "1.0",
    area: {
      boundary: {
        id: "test",
        name: "Test",
        level: "level",
        iso3: null,
        source: "geoBoundaries",
        licence: "CC BY 4.0",
        attribution: "Boundary credit",
      },
      bbox: [0, -1, 1, 1],
      geometry_href: "area.geojson",
      clipped_to_coverage: false,
    },
    period: null,
    layers: [
      {
        id: "rain",
        title: "Rainfall",
        units: "mm/month",
        source: { name: "Rain", licence: "CC BY 4.0", attribution: "Rain credit" },
        style: { kind: "field", encodings: ["ramp"] },
        grid: { bbox: [0, -1, 1, 1], res: 0.01, nx: 10, ny: 10 },
        mask: { path: "mask.zarr", cells_inside: 100 },
        time: null,
        arrays: {},
      },
      {
        id: "terrain",
        title: "Terrain",
        units: "m",
        source: { name: "DEM", licence: "open", attribution: "DEM credit" },
        style: { kind: "terrain", encodings: ["shade"] },
        grid: { bbox: [0, -1, 1, 1], res: 0.01, nx: 10, ny: 10 },
        mask: { path: "mask.zarr", cells_inside: 100 },
        time: null,
        arrays: {},
      },
    ],
    data: { href: "data.zarr" },
    notices: { limits: ["Coarse terrain."] },
    credits: {
      lines: ["Rain credit", "DEM credit", "Boundary credit"],
      disclaimers: [],
      endorsement: "Endorsement.",
      terms_passthrough: "Terms.",
    },
  } as unknown as Scene;
}

const THROWING_REGISTRY_STUB =
  "export const LAYER_KINDS=new Map(["
  + "['field',{stack:1,create:({layer})=>{if(layer.id==='temp')throw new Error('renderer failed');"
  + "return{parts:[{id:layer.id,label:layer.id,layerIds:[layer.id]}],"
  + "show(){},destroy(){},setTime(){},legend:()=>null};}}],"
  + "['categorical',{stack:0,create:({layer})=>{"
  + "if(layer.id==='geology')throw new Error('renderer failed');"
  + "return{parts:[{id:layer.id,label:layer.id,layerIds:[layer.id]}],"
  + "show(){},destroy(){},setTime(){},legend:()=>null};}}]]);";
const FIELD_REGISTRY_STUB =
  "export const LAYER_KINDS=new Map([['field',{stack:1,"
  + "create:()=>({parts:[{id:'rain',label:'rain',layerIds:['rain']}],"
  + "show(){},destroy(){},setTime(){},legend:()=>null})}]]);";

function makeWaterMap() {
  const order: string[] = [];

  return {
    getLayersOrder: () => [...order],
    addSource() {},
    addLayer: (spec: { id: string }, beforeId?: string) => {
      const index = beforeId ? order.indexOf(beforeId) : order.length;
      order.splice(index < 0 ? order.length : index, 0, spec.id);
    },
    setLayoutProperty() {},
    setPaintProperty() {},
    addControl() {},
    removeControl() {},
    getSource() {},
    getLayer: (id: string) => (order.includes(id) ? { id } : undefined),
    removeLayer: (id: string) => {
      order.splice(order.indexOf(id), 1);
    },
    removeSource() {},
    getStyle: () => ({
      layers: [
        {
          id: "water",
          type: "fill",
          source: "openmaptiles",
          "source-layer": "water",
          paint: { "fill-color": "rgb(158,189,255)" },
        },
      ],
    }),
  };
}

async function importViewWithStubs(registryStub: string) {
  const { registerHooks: registerInner } = await import("node:module");
  const viewUrl = new URL("./view.ts", import.meta.url).href;
  const viewHooks = registerInner({
    resolve(specifier, context, next) {
      if (typeof specifier === "string" && specifier.endsWith(".css")) {
        return { url: "data:text/javascript,export default {}", shortCircuit: true };
      }
      if (context?.parentURL === viewUrl) {
        if (specifier === "./map") {
          const stub =
            "export const firstSymbolId=()=>undefined;"
            + "export const removeLayerAndSource=()=>{};"
            + "export const showScaleBar=()=>()=>{};";
          return { url: `data:text/javascript,${stub}`, shortCircuit: true };
        }
        if (specifier === "./data") {
          return {
            url:
              "data:text/javascript,export const openStore=async()=>({});"
              + "export const createPieceOpener=()=>async()=>({});",
            shortCircuit: true,
          };
        }
        if (specifier === "./api") {
          return {
            url: "data:text/javascript,export const loadAreaFeature=async()=>({});",
            shortCircuit: true,
          };
        }
        if (specifier === "./layers/blend") {
          const stub = "export const BLEND_TITLE='Blend';export const createBlendView=()=>null;";
          return { url: `data:text/javascript,${stub}`, shortCircuit: true };
        }
        if (specifier === "./layers/registry") {
          return { url: `data:text/javascript,${registryStub}`, shortCircuit: true };
        }
        if (specifier === "./ui/scene-column") {
          return {
            url: "data:text/javascript,export const mountSceneColumn=()=>({unmount(){}});",
            shortCircuit: true,
          };
        }
      }

      return next(specifier, context);
    },
  });

  const { mountScene } = await import("./view.ts");
  viewHooks.deregister();

  return mountScene;
}

async function enterOwnerPanel(
  context: { after(hook: () => void | Promise<void>): void },
  options: { chartsToken?: string; mountStore?: unknown; scene?: Scene } = {},
) {
  const window = new Window({ url: "https://example.test/a/?scene=test" });
  context.after(async () => {
    await exitActiveHarness();
    void window.happyDOM.abort();
  });

  const harness = createHarness();
  installBrowser(context, window);
  (globalThis as Record<string, unknown>).location = window.location;

  const previousHistory = (globalThis as Record<string, unknown>).history;
  (globalThis as Record<string, unknown>).history = window.history;
  context.after(() => {
    (globalThis as Record<string, unknown>).history = previousHistory;
  });

  const { act } = await import("react");
  const { createScenePanel: realCreate } = await import("./ui/scene-panel.tsx");
  const testState = harness as unknown as Record<string, unknown>;
  testState.useRealPanel = true;
  testState.realCreateScenePanel = realCreate;

  if (options.chartsToken !== undefined) testState.initialCharts = options.chartsToken;
  if (options.mountStore !== undefined) testState.mountStore = options.mountStore;

  const column = document.createElement("div");
  const timeBar = document.createElement("div");
  const dialog = makeIntegrationDialog();
  document.body.append(column, timeBar, dialog);

  const roots = harness.roots as unknown as Record<string, unknown>;
  roots.column = column;
  roots.timeBar = timeBar;
  roots.dialog = dialog;

  const urls: string[] = [];
  // Count pushes because happy-dom truncates forward entries on replaceState after Back.
  const pushedUrls: string[] = [];
  const originalPush = window.history.pushState.bind(window.history);
  window.history.pushState = (next: unknown, title: string, url: string) => {
    urls.push(url);
    pushedUrls.push(url);
    return (originalPush as (...pushArgs: [unknown, string, string]) => void)(next, title, url);
  };

  const originalReplace = window.history.replaceState.bind(window.history);
  window.history.replaceState = (next: unknown, title: string, url: string) => {
    urls.push(url);
    return (originalReplace as (...replaceArgs: [unknown, string, string]) => void)(
      next,
      title,
      url,
    );
  };

  window.addEventListener("popstate", () => {
    const tab = window.history.state?.panel ?? null;
    // Browser popstate arrives async, so routing waits past the committing act.
    queueMicrotask(() => harness.mode.showFullscreen(tab));
  });

  const scene = options.scene ?? makeIntegrationScene();
  await act(async () => {
    harness.mode.enter(scene, { time: null, entry: "replace" });
  });

  harness.data.resolve();
  harness.geometry.resolve(FEATURE);
  await settle();
  await act(async () => {});

  // Committed store actions reach the owner like the real mount's subscription does.
  const wired = (options.mountStore ?? harness.mountStore) as {
    getSnapshot(): { charts: unknown; display: unknown };
    subscribe(listener: () => void): () => void;
  };

  if (wired && typeof wired.subscribe === "function") {
    const { encodeSlice } = await import("./charts/state.ts");
    const { formatDisplayParams } = await import("./display-state.ts");
    let previousCharts = wired.getSnapshot().charts;
    let previousDisplay = wired.getSnapshot().display;
    wired.subscribe(() => {
      const snapshot = wired.getSnapshot() as {
        charts: Parameters<typeof encodeSlice>[0];
        display: Parameters<typeof formatDisplayParams>[0];
      };

      if (snapshot.charts !== previousCharts) {
        previousCharts = snapshot.charts;
        harness.onCharts?.(encodeSlice(snapshot.charts));
      }
      if (snapshot.display !== previousDisplay) {
        previousDisplay = snapshot.display;
        harness.onDisplay?.(formatDisplayParams(snapshot.display, scene.layers));
      }
    });
  }

  return { window, harness, dialog, column, act, urls, pushedUrls, store: wired };
}

async function dirtyOwnerEditor(setup: Awaited<ReturnType<typeof enterOwnerPanel>>, title: string) {
  const { window, dialog, act } = setup;
  const edit = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent === "Edit",
  )!;
  await act(async () => {
    edit.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  const input = dialog.querySelector('.chart-editor input[type="text"]') as HTMLInputElement;
  await act(async () => {
    input.focus();

    const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    native?.set?.call(input, title);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });

  return input;
}

async function openOversizedPendingClose(
  context: { after(hook: () => void): void },
  title: string,
) {
  const scene = makeChartableIntegrationScene();
  const oversized = await oversizedSlice(scene.layers);
  const { createSceneStore } = await import("./scene-store.ts");
  const { encodeSlice } = await import("./charts/state.ts");

  const store = createSceneStore(
    scene.layers,
    { layers: {}, off: new Set(), showAs: {}, outline: { ...DEFAULT_OUTLINE } },
    oversized,
  );
  const before = JSON.stringify(store.getSnapshot().charts);

  const huge = encodeSlice(oversized);
  const setup = await enterOwnerPanel(context, { chartsToken: huge, mountStore: store, scene });
  const { window, dialog, column, act } = setup;

  assert.equal(window.history.state, null);
  assert.equal(window.location.href.includes("charts="), false);

  const retainedUrl = window.location.href;

  const chartsTab = [...column.querySelectorAll("button")].find(
    (button) => button.textContent === "Charts",
  )!;
  await act(async () => {
    chartsTab.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  const expand = column.querySelector(".expand") as HTMLButtonElement;
  await act(async () => {
    expand.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.match(dialog.textContent ?? "", /too long to include these charts/);

  const input = await dirtyOwnerEditor(setup, title);
  const popped = waitForPopstate(window, "browser Back did not navigate");
  await act(async () => {
    window.history.back();
  });

  await popped;
  await act(async () => {});

  assert.deepEqual(window.history.state, { panel: "charts" });
  assert.ok(dialog.querySelector(".chart-confirm"));

  const save = [...dialog.querySelectorAll(".chart-confirm button")].find(
    (button) => button.textContent === "Save",
  ) as HTMLButtonElement;

  assert.ok(document.activeElement === save, "outer confirmation moves focus to its Save control");

  return { ...setup, store, before, input, save, retainedUrl };
}

async function oversizedSlice(layers: unknown) {
  const { defaultSlice, isValidSlice } = await import("./charts/state.ts");
  const seed = defaultSlice(layers as never[]);
  const first = seed.definitions[0];
  const definitions = Array.from({ length: 32 }, (_, index) => ({
    ...first,
    id: `oversized-${index}`,
    title: `Oversized ${String(index)} ${"T".repeat(100)}`.slice(0, 120),
  }));
  const slice = { version: 1 as const, definitions, mainChartId: "oversized-0" };

  assert.ok(isValidSlice(slice, layers as never[]));

  return slice;
}

function makeChartableIntegrationScene(): Scene {
  const scene = makeIntegrationScene();
  const layers = JSON.parse(JSON.stringify(scene.layers)) as unknown[];
  const rain = layers[0] as Record<string, unknown>;
  rain.time = {
    step: "P1M",
    values: ["2020-01-01", "2020-02-01"],
    end: "2020-03-01",
    method: "sum",
  };
  rain.area_series = {
    statistic: "mean",
    weights: "cell_area_inside_outline",
    values: [10, 12],
    valid_fraction: [1, 1],
  };

  const terrain = layers[1] as Record<string, unknown>;
  terrain.distribution = {
    statistic: "quantiles",
    weights: "cell_area_inside_outline",
    percent: 1,
    values: Array.from({ length: 101 }, (_, index) => index * 10),
    min: 0,
    max: 1000,
    mean: 500,
    valid_fraction: 0.9,
    reference_values: [],
  };

  return { ...scene, layers } as unknown as Scene;
}

async function waitForPopstate(window: Window, label: string) {
  await Promise.race([
    new Promise((resolve) => {
      window.addEventListener("popstate", () => resolve(null), { once: true });
    }),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(label)), 5 * 1000);
    }),
  ]);
}
