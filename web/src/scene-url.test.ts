import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CHARTS_PARAM,
  chartsTokenFor,
  requestBody,
  requestUrl,
  routeFor,
  sameTarget,
  sceneUrl,
  targetOf,
  targetUrl,
  timeForPrefix,
  withChartsToken,
} from "./scene-url.ts";
import { formatTime } from "./timeline.ts";
import type { Scene } from "./types.ts";

const id = "0123456789abcdef0123";

test("a link keeps the date to the finest step's precision", () => {
  const linkTo = (time: string, steps: string[]) => sceneUrl(id, formatTime(time, steps));

  assert.equal(linkTo("2026-03-01", ["P1M"]), `?scene=${id}&t=2026-03`);
  assert.equal(linkTo("2026-03-17", ["P1M", "P16D"]), `?scene=${id}&t=2026-03-17`);
  assert.equal(linkTo("2025-01-01", ["P5Y"]), `?scene=${id}&t=2025`);
  assert.equal(sceneUrl(id, null), `?scene=${id}`);
});

test("an address without a scene is the world view", () => {
  assert.deepEqual(routeFor("", null), { kind: "world" });
  assert.deepEqual(routeFor("?t=2026-03", null), { kind: "world" });
});

test("a scene link reads the time and ignores a malformed one", () => {
  assert.deepEqual(routeFor(`?scene=${id}&t=2026-03`, null), {
    kind: "scene",
    target: { kind: "id", id },
    time: "2026-03",
    panel: null,
    display: {
      pal: "",
      range: "",
      off: "",
      as: "",
      ink: "",
      dens: "",
      units: "",
      outline: "",
      markers: "",
      charts: "",
    },
  });

  const timeOf = (label: string) =>
    (routeFor(`?scene=${id}&t=${label}`, null) as { time: string | null }).time;

  assert.equal(timeOf("2026"), "2026");
  assert.equal(timeOf("2026-03-17"), "2026-03-17");
  assert.equal(timeOf("2026-13"), null);
  assert.equal(timeOf("soon"), null);
});

test("the full view is open, on its tab, only when the history entry says so", () => {
  const open = routeFor(`?scene=${id}`, { panel: "credits" });
  const closed = routeFor(`?scene=${id}`, {});

  assert.equal((open as { panel: string | null }).panel, "credits");
  assert.equal((closed as { panel: string | null }).panel, null);
});

test("a month selects the first step that starts in it", () => {
  const sixteenDay = ["2020-01-01", "2020-01-17", "2020-02-02"];

  assert.equal(timeForPrefix(sixteenDay, "2020-01"), "2020-01-01");
  assert.equal(timeForPrefix(sixteenDay, "2020-02"), "2020-02-02");
  assert.equal(timeForPrefix(sixteenDay, "2020-03"), undefined);
});

test("a year link selects the first step in that year", () => {
  const steps = ["2019-12-01", "2020-01-01", "2020-02-01"];

  assert.equal(timeForPrefix(steps, "2020"), "2020-01-01");
});

test("display params round trip through the address", () => {
  const params = "&pal=chirps_monthly:batlow&range=chirps_monthly:0:250&off=terrain.contours";
  const url = sceneUrl(id, "2019-03", params);
  const route = routeFor(url, null) as { display: unknown };

  assert.equal(url, `?scene=${id}&t=2019-03${params}`);
  assert.deepEqual(route.display, {
    pal: "chirps_monthly:batlow",
    range: "chirps_monthly:0:250",
    off: "terrain.contours",
    as: "",
    ink: "",
    dens: "",
    units: "",
    outline: "",
    markers: "",
    charts: "",
  });
});

test("the as param round trips through the address", () => {
  const url = sceneUrl(id, null, "&as=chirps_monthly:dots,blend:colour");
  const route = routeFor(url, null) as { display: { as: string } };
  const plain = routeFor(`?scene=${id}`, null) as { display: { as: string } };

  assert.equal(url, `?scene=${id}&as=chirps_monthly:dots,blend:colour`);
  assert.equal(route.display.as, "chirps_monthly:dots,blend:colour");
  assert.equal(plain.display.as, "");
});

test("the ink param round trips through the address", () => {
  const url = sceneUrl(id, null, "&ink=chirps_monthly:deep-red,era5land_temperature:1a2b3c");
  const route = routeFor(url, null) as { display: { ink: string } };
  const repeated = routeFor(`?scene=${id}&ink=a:white&ink=b:black`, null) as typeof route;

  assert.equal(route.display.ink, "chirps_monthly:deep-red,era5land_temperature:1a2b3c");
  assert.equal(repeated.display.ink, "a:white,b:black");
  assert.ok(!url.includes("%"));
});

test("colons and commas are not percent encoded", () => {
  const url = sceneUrl(id, null, "&pal=a:b,c:custom-1a2b3c-88cc44&off=terrain.contours");

  assert.ok(!url.includes("%"));
});

