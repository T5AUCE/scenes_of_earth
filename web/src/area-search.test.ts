import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Window } from "happy-dom";
import type { Map as MapLibreMap } from "maplibre-gl";

import type { AreaHit, Bbox } from "./types.ts";

const SEARCH_DEBOUNCE_MS = 300;

const rootUrl = new URL("./", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    // These text checks skip browser CSS because Node cannot load it.
    if (specifier.endsWith(".css")) {
      return { url: "data:text/javascript,export {};", shortCircuit: true };
    }
    if (
      context.parentURL?.startsWith(rootUrl)
      && specifier.startsWith(".")
      && !specifier.endsWith(".ts")
    ) {
      return next(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }

    return next(specifier, context);
  },
});
const { bindAreaSearch, createSearchControls } = await import("./area-search.ts").finally(() =>
  hooks.deregister(),
);

test("a pick draws the fetched outline without a bbox preview", async (context) => {
  const outline = gate();
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) return outline.promise;
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.equal(harness.sources.length, 0);

  outline.resolve(Response.json({ ...areaHit(), geometry: outlineA() }));
  await flush();

  assert.deepEqual(harness.sources.at(-1), outlineA());
});

test("a 180°-crossing pick draws only the shifted outline", async (context) => {
  const outline = gate();
  const crossing: Bbox = [175, -20, 195, -15];
  const harness = await searchWithHits(context, [areaHit({ bbox: crossing })], (url) => {
    if (url.startsWith("/api/areas/")) return outline.promise;
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.equal(harness.sources.length, 0);

  const fetched = {
    type: "Polygon",
    coordinates: [
      [
        [179, -19],
        [191, -19],
        [191, -16],
        [179, -16],
        [179, -19],
      ],
    ],
  };
  outline.resolve(Response.json({ ...areaHit({ bbox: crossing }), geometry: fetched }));
  await flush();

  assert.deepEqual(harness.sources.at(-1), {
    type: "Polygon",
    coordinates: [
      fetched.coordinates[0].map(([longitude, latitude]) => [longitude - 360, latitude]),
    ],
  });
});

test("a stale outline never overwrites a newer pick", async (context) => {
  const first = gate();
  const second = gate();
  const hits = [
    areaHit({ id: "ovt:FIRST", name: "First", bbox: [35, -1, 36, 1] }),
    areaHit({ id: "ovt:SECOND", name: "Second", bbox: [37, -1, 38, 1] }),
  ];

  const harness = await searchWithHits(context, hits, (url) => {
    if (url.includes("FIRST")) return first.promise;
    if (url.includes("SECOND")) return second.promise;
    return null;
  });

  await harness.pick(0);
  await harness.pick(1);
  await flush();

  assert.equal(harness.sources.length, 0);

  second.resolve(Response.json({ ...hits[1], geometry: outlineB() }));
  await flush();
  first.resolve(Response.json({ ...hits[0], geometry: outlineA() }));
  await flush();

  assert.deepEqual(harness.sources.at(-1), outlineB());
  assert.equal(harness.sources.length, 1);
});

test("a failed outline fetch keeps the bbox rectangle", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) return Promise.reject(new Error("offline"));
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.deepEqual(harness.sources.at(-1), {
    type: "Polygon",
    coordinates: [rectRing([35, -1, 36, 1])],
  });
});

test("a failed outline fetch shows an outline-unavailable notice", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) return Promise.reject(new Error("offline"));
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.equal(harness.notices.length, 1);
  assert.match(harness.notices[0], /outline unavailable/i);
  assert.equal(harness.chosenText(), "Currently selected - Nakuru (approximate outline)");
});

