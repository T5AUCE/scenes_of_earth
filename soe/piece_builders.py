"""Write the pieces of a scene: the outline, static layers, series grids and yearly chunks.

Each function fills an empty directory, and the piece store publishes it whole. A piece
carries its own sources and notices in piece.json, so it is attributed even when fetched alone.
"""

import json
import warnings
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from itertools import groupby, pairwise
from operator import itemgetter
from pathlib import Path

import numpy as np
import shapely
import zarr
from shapely.geometry import MultiLineString, MultiPolygon, mapping
from shapely.geometry.base import BaseGeometry

from . import __version__
from .areas import Area, simplify_for_display, unwrap
from .bundle import JsonObject, validate_piece
from .land import OUTLINE_PRECISION_DEG
from .layer_writer import (
    BATCH_SIZE,
    MONTH_LABEL_CHARS,
    LayerProgress,
    Provenance,
    choose_worker_count,
    create_time_array,
    read_batch,
    read_static_dataset,
    role_attributes,
    write_array,
    write_coordinates_and_mask,
    write_static_arrays,
    write_time_coordinate,
)
from .piece_ids import PIECE_FORMAT
from .piece_store import DOCUMENT_NAME, STORE_NAME
from .plan import MASK_INSIDE, LayerPlan
from .recipe import ChunkRecipe
from .sources import FROM_FALLBACK, FROM_MAIN, SOURCE_ROLE, SeriesDataset, StaticDataset
from .statistics import AreaSeriesAccumulator
from .step_statistics import step_sketch
from .zarr_encoding import encode_values

OUTLINE_CELL_DEG = 0.001  # parts of a land outline smaller than a cell of this size are dropped
OUTLINE_TOLERANCE_DEG = 0.0005  # simplification of an outline that was not cut to land
DRAWN_AREA_NAME = "Drawn area"

GAPS_NAME = "gaps"  # array of cells that lacked a value in some step of a chunk


def write_area_piece(temp_dir: Path, piece_id: str, area: Area, notices: list[str]) -> None:
    """Write the outline of the area as GeoJSON, with the runs of it that lie on land borders."""
    outline = _land_outline(area) if area.land_version else _display_outline(area)
    name = area.boundary["name"] if area.named else DRAWN_AREA_NAME
    properties: JsonObject = {"name": name}
    if area.borders is not None:
        disputed = area.disputed if area.disputed is not None else MultiLineString()
        properties["border_runs"] = border_runs(outline, area.borders, disputed)

    feature = {"type": "Feature", "properties": properties, "geometry": mapping(outline)}
    (temp_dir / "area.geojson").write_text(json.dumps(feature), encoding="utf-8")
    _write_document(
        temp_dir, {**_header("area", piece_id), "bbox": list(outline.bounds), "notices": notices}
    )


def write_static_piece(
    temp_dir: Path,
    piece_id: str,
    dataset: StaticDataset,
    layer_plan: LayerPlan,
    cache_dir: Path,
    progress: LayerProgress,
) -> None:
    """Read a static layer and write its arrays, with its statistics in piece.json."""
    arrays, result = read_static_dataset(dataset, layer_plan, cache_dir, progress)
    root, layer_group = _create_store(temp_dir, dataset.id)
    write_coordinates_and_mask(layer_group, layer_plan)
    write_static_arrays(layer_group, dataset, layer_plan, arrays, result)

    _finish_store(root, temp_dir, _static_sources(result, layer_plan))
    _write_document(
        temp_dir, {**_header("static", piece_id), **_layer_document(layer_plan), "result": result}
    )


def write_series_grid_piece(
    temp_dir: Path, piece_id: str, dataset: SeriesDataset, layer_plan: LayerPlan
) -> None:
    """Write the cell coordinates and mask that every chunk of a series layer shares."""
    root, layer_group = _create_store(temp_dir, dataset.id)
    write_coordinates_and_mask(layer_group, layer_plan)
    _finish_store(root, temp_dir, layer_plan.sources)
    _write_document(temp_dir, {**_header("series-grid", piece_id), **_layer_document(layer_plan)})


def write_chunk_piece(
    temp_dir: Path,
    piece_id: str,
    dataset: SeriesDataset,
    layer_plan: LayerPlan,
    chunk: ChunkRecipe,
    grid_piece_id: str,
    progress: LayerProgress,
) -> None:
    """Read one year of a series layer and write its steps and their per-step statistics."""
    chunk_plan = replace(layer_plan, steps=chunk.steps)
    root, layer_group = _create_store(temp_dir, dataset.id)
    write_time_coordinate(layer_group, chunk.steps)

    steps, provenance = _write_steps(layer_group, dataset, chunk_plan, progress)
    if dataset.fallback is not None:
        _write_source_arrays(layer_group, provenance)

    _finish_store(root, temp_dir, _chunk_sources(dataset, chunk_plan, provenance))
    _write_document(
        temp_dir,
        {
            **_header("chunk", piece_id),
            "dataset": dataset.id,
            "year": chunk.year,
            "grid_piece": grid_piece_id,
            "steps": steps,
        },
    )


