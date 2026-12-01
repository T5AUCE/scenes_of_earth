"""Plan a scene by choosing each layer's grid window, aggregation factor, mask and time steps."""

from collections.abc import Callable
from copy import copy
from dataclasses import dataclass, field, replace
from math import ceil

import numpy as np
import shapely
from rasterio.features import geometry_mask
from rasterio.transform import Affine
from shapely.geometry import mapping
from shapely.geometry.base import BaseGeometry
from shapely.prepared import prep

from .area_weights import area_weights
from .areas import MAX_LONGITUDE_DEG, WORLD_WIDTH_DEG, Area, AreaError, unwrap
from .sources import (
    REQUEST_STEP,
    SOURCE_ROLE,
    Bbox,
    CellSpan,
    Dataset,
    SeriesDataset,
    request_range,
)
from .sources.grid import WORLD_GRID

MIN_CELLS = 25  # drawn shapes smaller than this are rejected
SMALL_AREA_CHECK_FACTOR = 8  # areas this many times larger than MIN_CELLS cells cannot be too small
PAD_DEG = 0.5  # each layer's window is padded to at least this size
PADDED_NOTICE = f"The map area was padded to at least {PAD_DEG} x {PAD_DEG} degrees for context."
AREA_TOLERANCE = 1e-9  # relative; below this a clipped area counts as unchanged

MAX_SOURCE_CELL_STEPS = 100_000_000  # summed over series before any read
MAX_OUTPUT_BYTES = 50_000_000  # raw arrays after aggregation
MAX_YEAR_BYTES = 24_000_000  # raw arrays of one year of a series layer after aggregation
YEAR_STEP_COUNT = 12  # series are budgeted and stored by whole years of monthly steps
MAX_SERIES_RES_DEG = 0.4  # coarsest cell size a series may be averaged to
RES_TOLERANCE_DEG = 1e-9

LEGACY_EXTENT_DEG = 60  # scenes wholly within this latitude are planned as before 84N support

MASK_INSIDE = 1
MASK_RING = 2
MAX_RING_GRID_PASSES = 2


@dataclass
class LayerPlan:
    """Grid, mask, outline and area weights of one layer."""

    dataset_id: str
    transform: Affine  # of this layer's grid
    shape: tuple[int, int]  # (height, width)
    bbox: list[float]  # [W, S, E, N]
    res: float  # cell size, degrees
    factor: int  # block-mean aggregation of time-varying layers; 1 otherwise
    mask: np.ndarray  # uint8
    cells_inside: int
    steps: list[str]  # ISO dates; empty for static layers
    sources: list[dict]  # source dicts the layer reads, the main one first
    geometry: BaseGeometry  # outline clipped to this layer's coverage, in its grid frame
    area_weights: np.ndarray  # float64 cosine times covered fraction
    coverage: Bbox  # [W, S, E, N] the dataset covers, 60N-limited for scenes wholly below it
    notices: list[str] = field(default_factory=list)
    clipped: bool = False  # part of the outline lies outside this layer's coverage


@dataclass
class Plan:
    """The result of plan(), holding one LayerPlan per dataset and what the layers share."""

    geometry: BaseGeometry  # the whole outline, including parts some layers do not cover
    layers: dict[str, LayerPlan]  # dataset id -> LayerPlan
    bbox: list[float]  # [W, S, E, N] around all layers
    clipped: bool  # some layer lacks coverage of part of the outline
    period: tuple[str, str] | None  # ISO dates (first day, day after the last); None without series
    notices: list[str] = field(default_factory=list)


@dataclass
class _PlanCaches:
    """Reused GeoJSON, ring grids and weights of one plan() call, so shared layers cost once."""

    geojson: dict[int, dict] = field(default_factory=dict)
    rings: dict[tuple, tuple] = field(default_factory=dict)
    weights: dict[tuple, np.ndarray] = field(default_factory=dict)
    clips: dict[Bbox, BaseGeometry] = field(default_factory=dict)


@dataclass
class AreaPlan:
    """What the area alone fixes, shared by the plans of its layers."""

    geometry: BaseGeometry  # the whole outline, in one longitude frame
    beyond: bool  # reaches past the legacy extent; see beyond_legacy_extent
    notices: list[str]  # limits that come from the area's size
    caches: _PlanCaches  # grids and masks that layers with the same grid and coverage share


