/** Draw inland water above the scene layers with the basemap paint. */
import type { Map as MapLibreMap } from "maplibre-gl";

/** The inland cover above every scene layer; the basemap source stays owned by the basemap. */
export const INLAND_WATER_ID = "soe-inland-water";

/** The basemap water class that marks the sea. */
const OCEAN_CLASS = "ocean";

/** One basemap layer as the loaded style holds it, with the fields a copy reuses. */
export interface BasemapLayer {
  type?: string;
  source: string;
  ["source-layer"]: string;
  filter?: unknown;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
  minzoom?: number;
  maxzoom?: number;
}

/**
 * Add the inland water fill above every scene layer with the basemap paint. The copy reuses
 * the basemap vector source, so mounting it adds no network requests and the soe- id keeps the
 * scene bbox clip from filtering it. It paints every water class except ocean, because the
 * mask already hides the sea. The scene owner keeps it below the mask, so the outside stays
 * hidden while lakes and rivers show basemap blue over data. Returns false when the style
 * has no water.
 */
export function addInlandWater(map: MapLibreMap, beforeId: string | undefined): boolean {
  if (map.getLayer(INLAND_WATER_ID)) return true;

  const water = basemapWaterSpec(map);
  if (!water) return false;

  const inlandOnly = ["!=", ["get", "class"], OCEAN_CLASS];
  const filter = water.filter === undefined ? inlandOnly : ["all", water.filter, inlandOnly];

  map.addLayer(
    {
      id: INLAND_WATER_ID,
      type: "fill",
      source: water.source,
      "source-layer": water["source-layer"],
      filter,
      ...(water.layout ? { layout: water.layout } : {}),
      paint: water.paint,
      ...(water.minzoom !== undefined ? { minzoom: water.minzoom } : {}),
      ...(water.maxzoom !== undefined ? { maxzoom: water.maxzoom } : {}),
    } as Parameters<MapLibreMap["addLayer"]>[0],
    beforeId,
  );

  return true;
}

/**
 * Read the first basemap layer of one source layer from the loaded style, matching the type
 * when one is given, so copies track the basemap's own source. A missing style or layer means
 * there is nothing to copy.
 */
export function basemapLayerSpec(
  map: MapLibreMap,
  sourceLayer: string,
  type?: string,
): BasemapLayer | null {
  let layers: Partial<BasemapLayer>[] | undefined;

  try {
    layers = (map.getStyle() as unknown as { layers?: Partial<BasemapLayer>[] }).layers;
  } catch {
    return null;
  }

  const layer = layers?.find(
    (candidate) =>
      candidate["source-layer"] === sourceLayer && (type === undefined || candidate.type === type),
  );
  if (!layer?.source) return null;

  return { ...layer, source: layer.source, "source-layer": sourceLayer };
}

/** Read the basemap water fill from the loaded style so the copies track its colours. */
function basemapWaterSpec(map: MapLibreMap) {
  const water = basemapLayerSpec(map, "water", "fill");
  if (!water?.paint) return null;

  return water;
}

/** Remove the inland cover while leaving the basemap source untouched. */
export function removeInlandWater(map: MapLibreMap): void {
  if (map.getLayer(INLAND_WATER_ID)) map.removeLayer(INLAND_WATER_ID);
}