def _land_outline(area: Area) -> BaseGeometry:
    """The outline of an area cut to land, without parts smaller than OUTLINE_CELL_DEG.

    The largest part stays, so an area of islets keeps an outline.
    """
    parts = sorted(shapely.get_parts(area.display), key=lambda part: part.area, reverse=True)
    kept = [part for part in parts if part.area >= OUTLINE_CELL_DEG**2] or parts[:1]

    return shapely.set_precision(MultiPolygon(kept), OUTLINE_PRECISION_DEG)


def _display_outline(area: Area) -> BaseGeometry:
    return simplify_for_display(unwrap(area.geom), OUTLINE_TOLERANCE_DEG)


def border_runs(
    outline: BaseGeometry, solid: BaseGeometry, disputed: BaseGeometry
) -> list[list[int]]:
    """The stretches of the written outline on land borders, as `[ring, first, last, disputed]`.

    Rings are counted in the order `area.geojson` lists them, over its polygons in order and
    within each polygon the exterior ring first and then its holes. `first` and `last` are
    vertex indexes into that ring's coordinate array, `last` included and never below `first`, so
    the run is `coordinates[first : last + 1]`. A run never passes the end of its ring, so a
    border that crosses the ring's start becomes two runs. `disputed` is 1 for a border along a
    disputed line and 0 otherwise. The coordinates are the ones written, so the run is found by
    a segment between two outline vertices that the border lines also hold, after the same
    rounding.
    """
    kinds = _border_segment_kinds(solid, disputed)
    polygons = shapely.get_parts(outline)
    rings = [ring for polygon in polygons for ring in (polygon.exterior, *polygon.interiors)]

    runs = []
    for ring_index, ring in enumerate(rings):
        segments = pairwise(tuple(vertex) for vertex in ring.coords)
        segment_kinds = [kinds.get(_segment_key(start, end)) for start, end in segments]
        for kind, group in groupby(enumerate(segment_kinds), key=itemgetter(1)):
            if kind is not None:
                indexes = [index for index, _ in group]
                runs.append([ring_index, indexes[0], indexes[-1] + 1, kind])

    return runs


def _border_segment_kinds(
    solid: BaseGeometry, disputed: BaseGeometry
) -> dict[tuple[tuple[float, ...], ...], int]:
    """Each rounded border segment, keyed by its two vertices, with 1 when it is disputed."""
    kinds = {}
    for lines, kind in ((solid, 0), (disputed, 1)):
        for line in shapely.get_parts(shapely.set_precision(lines, OUTLINE_PRECISION_DEG)):
            for start, end in pairwise(tuple(vertex) for vertex in line.coords):
                kinds[_segment_key(start, end)] = kind

    return kinds


def _segment_key(start: tuple[float, ...], end: tuple[float, ...]) -> tuple[tuple[float, ...], ...]:
    """The segment's vertices in a fixed order, so either direction finds it."""
    return tuple(sorted((start, end)))


def _create_store(temp_dir: Path, dataset_id: str) -> tuple[zarr.Group, zarr.Group]:
    """The Zarr root of a piece, and the group of the layer inside it."""
    root = zarr.open_group(str(temp_dir / STORE_NAME), mode="w", zarr_format=3)
    return root, root.create_group(dataset_id)


def _finish_store(root: zarr.Group, temp_dir: Path, sources: list[JsonObject]) -> None:
    """Credit the sources in the store's attributes, then write its consolidated metadata."""
    lines = list(dict.fromkeys(source["attribution"] for source in sources))
    root.attrs.update(
        {"conventions": "CF-1.8", "generator": f"soe {__version__}", "credits": {"lines": lines}}
    )
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="Consolidated metadata is currently not part")
        zarr.consolidate_metadata(str(temp_dir / STORE_NAME))


def _header(kind: str, piece_id: str) -> JsonObject:
    return {"kind": kind, "id": piece_id, "format": PIECE_FORMAT, "generator": __version__}