def plan(area: Area, datasets: list[Dataset], start: str | None, end: str | None) -> Plan:
    """Work out each layer's grid, mask and time steps, with an aggregation factor per series.

    Raises AreaError if the request is refused. `start` and `end` (request periods, such as
    'YYYY-MM') matter only to time-varying layers.
    """
    geometry = unwrap(area.geom)
    _check_longitude_span(geometry)
    beyond = beyond_legacy_extent(geometry)
    if not beyond:
        datasets = [_limited_to_legacy_extent(dataset) for dataset in datasets]

    layer_geometries, layer_notices, shared_geometry, clipped = _clip_to_coverage(
        geometry, datasets, beyond
    )
    # Below 60N the outline stays as clipped before, so the bundle bytes do not change.
    outline = geometry if beyond else shared_geometry
    windows, padded = _layer_windows(datasets, layer_geometries)
    notices = [PADDED_NOTICE] if padded else []

    series = [dataset for dataset in datasets if isinstance(dataset, SeriesDataset)]
    period = request_range(start, end, REQUEST_STEP) if series else None
    steps = {dataset.id: dataset.steps(*period) for dataset in series}
    _check_steps_exist(steps)
    _check_source_size(windows, steps)

    caches = _PlanCaches()
    notices += _small_area_notices(area, outline, caches)

    budget_for_series = _budget_after_static_layers(datasets, windows, layer_geometries, caches)
    factors = {}
    if series:
        factors, series_windows = _aggregation_factors(
            series, windows, steps, budget_for_series, layer_geometries, caches
        )
        windows.update(series_windows)
        _check_source_size(windows, steps)

    layers = {
        dataset.id: _layer_plan(
            dataset,
            layer_geometries[dataset.id],
            windows[dataset.id],
            factors.get(dataset.id, 1),
            steps.get(dataset.id, []),
            layer_notices[dataset.id],
            caches,
        )
        for dataset in datasets
    }
    final_source_cells = sum(
        layer.shape[0] * layer.shape[1] * layer.factor**2 * len(layer.steps)
        for layer in layers.values()
    )
    if final_source_cells > MAX_SOURCE_CELL_STEPS:
        raise AreaError(
            "area and period are too large to read; choose a smaller area or fewer months"
        )

    bbox = _enclosing_bbox([*(layer.bbox for layer in layers.values()), list(geometry.bounds)])

    return Plan(outline, layers, bbox, clipped, period, notices)


def plan_area(area: Area) -> AreaPlan:
    """Check the outline and collect what the area alone fixes, whatever layers and period.

    Raises AreaError if the request is refused.
    """
    geometry = unwrap(area.geom)
    _check_longitude_span(geometry)
    caches = _PlanCaches()
    notices = _small_area_notices(area, geometry, caches)

    return AreaPlan(geometry, beyond_legacy_extent(geometry), notices, caches)


def plan_layer(area_plan: AreaPlan, dataset: Dataset) -> LayerPlan:
    """Work out the grid, mask and weights of one layer from the area and the layer alone.

    The result never depends on other layers or on the period, so one piece built from it serves
    every scene of the area. A series layer gets the aggregation factor that fits one year of
    steps in MAX_YEAR_BYTES. Raises AreaError if the request is refused.
    """
    if not area_plan.beyond:
        dataset = _limited_to_legacy_extent(dataset)

    caches = area_plan.caches
    geometry, notices = _clip_to_one_coverage(area_plan, dataset)
    clipped = bool(notices)
    window, padded = _layer_window(dataset, geometry)
    if padded:
        notices.append(PADDED_NOTICE)

    if dataset.time_varying:
        _check_year_source_size(window)
        factor, window = _year_factor(
            dataset,
            window,
            lambda snapped, factor: _ring_grid(dataset, geometry, snapped, factor, caches)[1],
        )
    else:
        _check_static_size(dataset, geometry, window, caches)
        factor = 1

    layer_plan = _layer_plan(dataset, geometry, window, factor, [], notices, caches)
    if dataset.time_varying:
        # Ring growth after the first check can widen the window.
        _check_year_source_size(dataset.grid.span(layer_plan.bbox))

    return replace(layer_plan, clipped=clipped)