test("the units param round trips through the address", () => {
  const url = sceneUrl(id, null, "&units=chirps_monthly:in/month,era5land_temperature:°F");
  const route = routeFor(url, null) as { display: { units: string } };

  assert.equal(route.display.units, "chirps_monthly:in/month,era5land_temperature:°F");
});

test("the outline param round trips through the address", () => {
  const url = sceneUrl(id, null, "&outline=off:navy:2");
  const route = routeFor(url, null) as { display: { outline: string } };
  const repeated = routeFor(
    `?scene=${id}&outline=on:graphite:1&outline=off:black:2`,
    null,
  ) as typeof route;

  assert.equal(route.display.outline, "off:navy:2");
  assert.equal(repeated.display.outline, "on:graphite:1,off:black:2");
  assert.ok(!url.includes("%"));
});

test("repeated display parameters are joined in order", () => {
  const route = routeFor(
    `?scene=${id}&pal=a:x&pal=b:y&off=u&as=temp:colour&as=temp:isolines,rain:colour`,
    null,
  ) as { display: { pal: string; off: string; as: string } };

  assert.equal(route.display.pal, "a:x,b:y");
  assert.equal(route.display.off, "u");
  assert.equal(route.display.as, "temp:colour,temp:isolines,rain:colour");
});

test("a link without display params is unchanged", () => {
  assert.equal(sceneUrl(id, "2019-03"), `?scene=${id}&t=2019-03`);
  assert.equal(sceneUrl(id, null, ""), `?scene=${id}`);
});

test("the chart token stays optional for old fixture callers", () => {
  const bare = routeFor(`?scene=${id}`, null) as { display: { charts?: string } };

  assert.equal(bare.display.charts, "");
  assert.equal(chartsTokenFor(`?scene=${id}`), null);
  assert.equal(CHARTS_PARAM, "charts");
});

test("a chart token round trips without touching display params", () => {
  const token = "eyJ2ZXJzaW9uIjoxfQ";
  const url = withChartsToken(`?scene=${id}&pal=a:b`, token);
  const parameters = new URLSearchParams(url);

  assert.equal(parameters.get("pal"), "a:b");
  assert.equal(parameters.get("charts"), token);
  assert.equal(chartsTokenFor(url), token);
  assert.equal(routeFor(url, null).kind, "scene");
  assert.equal((routeFor(url, null) as { display: { charts: string } }).display.charts, token);
});

test("chart helpers preserve the other params and remove the token on request", () => {
  assert.equal(withChartsToken(`?scene=${id}`, null), `?scene=${id}`);
  assert.equal(chartsTokenFor("?scene=abc&charts="), null);

  const added = withChartsToken(`?scene=${id}&t=2019-03`, "abc-_123");

  assert.ok(added.includes("t=2019-03"));
  assert.ok(added.includes("charts=abc-_123"));

  const removed = withChartsToken(added, null);

  assert.ok(!removed.includes("charts"));
  assert.ok(removed.includes(`scene=${id}`));
});

const nairobi = {
  area: "ovt:NAIROBI",
  layers: ["chirps_monthly", "terrain"],
  from: "2015-01",
  to: "2015-06",
};

function sceneOf(area: { id: string } | null, period: { start: string; end: string } | null) {
  return {
    id,
    area: { boundary: area },
    layers: [{ id: "terrain" }, { id: "chirps_monthly" }],
    period,
  } as unknown as Scene;
}

test("a request link names the area, layers and months of the scene", () => {
  assert.equal(
    requestUrl(nairobi, "2015-03"),
    "?area=ovt:NAIROBI&layers=chirps_monthly,terrain&from=2015-01&to=2015-06&t=2015-03",
  );
  assert.equal(
    requestUrl(
      { ...nairobi, layers: ["terrain"], from: null, to: null },
      null,
      "&off=terrain.contours",
    ),
    "?area=ovt:NAIROBI&layers=terrain&off=terrain.contours",
  );
});

test("a request link reads back as the request that made it", () => {
  const url = requestUrl(nairobi, "2015-03", "&as=chirps_monthly:dots");
  const route = routeFor(url, null) as { target: unknown; time: string; display: { as: string } };

  assert.deepEqual(route.target, { kind: "request", request: nairobi });
  assert.equal(route.time, "2015-03");
  assert.equal(route.display.as, "chirps_monthly:dots");
});

test("an area id that needs escaping survives the link", () => {
  const request = { ...nairobi, area: "ovt:a b&c/d" };
  const route = routeFor(requestUrl(request, null), null) as { target: { request: unknown } };

  assert.deepEqual(route.target.request, request);
});

test("a request link without an area or layers is the world view", () => {
  assert.deepEqual(routeFor("?layers=terrain", null), { kind: "world" });
  assert.deepEqual(routeFor("?area=ovt:NAIROBI", null), { kind: "world" });
  assert.deepEqual(routeFor("?area=ovt:NAIROBI&layers=terrain,../x", null), { kind: "world" });
});