test("a stale failed outline fetch stays silent", async (context) => {
  const hits = [
    areaHit({ id: "ovt:FIRST", name: "First", bbox: [35, -1, 36, 1] }),
    areaHit({ id: "ovt:SECOND", name: "Second", bbox: [37, -1, 38, 1] }),
  ];
  const outline = gate();
  let rejectFirst!: (error: Error) => void;
  const firstFailure = new Promise<Response>((_resolve, reject) => {
    rejectFirst = reject;
  });

  const harness = await searchWithHits(context, hits, (url) => {
    if (url.includes("FIRST")) return firstFailure;
    if (url.includes("SECOND")) return outline.promise;
    return null;
  });

  await harness.pick(0);
  await harness.pick(1);
  await flush();

  outline.resolve(Response.json({ ...hits[1], geometry: outlineB() }));
  await flush();
  rejectFirst(new Error("offline"));
  await flush();

  assert.deepEqual(harness.sources.at(-1), outlineB());
  assert.equal(harness.sources.length, 1);
  assert.deepEqual(harness.notices, []);
  assert.equal(harness.chosenText(), "Currently selected - Second");
});

test("hiding keeps the geometry so showing draws it again", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) {
      return Promise.resolve(Response.json({ ...areaHit(), geometry: outlineA() }));
    }
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.equal(harness.hasOutline(), true);

  harness.hideOutline();

  assert.equal(harness.hasOutline(), false);

  harness.showOutline();

  assert.equal(harness.hasOutline(), true);
  assert.deepEqual(harness.sources.at(-1), outlineA());
});

test("a pending outline fetch stays hidden until it is shown", async (context) => {
  const outline = gate();
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) return outline.promise;
    return null;
  });

  await harness.pick(0);
  await flush();

  harness.hideOutline();
  outline.resolve(Response.json({ ...areaHit(), geometry: outlineA() }));
  await flush();

  assert.equal(harness.hasOutline(), false);

  harness.showOutline();
  await flush();

  assert.equal(harness.hasOutline(), true);
  assert.deepEqual(harness.sources.at(-1), outlineA());
});

test("clearing the search forgets the outline so showing stays empty", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) {
      return Promise.resolve(Response.json({ ...areaHit(), geometry: outlineA() }));
    }
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.equal(harness.hasOutline(), true);

  harness.clearSearch();
  await flush();

  assert.equal(harness.hasOutline(), false);

  harness.showOutline();

  assert.equal(harness.hasOutline(), false);
});

test("a pick made while hidden draws its outline", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) {
      return Promise.resolve(Response.json({ ...areaHit(), geometry: outlineA() }));
    }
    return null;
  });

  harness.hideOutline();
  await harness.pick(0);
  await flush();

  assert.equal(harness.hasOutline(), true);
});

test("a failed fetch while hidden keeps its notice until the outline is shown", async (context) => {
  const outline = gate();
  const harness = await searchWithHits(context, [areaHit()], (url) => {
    if (url.startsWith("/api/areas/")) return outline.promise;
    return null;
  });

  await harness.pick(0);
  harness.hideOutline();
  // A 404 is not retried, so the failure reaches the notice at once.
  outline.resolve(new Response("", { status: 404 }));
  await flush();

  assert.equal(harness.chosenText(), "Currently selected - Nakuru (approximate outline)");
  assert.deepEqual(harness.notices, []);
  assert.equal(harness.hasOutline(), false);

  harness.showOutline();

  assert.equal(harness.notices.length, 1);
  assert.equal(harness.hasOutline(), true);
});

test("the name toggle offers english and local after the level filter", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], () => null);
  const selects = [...document.querySelectorAll("select")];

  assert.equal(harness.toggle.tagName, "SELECT");
  assert.equal(harness.toggle.getAttribute("aria-label"), "Name language");
  assert.deepEqual(
    [...harness.toggle.options].map((option) => [option.value, option.textContent]),
    [
      ["english", "English"],
      ["local", "Local"],
    ],
  );
  assert.equal(harness.toggle.value, "english");
  assert.equal(selects[0]?.getAttribute("aria-label"), null);
  assert.equal(selects[1], harness.toggle);
});

test("search results show the local name when preferred", async (context) => {
  usePreferenceStorage(context, "local");
  const hits = [
    areaHit({
      name: "Norway",
      name_local: "Norge",
      parent_name: "Europe",
      parent_name_local: "Europa",
    }),
  ];
  const harness = await searchWithHits(context, hits, () => null);

  assert.deepEqual(await harness.showOptions(), ["Norge · Europa · ADM1"]);
});