def _clip_to_one_coverage(area_plan: AreaPlan, dataset: Dataset) -> tuple[BaseGeometry, list[str]]:
    """The outline within the dataset's coverage, and a notice when part of it was cut off."""
    extent = _extent(dataset.coverage)
    clips = area_plan.caches.clips
    part = clips.get(extent)
    if part is None:
        part = area_plan.geometry.intersection(shapely.box(*extent))
        clips[extent] = part

    if part.is_empty or part.area == 0:
        raise AreaError(f"area is outside {dataset.title} coverage")

    if part.area >= area_plan.geometry.area * (1 - AREA_TOLERANCE):
        return part, []

    return part, [f"Part of the area lies outside {dataset.title} coverage and has no data there."]


def _check_year_source_size(window: CellSpan) -> None:
    """Refuse a window whose one year of steps would exceed the source read cap."""
    c0, c1, r0, r1 = window
    if (c1 - c0) * (r1 - r0) * YEAR_STEP_COUNT > MAX_SOURCE_CELL_STEPS:
        raise AreaError("area is too large to read; choose a smaller area")


def _check_static_size(
    dataset: Dataset, geometry: BaseGeometry, window: CellSpan, caches: _PlanCaches
) -> None:
    if _static_layer_bytes(dataset, geometry, window, caches) > MAX_OUTPUT_BYTES:
        raise AreaError(f"{dataset.title} alone exceeds the size budget; choose a smaller area")


def _year_factor(
    dataset: Dataset, window: CellSpan, grid_shape_of: Callable[[CellSpan, int], tuple[int, int]]
) -> tuple[int, CellSpan]:
    """The smallest block-mean factor that fits a year of the series in MAX_YEAR_BYTES.

    `grid_shape_of(window, factor)` gives the output grid of a snapped window. Also returns the
    window snapped to whole blocks of that factor.
    """
    factor = 1
    max_res = MAX_SERIES_RES_DEG + RES_TOLERANCE_DEG
    while True:
        snapped = _snap_window(window, factor)
        if _layer_bytes(dataset, grid_shape_of(snapped, factor), YEAR_STEP_COUNT) <= MAX_YEAR_BYTES:
            return factor, snapped

        if dataset.grid.res * factor * 2 > max_res:
            raise AreaError(f"area is too large even at {MAX_SERIES_RES_DEG:g} degree aggregation")

        factor *= 2


def check_coverage(area: Area, datasets: list[Dataset]) -> None:
    """Refuse an area that lies outside the coverage of a layer, before any grid is made.

    Raises AreaError. An area that only touches a coverage passes here, and planning refuses it.
    """
    geometry = unwrap(area.geom)
    beyond = beyond_legacy_extent(geometry)
    prepared = prep(geometry)
    for dataset in datasets:
        covering = dataset if beyond else _limited_to_legacy_extent(dataset)
        if not prepared.intersects(shapely.box(*_extent(covering.coverage))):
            raise AreaError(f"area is outside {dataset.title} coverage")


def check_request_size(area: Area, datasets: list[Dataset]) -> None:
    """Refuse a request that is too small or too large, from the area's bounds alone.

    The estimates use each layer's window without the ring of real values, so they are cheap
    even for a country and agree with planning except at an edge. Raises AreaError.
    """
    geometry = unwrap(area.geom)
    _check_longitude_span(geometry)
    if geometry.area < SMALL_AREA_CHECK_FACTOR * MIN_CELLS * WORLD_GRID.res**2:
        _small_area_notices(area, geometry, _PlanCaches())

    beyond = beyond_legacy_extent(geometry)
    for dataset in datasets:
        covering = dataset if beyond else _limited_to_legacy_extent(dataset)
        bounds = _intersect_extents([_extent(covering.coverage), tuple(geometry.bounds)])
        if bounds is None:
            continue

        window, _ = _layer_window(covering, shapely.box(*bounds))
        _check_estimated_size(covering, window, geometry)


