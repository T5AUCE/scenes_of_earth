import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BUILD_REQUEST_TIMEOUT_MS,
  getArea,
  getSceneStatus,
  isSceneId,
  loadAreaFeature,
  loadScene,
  postScene,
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

test("loadScene reads the 2.0 manifest, resolves piece hrefs and rejects format 1.0", async (context) => {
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
    version: "2.0",
    area: { geometry_href: "../pieces/area1/area.geojson" },
    data: { format: "zarr" },
    credits: {
      lines: ["contains modified Copernicus information"],
      disclaimers: [],
      endorsement: "Scenes of Earth is not endorsed by the data providers.",
      terms_passthrough: "Reuse is subject to each source licence.",
    },
    layers: [
      {
        data: { href: "../pieces/grid1/data.zarr" },
        time: {
          values: ["2015-01-01", "2015-02-01", "2015-03-01", "2015-04-01"],
          chunks: [
            { href: "../pieces/chunk2014/data.zarr", first: 0, count: 2, offset: 10 },
            { href: "../pieces/chunk2015/data.zarr", first: 2, count: 2, offset: 0 },
          ],
        },
        area_series: seriesWithFallback,
        fallback_sources: fallbackSources,
        tiles: { url: "../../terrain/v1/{z}/{x}/{y}.webp" },
      },
      {
        data: { href: "../pieces/terrain1/data.zarr" },
        distribution,
        tiles: { url: "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp" },
      },
      {
        data: { href: "../pieces/grid2/data.zarr" },
        time: { values: ["2015-01-01", "2015-02-01"], chunks: [] },
        area_series: seriesWithoutFallback,
      },
      {
        data: { href: "../pieces/cover1/data.zarr" },
        time: null,
        style: {
          kind: "categorical",
          encodings: ["classes"],
          classes: [{ value: 10, label: "Tree cover", color: "#006400" }],
        },
      },
    ],
  };
  const fetched = context.mock.method(globalThis, "fetch", async () => Response.json(scene));

  const loaded = await loadScene("/scenes/example/scene.json");

  assert.equal(
    fetched.mock.calls[0].arguments[0],
    "https://example.test/scenes/example/scene.json",
  );
  assert.equal(loaded.version, "2.0");
  assert.equal(loaded.area.geometry_href, "https://example.test/scenes/pieces/area1/area.geojson");
  assert.equal(loaded.layers[0].data.href, "https://example.test/scenes/pieces/grid1/data.zarr");
  assert.deepEqual(
    loaded.layers[0].time?.chunks?.map((chunk) => chunk.href),
    [
      "https://example.test/scenes/pieces/chunk2014/data.zarr",
      "https://example.test/scenes/pieces/chunk2015/data.zarr",
    ],
  );
  assert.equal(loaded.layers[3].data.href, "https://example.test/scenes/pieces/cover1/data.zarr");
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

  scene.version = "1.0";

  await assert.rejects(loadScene("/scenes/example/scene.json"), /format 1\.0/);
});

test("a failed geometry fetch warns once after three attempts with the request details", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  const fetched = context.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });

  const rejected = assert.rejects(
    loadAreaFeature("/scenes/example/area.geojson"),
    /Failed to fetch/,
  );
  await flushRetryDelays(context, 2);
  await rejected;

  assert.equal(fetched.mock.callCount(), 3);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.url, "/scenes/example/area.geojson");
  assert.equal(detail.phase, "area.geojson");
  assert.equal(typeof detail.elapsedMs, "number");
  assert.match(detail.error, /Failed to fetch/);
  assert.equal(detail.attempts, 3);
  assert.ok(!("status" in detail));
});

test("a failed fetch notes that no headers arrived", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });

  const rejected = assert.rejects(
    loadAreaFeature("/scenes/example/area.geojson"),
    /Failed to fetch/,
  );
  await flushRetryDelays(context, 2);
  await rejected;

  const warned = console.warn as unknown as WarnMock;
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.headers, "no headers yet");
  assert.ok(!("headersMs" in detail));
});

test("a failed body read notes the headers time", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  context.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => {
      throw new TypeError("Failed to fetch");
    },
  }));

  const rejected = assert.rejects(
    loadAreaFeature("/scenes/example/area.geojson"),
    /Failed to fetch/,
  );
  await flushRetryDelays(context, 2);
  await rejected;

  const warned = console.warn as unknown as WarnMock;
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(typeof detail.headersMs, "number");
  assert.ok(!("headers" in detail));
});