test("a request link leaves out a malformed month and keeps the rest", () => {
  const route = routeFor("?area=a&layers=terrain&from=2015-13&to=2015-06", null) as {
    target: { request: { from: string | null; to: string | null } };
  };

  assert.equal(route.target.request.from, null);
  assert.equal(route.target.request.to, "2015-06");
});

test("a scene id link wins over request parameters beside it", () => {
  const route = routeFor(`?scene=${id}&area=a&layers=terrain`, null) as { target: unknown };

  assert.deepEqual(route.target, { kind: "id", id });
});

test("a scene of a named area is linked by its request with the last month inclusive", () => {
  const scene = sceneOf({ id: "ovt:NAIROBI" }, { start: "2015-01-01", end: "2015-07-01" });

  assert.deepEqual(targetOf(scene), { kind: "request", request: nairobi });
  assert.equal(
    targetUrl(targetOf(scene), "2015-03"),
    "?area=ovt:NAIROBI&layers=chirps_monthly,terrain&from=2015-01&to=2015-06&t=2015-03",
  );
});

test("the last month of a period that ends in January is in the year before", () => {
  const scene = sceneOf({ id: "a" }, { start: "2014-11-01", end: "2015-01-01" });

  assert.equal((targetOf(scene) as { request: { to: string } }).request.to, "2014-12");
});

test("a scene without series has no months and a drawn scene is linked by its id", () => {
  const terrainOnly = targetOf(sceneOf({ id: "a" }, null)) as { request: { from: null } };
  const drawn = sceneOf(null, null);

  assert.equal(terrainOnly.request.from, null);
  assert.deepEqual(targetOf(drawn), { kind: "id", id });
  assert.equal(targetUrl(targetOf(drawn), "2020-02"), `?scene=${id}&t=2020-02`);
});

test("the link of a scene opens the same scene", () => {
  const scene = sceneOf({ id: "ovt:NAIROBI" }, { start: "2015-01-01", end: "2015-07-01" });
  const route = routeFor(targetUrl(targetOf(scene), null), null) as { target: never };

  assert.deepEqual(route.target, targetOf(scene));
});

test("targets are the same scene whatever order the layers are listed in", () => {
  const first = { kind: "request", request: nairobi } as const;
  const reordered = {
    kind: "request",
    request: { ...nairobi, layers: ["terrain", "chirps_monthly"] },
  } as const;
  const later = { kind: "request", request: { ...nairobi, to: "2015-07" } } as const;

  assert.ok(sameTarget(first, reordered));
  assert.ok(!sameTarget(first, later));
  assert.ok(!sameTarget(first, { kind: "id", id }));
  assert.ok(sameTarget({ kind: "id", id }, { kind: "id", id }));
});

test("a request link asks for a boundary scene with its months", () => {
  assert.deepEqual(requestBody(nairobi), {
    area: { type: "boundary", id: "ovt:NAIROBI" },
    layers: ["chirps_monthly", "terrain"],
    start: "2015-01",
    end: "2015-06",
  });
  assert.deepEqual(requestBody({ ...nairobi, from: null, to: null }), {
    area: { type: "boundary", id: "ovt:NAIROBI" },
    layers: ["chirps_monthly", "terrain"],
  });
});

test("the markers param keeps its raw encoding so labels survive the carriage", () => {
  const token = "-1.2921:36.8219:Nairobi%20gauge";
  const route = routeFor(`?scene=${id}&markers=${token}`, null) as { display: { markers: string } };

  assert.equal(route.display.markers, token);
  assert.equal(
    (routeFor(`?scene=${id}`, null) as { display: { markers: string } }).display.markers,
    "",
  );
});

test("labels with commas, colons, percent signs and ampersands survive the carriage", () => {
  const token = `1:2:${encodeURIComponent("a,b:c%d&e")}`;
  const route = routeFor(`?scene=${id}&markers=${token}`, null) as { display: { markers: string } };

  assert.equal(route.display.markers, token);
});

test("repeated markers parameters join in order", () => {
  const route = routeFor(`?scene=${id}&markers=1:2&markers=3:4:x`, null) as {
    display: { markers: string };
  };

  assert.equal(route.display.markers, "1:2,3:4:x");
});

test("chart commits keep the raw markers separators instead of re-encoding them", () => {
  const token = "-1.2921:36.8219:Nairobi%20gauge";
  const url = withChartsToken(`?scene=${id}&markers=${token}`, "abc-_123");

  assert.ok(url.includes(`markers=${token}`));

  const route = routeFor(url, null) as { display: { markers: string } };

  assert.equal(route.display.markers, token);

  const removed = withChartsToken(url, null);

  assert.ok(removed.includes(`markers=${token}`));
  assert.ok(!removed.includes("charts"));
});