def _check_estimated_size(dataset: Dataset, window: CellSpan, geometry: BaseGeometry) -> None:
    if not dataset.time_varying:
        bbox = dataset.grid.bbox(window)
        res = dataset.res_for(bbox)
        shape = (round((bbox[3] - bbox[1]) / res), round((bbox[2] - bbox[0]) / res))
        if _checked_static_bytes(dataset, shape, bbox, geometry) > MAX_OUTPUT_BYTES:
            raise AreaError(f"{dataset.title} alone exceeds the size budget; choose a smaller area")

        return

    _check_year_source_size(window)
    _year_factor(dataset, window, _block_shape)


def _block_shape(window: CellSpan, factor: int) -> tuple[int, int]:
    c0, c1, r0, r1 = window
    return (r1 - r0) // factor, (c1 - c0) // factor


def scene_datasets(area: Area, datasets: list[Dataset]) -> list[Dataset]:
    """Return the datasets as the scene of this area reads them, by the scene's own extent."""
    beyond = beyond_legacy_extent(area.geom)
    return [dataset.for_scene(beyond) for dataset in datasets]


def beyond_legacy_extent(geometry: BaseGeometry) -> bool:
    """Whether the geometry reaches past +-60 degrees latitude, where planning changed."""
    _, south, _, north = geometry.bounds
    return south < -LEGACY_EXTENT_DEG or north > LEGACY_EXTENT_DEG


def _limited_to_legacy_extent(dataset: Dataset) -> Dataset:
    """A copy of the dataset whose coverage ends at 60N, so a scene wholly below it is unchanged."""
    west, south, east, north = dataset.coverage
    limited = copy(dataset)
    limited.coverage = (west, south, east, min(north, LEGACY_EXTENT_DEG))

    return limited


def _check_longitude_span(geometry: BaseGeometry) -> None:
    west, _, east, _ = geometry.bounds
    if east - west > MAX_LONGITUDE_DEG:
        raise AreaError("area spans more than 180 degrees of longitude")


def _clip_to_coverage(
    geometry: BaseGeometry, datasets: list[Dataset], beyond: bool
) -> tuple[dict[str, BaseGeometry], dict[str, list[str]], BaseGeometry, bool]:
    """Clip the outline to each layer's coverage and to the coverage all layers share.

    Also returns each layer's notices and whether any layer was clipped. One intersection
    per distinct coverage keeps huge outlines fast while preserving exact edge contacts.
    """
    layer_geometries: dict[str, BaseGeometry] = {}
    layer_notices: dict[str, list[str]] = {}
    clipped = False
    clips: dict[Bbox, BaseGeometry] = {}
    outline_area = geometry.area
    for dataset in datasets:
        extent = _extent(dataset.coverage)
        part = clips.get(extent)
        if part is None:
            part = geometry.intersection(shapely.box(*extent))
            clips[extent] = part

        if part.is_empty or part.area == 0:
            raise AreaError(f"area is outside {dataset.title} coverage")

        layer_notices[dataset.id] = []
        if part.area < outline_area * (1 - AREA_TOLERANCE):
            clipped = True
            layer_notices[dataset.id].append(
                f"Part of the area lies outside {dataset.title} coverage and has no data there."
            )

        layer_geometries[dataset.id] = part

    if beyond:
        shared_geometry = _shared_coverage_clip(geometry, clips)
    else:
        # Legacy scenes keep the old intersection order, so their bundles stay identical.
        shared_geometry = geometry
        for part in layer_geometries.values():
            shared_geometry = shared_geometry.intersection(part)

    if shared_geometry.is_empty or shared_geometry.area == 0:
        raise AreaError("area is outside the coverage shared by the selected layers")

    return layer_geometries, layer_notices, shared_geometry, clipped


def _shared_coverage_clip(geometry: BaseGeometry, clips: dict[Bbox, BaseGeometry]) -> BaseGeometry:
    """Clip the outline once to the rectangle all coverages share, reusing a cached clip."""
    shared = _intersect_extents(list(clips))
    if shared is None:
        return shapely.GeometryCollection()
    if shared in clips:
        return clips[shared]

    return geometry.intersection(shapely.box(*shared))