test("the read deadline restarts after response headers arrive", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  const signals: AbortSignal[] = [];
  const fetched = context.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      assert.ok(signal);
      signals.push(signal);

      await delayWithAbort(9 * 1000, signal);

      return {
        ok: true,
        json: async () => {
          await delayWithAbort(9 * 1000, signal);

          return { type: "Feature" };
        },
      };
    },
  );

  const loaded = loadAreaFeature("/scenes/example/area.geojson");

  context.mock.timers.tick(9 * 1000);
  await flush();
  context.mock.timers.tick(9 * 1000);
  await flush();

  assert.deepEqual(await loaded, { type: "Feature" });
  assert.equal(fetched.mock.callCount(), 1);
  assert.equal(signals[0].aborted, false);

  context.mock.timers.tick(30 * 1000);
  await flush();

  assert.equal(signals[0].aborted, false);
  assert.equal(fetched.mock.callCount(), 1);
});

for (const phase of ["headers", "body"] as const) {
  test(`the real deadline aborts three attempts stalled during ${phase}`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    context.mock.method(console, "warn", () => {});
    const signals: AbortSignal[] = [];
    let bodyReads = 0;
    const fetched = context.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        assert.ok(signal);
        signals.push(signal);

        const stalled = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        if (phase === "headers") return stalled;

        await delayWithAbort(9 * 1000, signal);

        return {
          ok: true,
          json: () => {
            bodyReads += 1;

            return stalled;
          },
        };
      },
    );

    const rejected = assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), {
      name: "TimeoutError",
    });

    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(fetched.mock.callCount(), attempt);
      const signal = signals[attempt - 1];

      if (phase === "body") {
        context.mock.timers.tick(9 * 1000);
        await flush();
      }

      assert.equal(bodyReads, phase === "body" ? attempt : 0);
      context.mock.timers.tick(10 * 1000 - 1);
      await flush();

      assert.equal(signal.aborted, false);
      assert.equal(fetched.mock.callCount(), attempt);

      context.mock.timers.tick(1);
      await flush();

      assert.equal(signal.aborted, true);
      assert.equal(signal.reason.name, "TimeoutError");
      assert.equal(fetched.mock.callCount(), attempt);

      if (attempt < 3) await flushRetryDelays(context, 1);
    }

    await rejected;
    context.mock.timers.tick(30 * 1000);
    await flush();

    assert.equal(fetched.mock.callCount(), 3);
    assert.equal(new Set(signals).size, 3);
    const warned = console.warn as unknown as WarnMock;

    assert.equal(warned.mock.callCount(), 1);
    const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

    assert.equal(detail.attempts, 3);
    assert.equal(detail.timeout, true);
  });
}

function delayWithAbort(ms: number, signal: AbortSignal | null | undefined) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation timed out.", "TimeoutError"));

      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation timed out.", "TimeoutError"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

test("a failed read retries and then succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const fetched = context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    if (calls === 1) throw new TypeError("Failed to fetch");

    return Response.json({ type: "Feature" });
  });

  const loaded = loadAreaFeature("/scenes/example/area.geojson");
  await flushRetryDelays(context, 1);

  assert.deepEqual(await loaded, { type: "Feature" });
  assert.equal(fetched.mock.callCount(), 2);
});

test("a failed body read retries and then succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    if (calls > 1) return Response.json({ type: "Feature" });

    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("Failed to fetch"));
      },
    });

    return new Response(body);
  });

  const loaded = loadAreaFeature("/scenes/example/area.geojson");
  await flushRetryDelays(context, 1);

  assert.deepEqual(await loaded, { type: "Feature" });
  assert.equal(calls, 2);
});

test("a failed status warns once after three attempts with the HTTP status", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  const fetched = context.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: "boom" }, { status: 500 }),
  );

  const rejected = assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /boom/);
  await flushRetryDelays(context, 2);
  await rejected;

  assert.equal(fetched.mock.callCount(), 3);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.url, "/scenes/example/area.geojson");
  assert.equal(detail.phase, "area.geojson");
  assert.equal(detail.status, 500);
  assert.equal(detail.attempts, 3);
  assert.match(detail.error, /boom/);
});

test("a failed area preview retries and then succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const fetched = context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    if (calls === 1) return Response.json({ detail: "offline" }, { status: 500 });

    return Response.json({ id: "ovt:NAKURU", geometry: null });
  });

  const loaded = getArea("ovt:NAKURU");
  await flushRetryDelays(context, 1);

  assert.equal((await loaded).id, "ovt:NAKURU");
  assert.equal(fetched.mock.callCount(), 2);
});

test("a failed build submission is not retried", async (context) => {
  context.mock.method(console, "warn", () => {});
  const fetched = context.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });

  await assert.rejects(
    postScene({ area: { type: "boundary", id: "FRA" }, layers: ["rain"] }),
    /Failed to fetch/,
  );

  assert.equal(fetched.mock.callCount(), 1);
});

