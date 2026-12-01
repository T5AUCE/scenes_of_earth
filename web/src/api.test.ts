import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BUILD_REQUEST_TIMEOUT_MS,
  getSceneStatus,
  isSceneId,
  loadAreaFeature,
  loadScene,
  searchAreas,
  searchUrl,
} from "./api.ts";
import { mergingStore } from "./merging-store.ts";
import type { AreaHit } from "./types.ts";

const REVISION_LOOKUP_TIMEOUT_MS = 15 * 1000; // REVISION_TIMEOUT_SECS in soe/sources.py.

test("a scene id is exactly 20 lowercase hex characters", () => {
  assert.ok(isSceneId("0123456789abcdef0123"));

  assert.ok(!isSceneId("0123456789abcdef012"));
  assert.ok(!isSceneId("0123456789abcdef01234"));
  assert.ok(!isSceneId("0123456789ABCDEF0123"));
  assert.ok(!isSceneId("0123456789abcdef012g"));
});

test("path tricks and empty values are not scene ids", () => {
  assert.ok(!isSceneId(""));
  assert.ok(!isSceneId("../../etc/passwd/xxxxx"));
  assert.ok(!isSceneId("0123456789abcdef0123\n"));
});

test("the build request waits longer than the backend revision lookup of 15 s", () => {
  assert.ok(BUILD_REQUEST_TIMEOUT_MS > REVISION_LOOKUP_TIMEOUT_MS);
});

test("the search URL encodes the query and the level alike", () => {
  assert.equal(searchUrl("Nairobi", ""), "/api/areas/search?q=Nairobi&limit=20");
  assert.equal(
    searchUrl("Côte d'Ivoire", "adm0"),
    "/api/areas/search?q=C%C3%B4te+d%27Ivoire&level=adm0&limit=20",
  );
  assert.equal(searchUrl("a", "x&y=1"), "/api/areas/search?q=a&level=x%26y%3D1&limit=20");
});

test("the search URL pages past the first page with an offset", () => {
  assert.equal(searchUrl("Brazil", "", 0), "/api/areas/search?q=Brazil&limit=20");
  assert.equal(
    searchUrl("Brazil", "adm2", 20),
    "/api/areas/search?q=Brazil&level=adm2&limit=20&offset=20",
  );
});

test("searchAreas returns the paged response behind the query", async (context) => {
  context.mock.method(globalThis, "fetch", async (url: string) => {
    assert.match(url, /offset=20/);
    return Response.json({ hits: [searchHit()], total: 42 });
  });

  const response = await searchAreas("Brazil", "adm2", 20);

  assert.equal(response.total, 42);
  assert.deepEqual(response.hits, [searchHit()]);
});

function searchHit(overrides: Partial<AreaHit> = {}): AreaHit {
  return {
    id: "ovt:CAMPINAS",
    name: "Campinas",
    name_local: null,
    level: "adm2",
    kind: null,
    iso3: "BRA",
    parent_name: "São Paulo",
    parent_name_local: null,
    bbox: [-47.2, -23, -46.9, -22.8],
    cells: 12,
    adm: 2,
    state_name: "São Paulo",
    country_name: "Brazil",
    match: "name",
    ...overrides,
  };
}

test("loadScene accepts format 0.9 and rejects format 0.8", async (context) => {
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://example.test/" },
  });
  context.after(() => {
    if (locationDescriptor) {
      Object.defineProperty(globalThis, "location", locationDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "location");
    }
  });

  const distributionValues = Array.from({ length: 101 }, (_, index) => index);
  const seriesWithFallback = {
    statistic: "mean",
    weights: "cell_area_inside_outline",
    values: [10.123456789012345, null, 0, -3.75],
    valid_fraction: [1, 0, 0.5, 0.7],
    fallback_fraction: [0.2, 0, 0, 0.1],
  };
  const seriesWithoutFallback = {
    statistic: "mean",
    weights: "cell_area_inside_outline",
    values: [1.5, 2.5],
    valid_fraction: [1, 1],
  };
  const fallbackSources = [
    {
      name: "ERA5 fallback",
      licence: "CC BY 4.0",
      attribution: "contains modified Copernicus information",
    },
  ];
  const distribution = {
    statistic: "quantiles",
    weights: "cell_area_inside_outline",
    percent: 1,
    values: distributionValues,
    min: 0,
    max: 100,
    mean: 50,
    valid_fraction: 0.9,
    reference_values: [{ id: "sea_level", value: 0 }],
  };
  const scene = {
    version: "1.0",
    area: { geometry_href: "area.geojson" },
    data: { href: "data.zarr" },
    credits: {
      lines: ["contains modified Copernicus information"],
      disclaimers: [],
      endorsement: "Scenes of Earth is not endorsed by the data providers.",
      terms_passthrough: "Reuse is subject to each source licence.",
    },
    layers: [
      {
        time: { values: ["2015-01-01", "2015-02-01", "2015-03-01", "2015-04-01"] },
        area_series: seriesWithFallback,
        fallback_sources: fallbackSources,
        tiles: { url: "../../terrain/v1/{z}/{x}/{y}.webp" },
      },
      { distribution, tiles: { url: "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp" } },
      { time: { values: ["2015-01-01", "2015-02-01"] }, area_series: seriesWithoutFallback },
      {
        time: null,
        style: {
          kind: "categorical",
          encodings: ["classes"],
          classes: [{ value: 10, label: "Tree cover", color: "#006400" }],
        },
      },
    ],
  };
  context.mock.method(globalThis, "fetch", async () => Response.json(scene));

  const loaded = await loadScene("/scenes/example/scene.json");

  assert.equal(loaded.version, "1.0");
  assert.equal(loaded.area.geometry_href, "https://example.test/scenes/example/area.geojson");
  assert.equal(loaded.data.href, "https://example.test/scenes/example/data.zarr");
  assert.equal(loaded.layers[0].tiles?.url, "https://example.test/terrain/v1/{z}/{x}/{y}.webp");
  assert.equal(loaded.layers[1].tiles?.url, "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp");
  assert.deepEqual(loaded.layers[0].area_series, seriesWithFallback);
  assert.deepEqual(loaded.layers[0].fallback_sources, fallbackSources);
  assert.deepEqual(loaded.credits.lines, ["contains modified Copernicus information"]);
  assert.deepEqual(loaded.layers[1].distribution, distribution);
  assert.deepEqual(loaded.layers[2].area_series, seriesWithoutFallback);

  assert.ok(!("fallback_fraction" in (loaded.layers[2].area_series ?? {})));
  assert.ok(!("fallback_sources" in loaded.layers[2]));
  assert.ok(!("area_series" in loaded.layers[1]));
  assert.ok(!("distribution" in loaded.layers[0]));
  assert.ok(!("area_series" in loaded.layers[3]));
  assert.ok(!("distribution" in loaded.layers[3]));
  assert.equal(loaded.credits.terms_passthrough, "Reuse is subject to each source licence.");

  scene.version = "0.8";

  await assert.rejects(loadScene("/scenes/example/scene.json"), /format 0\.8/);
});