def _intersect_extents(extents: list[Bbox]) -> Bbox | None:
    """Intersect coverage extents, or None when they share no area."""
    west = max(extent[0] for extent in extents)
    south = max(extent[1] for extent in extents)
    east = min(extent[2] for extent in extents)
    north = min(extent[3] for extent in extents)
    if west >= east or south >= north:
        return None

    return west, south, east, north


def _extent(coverage: Bbox) -> Bbox:
    """Return coverage as (W, S, E, N) in the unwrapped frame, so a global one reaches 360."""
    west, south, east, north = coverage
    is_global = (west, east) == (-MAX_LONGITUDE_DEG, MAX_LONGITUDE_DEG)
    return west, south, WORLD_WIDTH_DEG if is_global else east, north


def _layer_windows(
    datasets: list[Dataset], layer_geometries: dict[str, BaseGeometry]
) -> tuple[dict[str, CellSpan], bool]:
    """Anchor-grid cell window (c0, c1, r0, r1) of each layer, padded; and whether any was."""
    windows = {}
    padded = False
    for dataset in datasets:
        windows[dataset.id], was_padded = _layer_window(dataset, layer_geometries[dataset.id])
        padded |= was_padded

    return windows, padded


def _layer_window(dataset: Dataset, geometry: BaseGeometry) -> tuple[CellSpan, bool]:
    """Anchor-grid cell window of one layer, padded; and whether it was padded."""
    grid = dataset.grid
    limit_c0, limit_c1, limit_r0, limit_r1 = grid.span(_extent(dataset.coverage))
    c0, c1, r0, r1 = grid.span(geometry.bounds)
    c0, c1 = max(c0, limit_c0), min(c1, limit_c1)
    r0, r1 = max(r0, limit_r0), min(r1, limit_r1)

    needed_cells = round(PAD_DEG / grid.res)
    columns = _pad(c0, c1, limit_c0, limit_c1, needed_cells)
    rows = _pad(r0, r1, limit_r0, limit_r1, needed_cells)
    window = columns + rows

    return window, window != (c0, c1, r0, r1)


def _pad(
    low: int, high: int, limit_low: int, limit_high: int, needed_cells: int
) -> tuple[int, int]:
    """Grow [low, high) to at least `needed_cells` cells, centred, within the limits."""
    extra = needed_cells - (high - low)
    if extra <= 0:
        return low, high

    low, high = low - extra // 2, high + extra - extra // 2
    if low < limit_low:
        low, high = limit_low, high + limit_low - low

    if high > limit_high:
        low, high = max(limit_low, low - (high - limit_high)), limit_high

    return low, high


def _check_steps_exist(steps: dict[str, list[str]]) -> None:
    for dataset_id, dataset_steps in steps.items():
        if not dataset_steps:
            raise AreaError(f"{dataset_id} has no data in the requested period")


def _check_source_size(windows: dict[str, CellSpan], steps: dict[str, list[str]]) -> None:
    if _source_cells(windows, steps) > MAX_SOURCE_CELL_STEPS:
        raise AreaError(
            "area and period are too large to read; choose a smaller area or fewer months"
        )


def _source_cells(windows: dict[str, CellSpan], steps: dict[str, list[str]]) -> int:
    # The cap measures native layer-cell steps, so it excludes auxiliary fallback reads.
    return sum(
        (c1 - c0) * (r1 - r0) * len(steps[dataset_id])
        for dataset_id, (c0, c1, r0, r1) in windows.items()
        if dataset_id in steps
    )


def _small_area_notices(area: Area, geometry: BaseGeometry, caches: _PlanCaches) -> list[str]:
    c0, c1, r0, r1 = WORLD_GRID.span(geometry.bounds)
    window_transform = WORLD_GRID.transform @ Affine.translation(c0, r0)
    native_mask = _cell_mask(
        geometry, window_transform, (r1 - r0, c1 - c0), geojson_cache=caches.geojson
    )
    if int(native_mask.sum()) >= MIN_CELLS:
        return []

    if not area.named:
        raise AreaError(
            f"drawn shape is too small (needs at least {MIN_CELLS} 0.05° cells, about 750 km2)"
        )

    return [
        f"This area is smaller than {MIN_CELLS} 0.05° cells (about 750 km2); values are coarse."
    ]


