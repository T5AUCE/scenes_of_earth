# Roadmap

Scenes of Earth shows several Earth datasets for areas anywhere in the world, from hosting that
stays cheap and simple. Each feature is checked for extensibility before users get more control.

## Constraints

- Hosting budget: up to $10 a month for now; it scales with users and funding.
- Fast load times come first, while staying cheap. Bundles may be evicted and rebuilt on request.
- v1 covers 60°S to 60°N (no high latitudes). Elevation aims for land only with no seafloor. Coastal tiles may still
  include in-tile sea until a water mask exists.
- Countries that cross the antimeridian must work. Terrain display is full detail everywhere,
  from shared tiles.

## Hosting (release)

- One small VPS in Europe (near the Copernicus terrain and ERA5-Land sources) runs the API,
  the database, daily updates and builds; a large hourly machine is rented only to load a daily
  layer's full history.
- Bundles are built on demand on that machine and uploaded to Cloudflare R2
  (`scenes/{id}/`, `scene.json` last). The browser reads them from a Cloudflare domain and
  never builds scenes itself.
- From the second time-varying dataset on, builds read from global cubes on R2 instead of
  the source servers.
- Estimated cost: $8–21 a month at 1k–10k scenes, mostly the build machine.
- Before deploy: R2 upload, a "Cache Everything" rule (Zarr chunks have no file extension),
  CORS on the bucket, lifecycle eviction, uint16 rain encoding, summary cache eviction. Copy the
  Mapterhorn tiles (z0–11, 60°S–60°N) to R2, set `SOE_TERRAIN_TILES`, and settle their terms first.
  Ingest a monthly CHIRPS cube so rain builds read local data instead of fetching every month from
  the CHIRPS server, and cache WorldCover tiles the way terrain is cached.
- After deploy: time a real build on the VPS (Kenya: about 40 s of terrain statistics from the
  devcontainer), then pre-warm the summary cache for every country and region in the boundary
  list, so only drawn shapes pay the first full terrain read.

## Next

1. **Frontend contract:** render layers by `style.kind`, resolve every URL relative to
   `bundle_url`, apply scale/offset; every layer can be turned on and off.
2. **Contract generalisation (M3 remainder):** each layer has its own mask, grid and time axis
   (monthly rain, 16-day NDVI, 5-year population; static layers have none). Check that rasters
   past 180°E draw in the next world copy. Monthly series also get yearly totals or means.
3. **Temperature:** ERA5-Land monthly 2 m air temperature (0.1°), the first layer that shares the
   scrubber with rain. The reader, cube writer, CDS ingest and frontend are in. Next come the
   first real ingests (`python -m soe.cli ingest-cube era5land_temperature --from 1981-01`, which
   needs a CDS key, plus the ERA5 cubes that fill the cells ERA5-Land and CHIRPS leave empty; see
   the README) and the checks on Kenya and Fiji. The layer is opt-in until isolines and the
   bivariate display land. The backfill on the VPS at deploy starts at 1981-01, matching CHIRPS, and is followed by
   a monthly refresh.
4. **M5: relief tiles → contours → land cover.** GPU relief and contour lines now share one DEM
   texture pool built from Mapterhorn tiles, with a stable nested ladder and scene format 0.7;
   labels stay on maplibre-contour. The three-view contour trial remains.
   ESA WorldCover (10 m) is now a static categorical layer (opt-in, drawn below fields),
   resampled by the most common class in each cell, with a softened default palette, an "ESA
   colours" option and a legend of the classes present.
5. **Scene view B:** app UI moves to React (MapLibre stays outside React's control). A panel at
   the bottom right, under the legend, expands to full screen with Charts and About tabs. Charts:
   area-mean rain and temperature, climatology, hypsometry; per-step area means in `scene.json` as
   `area_series` with terrain `distribution` under contract 0.7 and generator 0.9.0. Layer units stay as
   source values and means describe the build analysis grid, with monthly arrays inline and `scene.json` last
   on publish while a later daily table would use bundle-relative paths.
6. **Credits and notices (M4):** credits, limits and clipping notices in the About tab; basemap
   attribution.

## Later

### Selection modes

- **Boundary:** pick a country or region (today's mode).
- **Single point:** type a coordinate or click the map to get elevation plus rain and other
  series for that one place. It is shown as a small point card (locator map, headline numbers,
  series charts with the scrubber), not a near-empty map. Results are cached per grid cell.
  Fast point series need global cubes chunked along time.
- **Drawn polygon:** the user draws an area. The backend normalises drawn shapes, and the full
  request is stored per scene id and checked on reuse.

### In-scene tools

A toolbar with three tools; Esc returns to Pointer.

- **Pointer** (default): pan and zoom only, no data readout.
- **Inspect:** a lens follows the cursor and shows every switched-on layer's value at that
  spot, with units. On touch screens: press and drag.
- **Marker:** click to pin a marker. Each marker has a colour and a letter (A-J) shared by its
  pin and its window. Each window floats over the free map area or docks into a stack under the
  toolbar; it can be moved, resized, collapsed, renamed, and deleted, and it shows that point's
  values at the scrubber's step, updating as the scrubber moves. Markers ride share links as
  `markers=C~lat:lng[:label]` with the marker's own letter (older `lat:lng[:label]` still reads;
  at most 10); window positions and dock state stay out of the link.
  Later: a small chart of the full series.

### Data

- Terrain from Mapterhorn tiles (GLO-30 plus national DEMs), with GLO-30 and GLO-90 statistics
  in the bundle. Height tint maybe later.
- After temperature: ERA5-Land monthly 10 m wind (direction, speed and steadiness) as arrows;
  daily wind with the other daily layers.
- After temperature and land cover: TerraClimate drought and water deficit, and its +2 °C / +4 °C
  scenarios (monthly, CC0, no login); ERA5-Land snow and soil moisture; population and vegetation
  over time.
- Daily data (CHIRPS daily, AgERA5 or ERA5-Land daily statistics) once there is funding: it needs global cubes on
  R2 and adds about $2–5 a month per daily layer at 10k scenes. Daily cubes sit beside the monthly
  ones, which stay for long ranges and yearly values.
- Latitudes beyond 60°.