test("a failed geometry fetch warns once with the request details", async (context) => {
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });

  await assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /Failed to fetch/);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.url, "/scenes/example/area.geojson");
  assert.equal(detail.phase, "area.geojson");
  assert.equal(typeof detail.elapsedMs, "number");
  assert.match(detail.error, /Failed to fetch/);
  assert.ok(!("status" in detail));
});

test("a failed status warns once with the HTTP status", async (context) => {
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: "boom" }, { status: 500 }),
  );

  await assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /boom/);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.url, "/scenes/example/area.geojson");
  assert.equal(detail.phase, "area.geojson");
  assert.equal(detail.status, 500);
  assert.match(detail.error, /boom/);
});

test("a missing area stays quiet without a warning", async (context) => {
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: "no such area" }, { status: 404 }),
  );

  await assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /no such area/);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

test("a pending build stays quiet without a warning", async (context) => {
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: "queued" }, { status: 503 }),
  );

  await assert.rejects(getSceneStatus("0123456789abcdef0123"), /queued/);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

test("a timed-out fetch warns with a timeout label", async (context) => {
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });

  await assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /timed out/);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.timeout, true);
  assert.match(detail.error, /TimeoutError/);
});

test("an unreadable body warns once without a status", async (context) => {
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () => new Response("not json", { status: 200 }));

  await assert.rejects(loadAreaFeature("/scenes/example/area.geojson"));

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.ok(!("status" in detail));
  assert.ok(!("timeout" in detail));
});

test("a failed covering zarr read warns once for the group", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});

  const store = mergingStore({
    async get() {
      return undefined;
    },
    async getRange() {
      throw new Error("connection reset");
    },
  });
  const asked = [0, 4].map((offset) =>
    store.getRange!("/a", { offset, length: 4 }).then(
      () => "ok",
      () => "failed",
    ),
  );
  context.mock.timers.tick(1);

  assert.deepEqual(await Promise.all(asked), ["failed", "failed"]);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.url, "/a");
  assert.equal(detail.phase, "zarr range");
  assert.equal(typeof detail.elapsedMs, "number");
  assert.match(detail.error, /connection reset/);
});

test("a cancelled zarr metadata read stays quiet", async (context) => {
  context.mock.method(console, "warn", () => {});

  const store = mergingStore({
    async get() {
      throw new DOMException("The operation was aborted.", "AbortError");
    },
    async getRange() {
      return undefined;
    },
  });

  await assert.rejects(store.get("/a"));

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

test("a cancelled covering zarr read stays quiet", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});

  const store = mergingStore({
    async get() {
      return undefined;
    },
    async getRange() {
      throw new DOMException("The operation was aborted.", "AbortError");
    },
  });
  const asked = [0, 4].map((offset) =>
    store.getRange!("/a", { offset, length: 4 }).then(
      () => "ok",
      () => "failed",
    ),
  );
  context.mock.timers.tick(1);

  assert.deepEqual(await Promise.all(asked), ["failed", "failed"]);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

test("a cancelled zarr suffix read stays quiet", async (context) => {
  context.mock.method(console, "warn", () => {});

  const store = mergingStore({
    async get() {
      return undefined;
    },
    async getRange() {
      throw new DOMException("The operation was aborted.", "AbortError");
    },
  });

  await assert.rejects(store.getRange!("/a", { suffixLength: 10 }));

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

interface WarnDetail {
  url: string;
  phase: string;
  elapsedMs: number;
  error: string;
  status?: number;
  timeout?: boolean;
}

interface WarnMock {
  mock: { callCount(): number; calls: { arguments: unknown[] }[] };
}