test("search results fall back to english when the local name is missing", async (context) => {
  usePreferenceStorage(context, "local");
  const harness = await searchWithHits(context, [areaHit()], () => null);

  assert.deepEqual(await harness.showOptions(), ["Nakuru · Kenya · ADM1"]);
});

test("a pick shows the preferred name", async (context) => {
  usePreferenceStorage(context, "local");
  const hits = [areaHit({ name: "Norway", name_local: "Norge" })];
  const harness = await searchWithHits(context, hits, (url) => {
    if (url.startsWith("/api/areas/")) {
      return Promise.resolve(Response.json({ ...hits[0], geometry: outlineA() }));
    }
    return null;
  });

  await harness.pick(0);
  await flush();

  assert.equal(harness.chosenText(), "Currently selected - Norge");
});

test("the toggle stores the new language and refreshes shown names", async (context) => {
  const items = usePreferenceStorage(context, null);
  const hits = [
    areaHit({
      name: "Norway",
      name_local: "Norge",
      parent_name: "Europe",
      parent_name_local: "Europa",
    }),
  ];
  const harness = await searchWithHits(context, hits, () => null);

  assert.deepEqual(await harness.showOptions(), ["Norway · Europe · ADM1"]);

  harness.setPreference("local");

  assert.equal(items.get("soe.name-preference.v1"), "local");
  assert.deepEqual(harness.shownTexts(), ["Norge · Europa · ADM1"]);
});

test("changing language after typing keeps the edited query", async (context) => {
  usePreferenceStorage(context, null);
  const hits = [areaHit({ name: "Norway", name_local: "Norge" })];
  const harness = await searchWithHits(context, hits, (url) => {
    if (url.startsWith("/api/areas/")) {
      return Promise.resolve(Response.json({ ...hits[0], geometry: outlineA() }));
    }
    return null;
  });

  await harness.pick(0);
  await flush();

  harness.typeQuery("Sweden");
  harness.setPreference("local");

  assert.equal(harness.searchValue(), "Sweden");
  assert.equal(harness.chosenText(), "Currently selected - Norge");

  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.match(harness.searches.at(-1) ?? "", /Sweden/);
});

test("a blocked store keeps english results without throwing", async (context) => {
  usePreferenceStorage(context, null, true);
  const hits = [areaHit({ name: "Norway", name_local: "Norge" })];
  const harness = await searchWithHits(context, hits, () => null);

  assert.deepEqual(await harness.showOptions(), ["Norway · Kenya · ADM1"]);
});

test("the level picker lists real ADM levels by depth", async (context) => {
  await searchWithHits(context, [areaHit()], () => null);
  const level = document.querySelectorAll("select")[0];

  assert.ok(level);
  assert.deepEqual(
    [...level.options].map((option) => [option.value, option.textContent]),
    [
      ["", "Any Level"],
      ["adm0", "ADM0"],
      ["adm1", "ADM1"],
      ["adm2", "ADM2"],
      ["adm3", "ADM3"],
      ["city", "City"],
      ["urban", "Urban area"],
    ],
  );
});

test("the search sends the picked ADM level with a page limit", async (context) => {
  const harness = await searchWithHits(context, [areaHit()], () => null);

  harness.setLevel("adm2");
  harness.typeQuery("Brazil");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  const last = harness.searches.at(-1) ?? "";
  assert.match(last, /level=adm2/);
  assert.match(last, /limit=20/);
});

test("search results chain the name through its parents to the ADM level", async (context) => {
  const hits = [
    areaHit({
      name: "Campinas",
      level: "adm2",
      parent_name: "São Paulo",
      adm: 2,
      state_name: "São Paulo",
      country_name: "Brazil",
    }),
  ];
  const harness = await searchWithHits(context, hits, () => null);

  assert.deepEqual(await harness.showOptions(), ["Campinas · São Paulo · Brazil · ADM2"]);
});