def _budget_after_static_layers(
    datasets: list[Dataset],
    windows: dict[str, CellSpan],
    geometries: dict[str, BaseGeometry],
    caches: _PlanCaches,
) -> int:
    """Output bytes left for series; static layers have a fixed cost, so they are budgeted first."""
    budget = MAX_OUTPUT_BYTES
    for dataset in datasets:
        if dataset.time_varying:
            continue

        budget -= _static_layer_bytes(dataset, geometries[dataset.id], windows[dataset.id], caches)

    if budget < 0:
        raise AreaError("the static layers alone exceed the size budget; choose a smaller area")

    return budget


def _static_layer_bytes(
    dataset: Dataset, geometry: BaseGeometry, window: CellSpan, caches: _PlanCaches
) -> int:
    """Raw bytes of a static layer, refusing a layer with no tiles or too many."""
    _, grid_shape, bbox, _, _ = _ring_grid(dataset, geometry, window, 1, caches)
    return _checked_static_bytes(dataset, grid_shape, bbox, geometry)


def _checked_static_bytes(
    dataset: Dataset, grid_shape: tuple[int, int], bbox: Bbox, geometry: BaseGeometry
) -> int:
    tile_count = _tile_count(dataset, bbox, geometry)
    if dataset.needs_tiles and tile_count == 0:
        raise AreaError(f"{dataset.title} has no data in this area")

    if dataset.max_tiles and tile_count > dataset.max_tiles:
        raise AreaError(
            f"{dataset.id} needs more than {dataset.max_tiles} source tiles; choose a smaller area"
        )

    return _layer_bytes(dataset, grid_shape)


def _tile_count(dataset: Dataset, bbox: Bbox, geometry: BaseGeometry) -> int:
    """Tiles meeting the outline for capped datasets, else tiles of the whole bbox.

    Only the capped datasets filter by the outline; the rest keep their bbox behaviour.
    """
    if dataset.max_tiles is None:
        return dataset.tile_count(bbox)

    return dataset.tile_count(bbox, geometry)


def _ring_grid(
    dataset: Dataset, geometry: BaseGeometry, window: CellSpan, factor: int, caches: _PlanCaches
) -> tuple[Affine, tuple[int, int], list[float], float, np.ndarray]:
    """Grow touched edges within source coverage, then add real-data support around the area."""
    limits = dataset.grid.span(_extent(dataset.coverage))
    if dataset.time_varying:
        window = _fit_series_window(window, limits, factor)

    probe_bbox = dataset.grid.bbox(window)
    probe_res = dataset.grid.res * factor if dataset.time_varying else dataset.res_for(probe_bbox)
    key = _ring_key(dataset, geometry, window, factor, probe_res)
    cached = caches.rings.get(key)
    if cached is not None:
        return cached

    for _ in range(MAX_RING_GRID_PASSES):
        transform, shape, bbox, res = _layer_grid(dataset, window, factor)
        inside = _cell_mask(
            geometry, transform, shape, all_touched=True, geojson_cache=caches.geojson
        )
        native_cells = factor if dataset.time_varying else ceil(res / dataset.grid.res)
        grown = _grow_window(window, limits, inside, native_cells)
        if dataset.time_varying:
            grown = _fit_series_window(grown, limits, factor)

        if grown == window:
            break

        window = grown

    transform, shape, bbox, res = _layer_grid(dataset, window, factor)
    inside = _cell_mask(geometry, transform, shape, all_touched=True, geojson_cache=caches.geojson)

    neighbours = np.zeros(shape, bool)
    neighbours[1:] |= inside[:-1]
    neighbours[:-1] |= inside[1:]
    neighbours[:, 1:] |= inside[:, :-1]
    neighbours[:, :-1] |= inside[:, 1:]

    mask = inside.astype("uint8")
    mask[neighbours & ~inside] = MASK_RING

    result = transform, shape, bbox, res, mask
    caches.rings[key] = result

    return result