test("a missing area stays quiet without a warning", async (context) => {
  context.mock.method(console, "warn", () => {});
  const fetched = context.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: "no such area" }, { status: 404 }),
  );

  await assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /no such area/);

  assert.equal(fetched.mock.callCount(), 1);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

test("a pending build stays quiet without a warning", async (context) => {
  context.mock.method(console, "warn", () => {});
  const fetched = context.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: "queued" }, { status: 503 }),
  );

  await assert.rejects(getSceneStatus("0123456789abcdef0123"), /queued/);

  assert.equal(fetched.mock.callCount(), 1);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
});

test("a timed-out fetch retries, then warns once with a timeout label", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  const fetched = context.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });

  const rejected = assert.rejects(loadAreaFeature("/scenes/example/area.geojson"), /timed out/);
  await flushRetryDelays(context, 2);
  await rejected;

  assert.equal(fetched.mock.callCount(), 3);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.timeout, true);
  assert.equal(detail.attempts, 3);
  assert.match(detail.error, /TimeoutError/);
});

test("a timed-out fetch retries and then succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const fetched = context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    if (calls === 1) throw new DOMException("The operation timed out.", "TimeoutError");

    return Response.json({ type: "Feature" });
  });

  const loaded = loadAreaFeature("/scenes/example/area.geojson");
  await flushRetryDelays(context, 1);

  assert.deepEqual(await loaded, { type: "Feature" });
  assert.equal(fetched.mock.callCount(), 2);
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

test("a failed zarr read names the piece it came from", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});

  const store = mergingStore(
    {
      async get() {
        return undefined;
      },
      async getRange() {
        throw new Error("connection reset");
      },
    },
    undefined,
    "https://example.test/pieces/p1/data.zarr",
  );
  const asked = store.getRange!("/a", { offset: 0, length: 4 }).catch(() => "failed");
  context.mock.timers.tick(1);
  await asked;

  const detail = (console.warn as unknown as WarnMock).mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.url, "https://example.test/pieces/p1/data.zarr/a");
});

test("a 500 zarr read retries and then succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const store = mergingStore({
    async get() {
      calls += 1;
      if (calls === 1) throw new Error("Unexpected response status 500 Internal Server Error");

      return Uint8Array.from([1, 2]);
    },
    async getRange() {
      return undefined;
    },
  });

  const read = store.get("/a");
  await flushRetryDelays(context, 1);

  assert.deepEqual([...(await read)!], [1, 2]);
  assert.equal(calls, 2);
});

test("a 503 zarr read is not retried", async (context) => {
  context.mock.method(console, "warn", () => {});
  let calls = 0;
  const store = mergingStore({
    async get() {
      calls += 1;
      throw new Error("Unexpected response status 503 Service Unavailable");
    },
    async getRange() {
      return undefined;
    },
  });

  await assert.rejects(store.get("/a"), /503/);

  assert.equal(calls, 1);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 1);
  const detail = warned.mock.calls[0].arguments[1] as WarnDetail;

  assert.equal(detail.attempts, 1);
  assert.equal(detail.status, 503);
});

test("an abort during the retry delay stops a zarr read at once", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "warn", () => {});
  const controller = new AbortController();
  let calls = 0;
  const store = mergingStore({
    async get() {
      return undefined;
    },
    async getRange() {
      calls += 1;
      throw new TypeError("Failed to fetch");
    },
  });

  const read = store.getRange!("/a", { offset: 0, length: 4 }, { signal: controller.signal });
  context.mock.timers.tick(1);
  await flush();
  controller.abort();

  await assert.rejects(read, (error) => (error as Error).name === "AbortError");

  assert.equal(calls, 1);

  const warned = console.warn as unknown as WarnMock;

  assert.equal(warned.mock.callCount(), 0);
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

interface RetryClock {
  mock: { timers: { tick(milliseconds: number): void } };
}

async function flushRetryDelays(context: RetryClock, count: number) {
  for (let index = 0; index < count; index++) {
    await flush();
    context.mock.timers.tick(5000);
  }

  await flush();
}

async function flush(turns = 3): Promise<void> {
  for (let index = 0; index < turns; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

interface WarnDetail {
  url: string;
  phase: string;
  elapsedMs: number;
  error: string;
  attempts: number;
  status?: number;
  timeout?: boolean;
  headersMs?: number;
  headers?: string;
}

interface WarnMock {
  mock: { callCount(): number; calls: { arguments: unknown[] }[] };
}