def _layer_document(layer_plan: LayerPlan) -> JsonObject:
    """The facts of a layer's grid that a scene merges into its layer block."""
    height, width = layer_plan.shape
    return {
        "grid": {
            "crs": "EPSG:4326",
            "bbox": layer_plan.bbox,
            "res": layer_plan.res,
            "nx": width,
            "ny": height,
            "aggregation": layer_plan.factor,
        },
        "cells_inside": layer_plan.cells_inside,
        "coverage": list(layer_plan.coverage),
        "clipped": layer_plan.clipped,
        "sources": layer_plan.sources,
        "notices": layer_plan.notices,
    }


def _write_document(temp_dir: Path, document: JsonObject) -> None:
    problems = validate_piece(document)
    if problems:
        raise RuntimeError("Invalid piece: " + "; ".join(problems))

    (temp_dir / DOCUMENT_NAME).write_text(json.dumps(document, indent=1), encoding="utf-8")


def _write_steps(
    layer_group: zarr.Group, dataset: SeriesDataset, layer_plan: LayerPlan, progress: LayerProgress
) -> tuple[list[JsonObject], Provenance]:
    """Write the chunk's steps in batches; return each step's statistics and the provenance."""
    steps = layer_plan.steps
    spec = dataset.roles["value"]
    area_mask = layer_plan.mask == MASK_INSIDE
    stored_mask = layer_plan.mask != 0

    series = create_time_array(layer_group, dataset, spec, layer_plan)
    sketches = []
    area_accumulator = AreaSeriesAccumulator(layer_plan.area_weights, dataset.fallback is not None)
    provenance = Provenance(area_mask, stored_mask, len(steps))

    with ThreadPoolExecutor(max_workers=choose_worker_count(layer_plan)) as executor:
        for batch_start in range(0, len(steps), BATCH_SIZE):
            batch_steps = steps[batch_start : batch_start + BATCH_SIZE]
            raster_batch, filled_batch = read_batch(executor, dataset, layer_plan, batch_steps)

            sketches += [step_sketch(raster, area_mask) for raster in raster_batch]
            # Area means use decoded values before packing, so quantizing never shapes them.
            area_accumulator.add(raster_batch, filled_batch)
            provenance.add(batch_start, raster_batch, filled_batch)

            batch_end = batch_start + len(batch_steps)
            series[batch_start:batch_end] = encode_values(
                np.where(stored_mask, raster_batch, np.nan),
                spec.dtype,
                spec.scale,
                spec.offset,
                spec.fill,
            )
            last_month = steps[batch_end - 1][:MONTH_LABEL_CHARS]
            progress(batch_end / len(steps), f"{dataset.title} {last_month}")

    return _step_documents(steps, sketches, area_accumulator.finish(), provenance), provenance


def _step_documents(
    steps: list[str], sketches: list[JsonObject], area_series: JsonObject, provenance: Provenance
) -> list[JsonObject]:
    """One document per step with its value statistics, area mean and fallback flags."""
    documents = []
    for index, step in enumerate(steps):
        document = {
            "date": step,
            **sketches[index],
            "area_mean": area_series["values"][index],
            "valid_fraction": area_series["valid_fraction"][index],
            "filled_in_area": provenance.step_filled[index],
            "filled_stored": provenance.step_filled_stored[index],
        }
        if "fallback_fraction" in area_series:
            document["fallback_fraction"] = area_series["fallback_fraction"][index]

        documents.append(document)

    return documents


def _write_source_arrays(layer_group: zarr.Group, provenance: Provenance) -> None:
    """Write which source gave each cell's values, and the cells that lacked a value at times."""
    write_array(
        layer_group,
        SOURCE_ROLE.name,
        provenance.codes(),
        ["lat", "lon"],
        {
            **role_attributes(SOURCE_ROLE),
            "flag_values": [FROM_MAIN, FROM_FALLBACK, FROM_MAIN | FROM_FALLBACK],
            "flag_meanings": "main fallback main_and_fallback",
        },
        SOURCE_ROLE.fill,
    )
    write_array(
        layer_group,
        GAPS_NAME,
        provenance.gaps(),
        ["lat", "lon"],
        {"long_name": "1 where the cell had no value from either source in some step"},
        0,
    )


def _static_sources(result: JsonObject, layer_plan: LayerPlan) -> list[JsonObject]:
    """The sources a static layer used, which a layer with regional sources reports itself."""
    if "used_sources" in result:
        return result["used_sources"] or layer_plan.sources[:1]

    return layer_plan.sources


def _chunk_sources(
    dataset: SeriesDataset, layer_plan: LayerPlan, provenance: Provenance
) -> list[JsonObject]:
    """The sources of the chunk's values, with the fallback only when it gave a stored value."""
    if provenance.fallback_used:
        return [*layer_plan.sources, dataset.fallback.source]

    return layer_plan.sources