test("search results skip missing or repeated chain parts", async (context) => {
  const hits = [
    areaHit({
      name: "Brazil",
      level: "adm0",
      parent_name: null,
      adm: 0,
      state_name: null,
      country_name: "Brazil",
    }),
  ];
  const harness = await searchWithHits(context, hits, () => null);

  assert.deepEqual(await harness.showOptions(), ["Brazil · ADM0"]);
});

test("search results label City and Urban area without an ADM number", async (context) => {
  const hits = [
    areaHit({ name: "Nairobi", level: "city", adm: null }),
    areaHit({
      name: "Ruhr",
      level: "urban",
      parent_name: "Germany",
      adm: null,
      country_name: "Germany",
    }),
  ];
  const harness = await searchWithHits(context, hits, () => null);

  assert.deepEqual(await harness.showOptions(), [
    "Nairobi · Kenya · City",
    "Ruhr · Germany · Urban area",
  ]);
});

test("a long list pages twenty at a time through Show more", async (context) => {
  const all = Array.from({ length: 45 }, (_, index) =>
    areaHit({ id: `ovt:HIT${index}`, name: `Hit ${index}` }),
  );
  const harness = await searchWithPagedHits(context, all, 45);

  const first = await harness.showOptions();

  assert.equal(first.length, 21);
  assert.equal(first.at(-1), "Show 20 more");

  harness.pressOption(20);
  await flush();

  const second = harness.shownTexts();

  assert.equal(second.length, 41);
  assert.equal(second[20], "Hit 20 · Kenya · ADM1");
  assert.equal(second.at(-1), "Show 20 more");
  assert.ok(harness.searches.at(-1)?.includes("offset=20"));

  harness.pressOption(40);
  await flush();

  const third = harness.shownTexts();

  assert.equal(third.length, 45);
  assert.equal(third.at(-1), "Hit 44 · Kenya · ADM1");
  assert.ok(!third.includes("Show 20 more"));
});

test("keyboard Enter on Show more loads the next page and keeps focus on it", async (context) => {
  const all = Array.from({ length: 45 }, (_, index) =>
    areaHit({ id: `ovt:HIT${index}`, name: `Hit ${index}` }),
  );
  const harness = await searchWithPagedHits(context, all, 45);

  await harness.showOptions();

  for (let press = 0; press < 21; press++) harness.pressKey("ArrowDown");

  assert.equal(harness.activeId(), "area-results-more");

  harness.pressKey("Enter");
  await flush();

  const shown = harness.shownTexts();

  assert.equal(shown.length, 41);
  assert.equal(shown.at(-1), "Show 20 more");
  assert.equal(harness.activeId(), "area-results-more");
});

test("a stale search never replaces a newer list", async (context) => {
  const slow = gate();
  const harness = await searchWithHits(
    context,
    [],
    () => null,
    (url: string) => {
      if (url.includes("Slow")) return slow.promise.then((response) => response.json());
      return { hits: [areaHit({ name: "Fast" })], total: 1 };
    },
  );

  harness.typeQuery("Slow");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();
  harness.typeQuery("Fast");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.deepEqual(harness.shownTexts(), ["Fast · Kenya · ADM1"]);

  slow.resolve(Response.json({ hits: [areaHit({ name: "Slow" })], total: 1 }));
  await flush();

  assert.deepEqual(harness.shownTexts(), ["Fast · Kenya · ADM1"]);
});

test("a stale page never appends after a newer search", async (context) => {
  const page = gate();
  const slowHits = Array.from({ length: 20 }, (_, index) =>
    areaHit({ id: `ovt:SLOW${index}`, name: `Slow ${index}` }),
  );
  const harness = await searchWithHits(
    context,
    [],
    () => null,
    (url: string) => {
      if (url.includes("offset")) return page.promise.then((response) => response.json());
      if (url.includes("Fast")) return { hits: [areaHit({ name: "Fast" })], total: 1 };
      return { hits: slowHits, total: 40 };
    },
  );

  harness.typeQuery("Slow");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.equal(harness.shownTexts().at(-1), "Show 20 more");

  harness.pressOption(20);
  harness.typeQuery("Fast");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.deepEqual(harness.shownTexts(), ["Fast · Kenya · ADM1"]);

  page.resolve(Response.json({ hits: slowHits, total: 40 }));
  await flush();

  assert.deepEqual(harness.shownTexts(), ["Fast · Kenya · ADM1"]);
});