def _ring_key(
    dataset: Dataset, geometry: BaseGeometry, window: CellSpan, factor: int, res: float
) -> tuple:
    """Cache key of a ring grid; layers sharing grid, coverage and window share the work."""
    return (id(geometry), window, factor, dataset.grid, dataset.coverage, dataset.time_varying, res)


def _fit_series_window(window: CellSpan, limits: CellSpan, factor: int) -> CellSpan:
    """Keep whole aggregation blocks when coverage truncates an outward-snapped window."""
    c0, c1, r0, r1 = window
    limit_c0, limit_c1, limit_r0, limit_r1 = limits
    return (
        *_fit_series_range(c0, c1, limit_c0, limit_c1, factor),
        *_fit_series_range(r0, r1, limit_r0, limit_r1, factor),
    )


def _fit_series_range(
    low: int, high: int, limit_low: int, limit_high: int, factor: int
) -> tuple[int, int]:
    low, high = max(low, limit_low), min(high, limit_high)
    extra = -(high - low) % factor
    if low - extra >= limit_low:
        return low - extra, high
    if high + extra <= limit_high:
        return low, high + extra

    raise AreaError(
        "area cannot fit whole aggregation cells within source coverage; "
        "choose a smaller area or fewer months"
    )


def _grow_window(
    window: CellSpan, limits: CellSpan, inside: np.ndarray, native_cells: int
) -> CellSpan:
    c0, c1, r0, r1 = window
    limit_c0, limit_c1, limit_r0, limit_r1 = limits
    return (
        max(limit_c0, c0 - native_cells * bool(inside[:, 0].any())),
        min(limit_c1, c1 + native_cells * bool(inside[:, -1].any())),
        max(limit_r0, r0 - native_cells * bool(inside[0].any())),
        min(limit_r1, r1 + native_cells * bool(inside[-1].any())),
    )


def _layer_grid(
    dataset: Dataset, window: CellSpan, factor: int
) -> tuple[Affine, tuple[int, int], list[float], float]:
    """(transform, (height, width), bbox, res) of a layer over its grid cells c0:c1, r0:r1."""
    bbox = dataset.grid.bbox(window)
    res = dataset.grid.res * factor if dataset.time_varying else dataset.res_for(bbox)
    height = round((bbox[3] - bbox[1]) / res)
    width = round((bbox[2] - bbox[0]) / res)
    transform = Affine(res, 0, bbox[0], 0, -res, bbox[3])

    return transform, (height, width), bbox, res


def _layer_bytes(dataset: Dataset, grid_shape: tuple[int, int], step_count: int = 1) -> int:
    """Return the raw byte cost of the per-step arrays and the reserved static arrays of a layer.

    The static arrays are the mask and, for a layer with a fallback, the provenance array. The
    provenance array is reserved even if no cell ends up using the fallback.
    """
    bytes_per_step = sum(np.dtype(spec.dtype).itemsize for spec in dataset.roles.values())
    static_bytes = 1 + (np.dtype(SOURCE_ROLE.dtype).itemsize if dataset.fallback else 0)
    return grid_shape[0] * grid_shape[1] * (step_count * bytes_per_step + static_bytes)


def _aggregation_factors(
    series: list[SeriesDataset],
    windows: dict[str, CellSpan],
    steps: dict[str, list[str]],
    budget: int,
    geometries: dict[str, BaseGeometry],
    caches: _PlanCaches,
) -> tuple[dict[str, int], dict[str, CellSpan]]:
    """Block-mean factor of each series so all fit the budget, and the windows snapped to them.

    The series with the finest output cells is coarsened first, so resolutions stay close.
    """
    factors = {dataset.id: 1 for dataset in series}
    while True:
        snapped = {
            dataset.id: _snap_window(windows[dataset.id], factors[dataset.id]) for dataset in series
        }
        if _series_bytes(series, snapped, steps, factors, geometries, caches) <= budget:
            return factors, snapped

        finest = _finest_coarsenable(series, factors)
        if finest is None:
            raise AreaError(
                f"area and period are too large even at {MAX_SERIES_RES_DEG:g} degree aggregation"
            )

        factors[finest.id] *= 2


