/** Read scene routes and build share links with display choices and time precision. */
import type { DisplayTokens, Scene, SceneRequest } from "./types";

// The finest step decides whether a link keeps a year, month, or day.
const TIME_PATTERN = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const LAYER_PATTERN = /^[a-z0-9_]+$/;
const MONTHS_PER_YEAR = 12;
const MONTH_CHARS = 7; // "YYYY-MM" of an ISO date

/** The query parameter that carries the complete chart slice. */
export const CHARTS_PARAM = "charts";

/**
 * The scene a link asks for, named as the link parameters name it. The months are `YYYY-MM` and
 * both are null for a scene without time-varying layers.
 */
export interface SceneRequestLink {
  area: string;
  layers: string[];
  from: string | null;
  to: string | null;
}

/** What a link names, which is the request that builds the scene, or else the scene's id. */
export type SceneTarget =
  | { kind: "request"; request: SceneRequestLink }
  | { kind: "id"; id: string };

/** A world or scene destination with optional time and panel state. */
export type Route =
  | { kind: "world" }
  | {
      kind: "scene";
      target: SceneTarget;
      time: string | null;
      panel: string | null;
      display: DisplayTokens;
    };

/**
 * Build a scene link using formatTime's label to keep the finest step's precision. The display
 * parameters come from formatDisplayParams and are appended as they are, because `:` and `,` need
 * no escaping in a query.
 */
export function sceneUrl(id: string, label: string | null, display = "") {
  return (label ? `?scene=${id}&t=${label}` : `?scene=${id}`) + display;
}

/**
 * Build a link that names the request instead of the scene id, so it survives changes to how
 * scenes are stored. The area id keeps its colons, which need no escaping in a query.
 */
export function requestUrl(request: SceneRequestLink, label: string | null, display = "") {
  const area = encodeURIComponent(request.area).replaceAll("%3A", ":");
  const parts = [`area=${area}`, `layers=${request.layers.join(",")}`];
  if (request.from) parts.push(`from=${request.from}`);
  if (request.to) parts.push(`to=${request.to}`);
  if (label) parts.push(`t=${label}`);

  return `?${parts.join("&")}${display}`;
}

/** Build the link to a target with the scene's time label and display parameters. */
export function targetUrl(target: SceneTarget, label: string | null, display = "") {
  return target.kind === "id"
    ? sceneUrl(target.id, label, display)
    : requestUrl(target.request, label, display);
}

/**
 * The target that a link to the scene names. A scene of a named area is linked by its request,
 * while any other scene is linked by its id.
 */
export function targetOf(scene: Scene): SceneTarget {
  const area = scene.area.boundary?.id;
  if (!area) return { kind: "id", id: scene.id };

  const { period } = scene;
  const request = {
    area,
    layers: scene.layers.map((layer) => layer.id).sort(),
    from: period ? period.start.slice(0, MONTH_CHARS) : null,
    to: period ? monthBefore(period.end) : null,
  };

  return { kind: "request", request };
}

/** Whether two targets name the same scene. */
export function sameTarget(first: SceneTarget, second: SceneTarget) {
  if (first.kind === "id" || second.kind === "id") {
    return first.kind === second.kind && JSON.stringify(first) === JSON.stringify(second);
  }

  return JSON.stringify(canonical(first.request)) === JSON.stringify(canonical(second.request));
}

/** The body of the build request that a link names. */
export function requestBody(request: SceneRequestLink): SceneRequest {
  const body: SceneRequest = {
    area: { type: "boundary", id: request.area },
    layers: request.layers,
  };
  if (request.from) body.start = request.from;
  if (request.to) body.end = request.to;

  return body;
}

/** Read a route from an address and history entry; validate its target before use. */
export function routeFor(search: string, state: { panel?: string } | null): Route {
  const parameters = new URLSearchParams(search);
  const id = parameters.get("scene");
  const target: SceneTarget | null = id ? { kind: "id", id } : requestTarget(parameters);
  if (!target) return { kind: "world" };

  const time = parameters.get("t");
  const isTime = time !== null && TIME_PATTERN.test(time);

  return {
    kind: "scene",
    target,
    time: isTime ? time : null,
    panel: state?.panel ?? null,
    display: displayTokens(parameters),
  };
}

// A request link needs an area and at least one well-formed layer; a bad month is left out.
function requestTarget(parameters: URLSearchParams): SceneTarget | null {
  const area = parameters.get("area");
  const layers = (parameters.get("layers") ?? "").split(",").filter(Boolean);
  if (!area || !layers.length || !layers.every((layer) => LAYER_PATTERN.test(layer))) return null;

  return {
    kind: "request",
    request: {
      area,
      layers,
      from: monthParameter(parameters, "from"),
      to: monthParameter(parameters, "to"),
    },
  };
}

function monthParameter(parameters: URLSearchParams, name: string) {
  const month = parameters.get(name);

  return month !== null && MONTH_PATTERN.test(month) ? month : null;
}

// The layers are sorted, so the same scene gives the same text whatever order a link lists them.
function canonical(request: SceneRequestLink) {
  return { ...request, layers: [...request.layers].sort() };
}

// A scene's period ends on the first day of the month after its last month.
function monthBefore(exclusiveEnd: string) {
  const [year, month] = exclusiveEnd.slice(0, MONTH_CHARS).split("-").map(Number);
  const previous =
    month === 1 ? { year: year - 1, month: MONTHS_PER_YEAR } : { year, month: month - 1 };

  return `${previous.year}-${String(previous.month).padStart(2, "0")}`;
}

// Repeated parameters join into one list, so the last entry for a layer wins.
function displayTokens(parameters: URLSearchParams): DisplayTokens {
  const joined = (key: string) => parameters.getAll(key).join(",");

  return {
    pal: joined("pal"),
    range: joined("range"),
    off: joined("off"),
    as: joined("as"),
    ink: joined("ink"),
    dens: joined("dens"),
    units: joined("units"),
    outline: joined("outline"),
    charts: parameters.get(CHARTS_PARAM) ?? "",
  };
}

/** The raw charts token of a search string, or null when the link carries none. */
export function chartsTokenFor(search: string) {
  const token = new URLSearchParams(search).get(CHARTS_PARAM);

  return token === null || token === "" ? null : token;
}

/**
 * Return a search string with the charts token set or removed, preserving the other
 * parameters through URLSearchParams instead of raw query concatenation.
 */
export function withChartsToken(search: string, token: string | null) {
  const parameters = new URLSearchParams(search);

  if (token === null) parameters.delete(CHARTS_PARAM);
  else parameters.set(CHARTS_PARAM, token);

  const query = parameters.toString();

  return query ? `?${query}` : "";
}

/** A year, month, or day in the link selects the first step that starts in it. */
export function timeForPrefix(times: string[], prefix: string) {
  return times.find((time) => time.startsWith(prefix));
}