test("a page arriving before the debounce fires never appends", async (context) => {
  const page = gate();
  const oldHits = Array.from({ length: 20 }, (_, index) =>
    areaHit({ id: `ovt:OLD${index}`, name: `Old ${index}` }),
  );
  const harness = await searchWithHits(
    context,
    [],
    () => null,
    (url: string) => {
      if (url.includes("offset")) return page.promise.then((response) => response.json());
      if (url.includes("New")) return { hits: [areaHit({ name: "New" })], total: 1 };
      return { hits: oldHits, total: 40 };
    },
  );

  harness.typeQuery("Old");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.equal(harness.shownTexts().at(-1), "Show 20 more");

  harness.pressOption(20);
  harness.typeQuery("New");

  page.resolve(Response.json({ hits: oldHits, total: 40 }));
  await flush();

  assert.deepEqual(harness.shownTexts(), []);

  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.deepEqual(harness.shownTexts(), ["New · Kenya · ADM1"]);
});

test("a failed page keeps the loaded hits and offers a retry", async (context) => {
  let failPages = true;
  const all = Array.from({ length: 45 }, (_, index) =>
    areaHit({ id: `ovt:HIT${index}`, name: `Hit ${index}` }),
  );
  const harness = await searchWithHits(
    context,
    [],
    () => null,
    (url: string) => {
      if (url.includes("offset") && failPages) return Promise.reject(new Error("offline"));

      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset") ?? 0);

      return { hits: all.slice(offset, offset + 20), total: 45 };
    },
  );

  harness.typeQuery("Old");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  harness.pressOption(20);
  await flush();

  const shown = harness.shownTexts();

  assert.equal(shown.length, 21);
  assert.equal(shown[0], "Hit 0 · Kenya · ADM1");
  assert.equal(shown.at(-1), "Show 20 more (load failed, try again)");
  assert.equal(harness.activeId(), null);

  failPages = false;
  harness.pressOption(20);
  await flush();

  const retried = harness.shownTexts();

  assert.equal(retried.length, 41);
  assert.equal(retried[20], "Hit 20 · Kenya · ADM1");
  assert.equal(retried.at(-1), "Show 20 more");
});

test("a stale page failure never touches a newer list", async (context) => {
  let rejectPage!: (error: Error) => void;
  const pageFailure = new Promise<unknown>((_resolve, reject) => {
    rejectPage = reject;
  });
  const oldHits = Array.from({ length: 20 }, (_, index) =>
    areaHit({ id: `ovt:OLD${index}`, name: `Old ${index}` }),
  );
  const harness = await searchWithHits(
    context,
    [],
    () => null,
    (url: string) => {
      if (url.includes("offset")) return pageFailure;
      if (url.includes("New")) return { hits: [areaHit({ name: "New" })], total: 1 };
      return { hits: oldHits, total: 40 };
    },
  );

  harness.typeQuery("Old");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.equal(harness.shownTexts().at(-1), "Show 20 more");

  harness.pressOption(20);
  harness.typeQuery("New");
  context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
  await flush();

  assert.deepEqual(harness.shownTexts(), ["New · Kenya · ADM1"]);

  rejectPage(new Error("offline"));
  await flush();

  assert.deepEqual(harness.shownTexts(), ["New · Kenya · ADM1"]);
});

test("paging stops at two hundred hits", async (context) => {
  const all = Array.from({ length: 1000 }, (_, index) =>
    areaHit({ id: `ovt:HIT${index}`, name: `Hit ${index}` }),
  );
  const harness = await searchWithPagedHits(context, all, 1000);

  await harness.showOptions();

  for (let page = 1; page < 10; page++) {
    harness.pressOption(harness.shownTexts().length - 1);
    await flush();
  }

  const shown = harness.shownTexts();

  assert.equal(shown.length, 200);
  assert.ok(!shown.includes("Show 20 more"));
  assert.equal(harness.searches.length, 10);
  assert.ok(harness.searches.at(-1)?.includes("offset=180"));
});