def _finest_coarsenable(
    series: list[SeriesDataset], factors: dict[str, int]
) -> SeriesDataset | None:
    """The series with the finest output cells that can double its factor within the cap."""
    max_res = MAX_SERIES_RES_DEG + RES_TOLERANCE_DEG
    coarsenable = [
        dataset for dataset in series if dataset.grid.res * factors[dataset.id] * 2 <= max_res
    ]
    return min(
        coarsenable,
        key=lambda dataset: (
            dataset.grid.res * factors[dataset.id],
            factors[dataset.id],
            dataset.id,
        ),
        default=None,
    )


def _snap_window(window: CellSpan, factor: int) -> CellSpan:
    """Widen both cell ranges of a window outwards to multiples of `factor`."""
    c0, c1, r0, r1 = window
    return _snap_range(c0, c1, factor) + _snap_range(r0, r1, factor)


def _snap_range(low: int, high: int, factor: int) -> tuple[int, int]:
    """Widen [low, high) outwards to multiples of `factor`."""
    return low // factor * factor, -(-high // factor) * factor


def _series_bytes(
    series: list[SeriesDataset],
    windows: dict[str, CellSpan],
    steps: dict[str, list[str]],
    factors: dict[str, int],
    geometries: dict[str, BaseGeometry],
    caches: _PlanCaches,
) -> int:
    """Output bytes of all series once each window is averaged over its factor x factor blocks."""
    total_bytes = 0
    for dataset in series:
        _, grid_shape, _, _, _ = _ring_grid(
            dataset, geometries[dataset.id], windows[dataset.id], factors[dataset.id], caches
        )
        total_bytes += _layer_bytes(dataset, grid_shape, len(steps[dataset.id]))

    return total_bytes


def _layer_plan(
    dataset: Dataset,
    geometry: BaseGeometry,
    window: CellSpan,
    factor: int,
    steps: list[str],
    clip_notices: list[str],
    caches: _PlanCaches,
) -> LayerPlan:
    transform, grid_shape, bbox, res, mask = _ring_grid(dataset, geometry, window, factor, caches)
    notices = list(clip_notices)
    if factor > 1:
        notices.append(
            f"{dataset.title} was averaged over {factor}x{factor} cells "
            f"({res:g} degrees) to fit the size budget."
        )

    if not (mask == MASK_INSIDE).any():
        raise AreaError(f"area does not cover any {dataset.title} cells")

    key = (id(geometry), id(mask))
    weights = caches.weights.get(key)
    if weights is None:
        weights = area_weights(geometry, transform, grid_shape, mask)
        caches.weights[key] = weights

    # Weights are planned before any source read, so empty overlap fails fast.
    if not weights.sum() > 0:
        raise AreaError(f"area has no positive overlap with {dataset.title} cells")

    notices += dataset.notices(bbox, steps)

    return LayerPlan(
        dataset.id,
        transform,
        grid_shape,
        bbox,
        res,
        factor,
        mask,
        int((mask == MASK_INSIDE).sum()),
        steps,
        dataset.sources_for(bbox),
        geometry,
        weights,
        dataset.coverage,
        notices,
    )


def _enclosing_bbox(bboxes: list[list[float]]) -> list[float]:
    """[W, S, E, N] around every given bbox."""
    return [
        min(bbox[0] for bbox in bboxes),
        min(bbox[1] for bbox in bboxes),
        max(bbox[2] for bbox in bboxes),
        max(bbox[3] for bbox in bboxes),
    ]


def _cell_mask(
    geometry: BaseGeometry,
    window_transform: Affine,
    grid_shape: tuple[int, int],
    all_touched: bool = False,
    geojson_cache: dict[int, dict] | None = None,
) -> np.ndarray:
    """Inside cells of `geometry` on the grid; the GeoJSON is reused across grid shapes."""
    if geojson_cache is None:
        geojson: dict = mapping(geometry)
    else:
        key = id(geometry)
        cached = geojson_cache.get(key)
        if cached is None:
            cached = mapping(geometry)
            geojson_cache[key] = cached

        geojson = cached
    return geometry_mask(
        [geojson], grid_shape, window_transform, invert=True, all_touched=all_touched
    )