async function searchWithPagedHits(context: TestContext, all: AreaHit[], total: number) {
  return searchWithHits(
    context,
    [],
    () => null,
    (url: string) => {
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset") ?? 0);

      return { hits: all.slice(offset, offset + 20), total };
    },
  );
}

function usePreferenceStorage(context: TestContext, initial: string | null, failing = false) {
  const items = new Map<string, string>();
  if (initial !== null) items.set("soe.name-preference.v1", initial);

  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const blocked = () => {
    throw new Error("blocked");
  };
  Object.assign(globalThis, {
    localStorage: failing
      ? { getItem: blocked, setItem: blocked, removeItem: blocked }
      : {
          getItem: (key: string) => items.get(key) ?? null,
          setItem: (key: string, value: string) => items.set(key, value),
          removeItem: (key: string) => items.delete(key),
        },
  });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  return items;
}

function gate(): { promise: Promise<Response>; resolve(response: Response): void } {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

async function searchWithHits(
  context: TestContext,
  hits: AreaHit[],
  areaResponse: (url: string) => Promise<Response> | null,
  searchImpl: (url: string) => unknown = () => ({ hits, total: hits.length }),
): Promise<{
  sources: unknown[];
  notices: string[];
  chosenText(): string | null;
  pick(index: number): Promise<void>;
  pressOption(index: number): void;
  pressKey(key: string): void;
  activeId(): string | null;
  setLevel(value: string): void;
  hasOutline(): boolean;
  hideOutline(): void;
  showOutline(): void;
  clearSearch(): void;
  toggle: HTMLSelectElement;
  setPreference(value: string): void;
  showOptions(): Promise<(string | null)[]>;
  shownTexts(): (string | null)[];
  searches: string[];
  typeQuery(text: string): void;
  searchValue(): string | null;
}> {
  const window = new Window();
  context.after(() => window.happyDOM.abort());
  installBrowser(context, window);
  stubOutlineStyle(context);
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.startsWith("/api/areas/search?")) {
      searched.push(url);
      return Response.json(await searchImpl(url));
    }

    const pending = areaResponse(url);
    if (pending) return pending;

    assert.fail(`Unexpected request: ${url}`);
  });

  const sources: unknown[] = [];
  const outlineLayers = new Set<string>();
  const searched: string[] = [];
  const map = {
    fitBounds() {},
    getLayer(id: string) {
      return outlineLayers.has(id) ? {} : undefined;
    },
    getSource(id: string) {
      return outlineLayers.has(id) ? {} : undefined;
    },
    addSource(id: string, source: { data: unknown }) {
      sources.push(source.data);
      outlineLayers.add(id);
    },
    addLayer(spec: { id: string }) {
      outlineLayers.add(spec.id);
    },
    removeLayer(id: string) {
      outlineLayers.delete(id);
    },
    removeSource(id: string) {
      outlineLayers.delete(id);
    },
  } as unknown as MapLibreMap;

  const root = document.createElement("div");
  document.body.append(root);

  const { search, level, results, namePreference } = createSearchControls(root);
  const chosen = document.createElement("div");
  root.append(chosen);

  const notices: string[] = [];
  const controls = bindAreaSearch(
    { search, level, results, chosen, namePreference },
    map,
    () => {},
    () => {},
    (text) => {
      notices.push(text);
    },
  );

  context.mock.timers.enable({ apis: ["setTimeout"] });

  const triggerSearch = async () => {
    typeQuery("Nakuru");
    context.mock.timers.tick(SEARCH_DEBOUNCE_MS);
    await flush();
  };

  const queryOptions = () => [...document.querySelectorAll("[role=option]")];

  const typeQuery = (text: string) => {
    const box = document.querySelector<HTMLInputElement>("[role=combobox]");

    assert.ok(box);

    box.value = text;
    box.dispatchEvent(new window.Event("input"));
  };

  const searchValue = () =>
    document.querySelector<HTMLInputElement>("[role=combobox]")?.value ?? null;

  const pick = async (index: number) => {
    await triggerSearch();
    pressOption(index);
    await flush();
  };

  const pressOption = (index: number) => {
    const options = queryOptions();

    assert.ok(options[index]);

    options[index].dispatchEvent(
      new window.Event("mousedown", { bubbles: true, cancelable: true }),
    );
  };

  const pressKey = (key: string) => {
    const box = document.querySelector<HTMLInputElement>("[role=combobox]");

    assert.ok(box);

    box.dispatchEvent(
      new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  };

  const activeId = () =>
    document
      .querySelector<HTMLInputElement>("[role=combobox]")
      ?.getAttribute("aria-activedescendant") ?? null;

  const setLevel = (value: string) => {
    const selects = document.querySelectorAll("select");
    const level = selects[0];

    assert.ok(level);

    level.value = value;
    const view = level.ownerDocument.defaultView!;
    level.dispatchEvent(new view.Event("change"));
  };

  const clearSearch = () => {
    const box = document.querySelector<HTMLInputElement>("[role=combobox]");

    assert.ok(box);

    box.value = "";
    box.dispatchEvent(new window.Event("input"));
  };

  return {
    sources,
    notices,
    chosenText: () => chosen.textContent,
    pick,
    pressOption,
    pressKey,
    activeId,
    setLevel,
    hasOutline: () => outlineLayers.has("soe-picked-area"),
    hideOutline: () => controls.hideOutline(),
    showOutline: () => controls.showOutline(),
    clearSearch,
    toggle: namePreference,
    setPreference: (value: string) => {
      namePreference.value = value;
      const view = namePreference.ownerDocument.defaultView!;
      namePreference.dispatchEvent(new view.Event("change"));
    },
    showOptions: async () => {
      await triggerSearch();
      return queryOptions().map((item) => item.textContent);
    },
    shownTexts: () => queryOptions().map((item) => item.textContent),
    searches: searched,
    typeQuery,
    searchValue,
  };
}

function outlineA(): { type: string; coordinates: number[][][] } {
  return {
    type: "Polygon",
    coordinates: [
      [
        [34.9, -1.1],
        [36.1, -1.1],
        [36.1, 1.1],
        [34.9, 1.1],
        [34.9, -1.1],
      ],
    ],
  };
}

function outlineB(): { type: string; coordinates: number[][][] } {
  return {
    type: "Polygon",
    coordinates: [
      [
        [36.9, -1.1],
        [38.1, -1.1],
        [38.1, 1.1],
        [36.9, 1.1],
        [36.9, -1.1],
      ],
    ],
  };
}

function rectRing([west, south, east, north]: Bbox): number[][] {
  return [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ];
}

async function flush(turns = 3): Promise<void> {
  for (let index = 0; index < turns; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function areaHit(overrides: Partial<AreaHit> = {}): AreaHit {
  return {
    id: "ovt:NAKURU",
    name: "Nakuru",
    name_local: null,
    level: "adm1",
    kind: null,
    iso3: "KEN",
    parent_name: "Kenya",
    parent_name_local: null,
    bbox: [35, -1, 36, 1],
    cells: 1,
    adm: 1,
    state_name: null,
    country_name: null,
    match: "name",
    ...overrides,
  };
}

function installBrowser(context: TestContext, window: Window): void {
  // Happy DOM has option elements but does not implement the browser's Option constructor.
  const globals = { document: window.document, location: window.location, Option: createOption };

  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}

function createOption(text: string, value: string): HTMLOptionElement {
  const option = document.createElement("option");
  option.textContent = text;
  option.value = value;

  return option;
}

function stubOutlineStyle(context: TestContext): void {
  const previous = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
  (globalThis as { getComputedStyle: unknown }).getComputedStyle = () => ({
    getPropertyValue: () => "",
  });
  context.after(() => {
    if (previous) {
      (globalThis as { getComputedStyle: unknown }).getComputedStyle = previous;
    } else {
      delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    }
  });
}
