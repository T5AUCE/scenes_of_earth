"""Merge the pieces of a scene into its manifest, reading their JSON and almost no arrays.

The manifest is the scene's scene.json. Each layer names the piece that holds its arrays and a
series lists the yearly chunks that hold its steps. Statistics, colour stops, area means, and
notices cover the requested steps only, merged from the per-step statistics that the chunks keep.
"""

import json
import os
from pathlib import Path
from typing import NamedTuple

import zarr

from . import __version__
from .areas import Area, unwrap
from .bundle import (
    MANIFEST_FILE,
    MANIFEST_VERSION,
    JsonObject,
    array_blocks,
    boundary_block,
    credits,
    land_block,
    land_fields,
    validate,
)
from .bundle_validation import AREA_WEIGHTS_NAME, MASK_RULE
from .piece_builders import GAPS_NAME
from .piece_store import PIECES_DIR_NAME, STORE_NAME, TEMP_DIR_NAME, PieceStore
from .recipe import ChunkRecipe, LayerRecipe, SceneRecipe
from .sources import FROM_FALLBACK, REQUEST_STEP, SOURCES, SeriesDataset
from .step_statistics import merged_statistics, stop_quantiles

# A count that covers whole calendar years can exceed the months that the scene shows.
YEAR_COUNT_NOTE = " The count covers every month of the calendar years that the period touches."


class _CellCounts(NamedTuple):
    fallback: int  # cells that took a fallback value in any step
    missing: int  # cells that no source filled in some step


def write_manifest(scenes_dir: Path | str, manifest: JsonObject) -> int:
    """Publish the manifest as its scene's scene.json, replacing an older file, and return its size.

    The file is written aside and renamed, so a reader sees the old file or the whole new one.
    """
    scenes_dir = Path(scenes_dir)
    scene_dir = scenes_dir / manifest["id"]
    scene_dir.mkdir(parents=True, exist_ok=True)

    temp_path = scenes_dir / TEMP_DIR_NAME / f"scene-{manifest['id']}.json"
    temp_path.parent.mkdir(exist_ok=True)
    temp_path.write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    size = temp_path.stat().st_size
    os.replace(temp_path, scene_dir / MANIFEST_FILE)

    return size


def has_manifest(scenes_dir: Path | str, scene_id: str) -> bool:
    """Whether the scene has a manifest of the current format.

    A scene.json of an older format counts as missing, so the scene is built again.
    """
    try:
        manifest = json.loads((Path(scenes_dir) / scene_id / MANIFEST_FILE).read_text("utf-8"))
    except (OSError, ValueError):
        return False

    return isinstance(manifest, dict) and manifest.get("version") == MANIFEST_VERSION


def make_manifest(recipe: SceneRecipe, title: str, area: Area, store: PieceStore) -> JsonObject:
    """The scene.json 2.0 of a scene whose pieces are all in the store.

    Raises AreaError when a series layer has no value inside the area in the period, and
    RuntimeError when the manifest fails its own validation.
    """
    area_document = store.document(recipe.area_piece_id)
    layers = [_layer_block(layer, store) for layer in recipe.layers]
    layer_blocks = [layer["block"] for layer in layers]

    boundary = boundary_block(area) if area.named else None
    boundary_source = SOURCES[area.boundary["source"]] if area.named else None
    land_source = land_block(area) if area.land_version else None
    notices = [*area_document["notices"], *(note for layer in layers for note in layer["notices"])]

    manifest = {
        "version": MANIFEST_VERSION,
        "id": recipe.scene_id,
        "title": title,
        "generator": {"name": "soe", "version": __version__},
        "area": {
            "type": "boundary" if area.named else "polygon",
            "boundary": boundary,
            "crs": "EPSG:4326",
            "bbox": _enclosing_bbox(area, layer_blocks),
            "geometry_href": f"{_href(recipe.area_piece_id)}/area.geojson",
            "clipped_to_coverage": any(layer["clipped"] for layer in layers),
            **land_fields(area, land_source),
        },
        "period": _period_block(recipe),
        "layers": layer_blocks,
        "data": {"format": "zarr v3, gzip, sharded series, one consolidated store per piece"},
        "notices": {"limits": list(dict.fromkeys(notices))},
        "credits": credits(
            layer_blocks,
            boundary_source,
            any(layer.dataset.synthetic for layer in recipe.layers),
            land_source,
        ),
    }
    problems = validate(manifest)
    if problems:
        raise RuntimeError("Invalid manifest: " + "; ".join(problems))

    return manifest


def _layer_block(layer: LayerRecipe, store: PieceStore) -> JsonObject:
    """One layer of the manifest, with its notices and whether it was clipped to coverage."""
    dataset = layer.dataset
    document = store.document(layer.piece_id)
    grid = {
        key: value
        for key, value in document["grid"].items()
        if dataset.time_varying or key != "aggregation"
    }

    block: JsonObject = {
        "id": dataset.id,
        "title": dataset.title,
        "units": dataset.units,
        "time_varying": dataset.time_varying,
        "style": dict(dataset.style),
        "coverage": document["coverage"],
        "grid": grid,
        "mask": {
            "path": f"{dataset.id}/mask",
            "rule": MASK_RULE,
            "cells_inside": document["cells_inside"],
        },
        "data": {"href": f"{_href(layer.piece_id)}/{STORE_NAME}"},
        "time": None,
    }
    if dataset.tiles:
        block["tiles"] = dict(dataset.tiles)

    if dataset.time_varying:
        merged = _merge_series(layer, document, store)
    else:
        merged = _static_result(document)

    block.update(merged["block"])
    block["source"] = dict(merged["sources"][0])
    block["arrays"] = array_blocks(dataset, {"fallback_used": merged["fallback_used"]})

    fallback_sources = merged["sources"][1:]
    if merged["fallback_used"]:
        fallback_sources = [*fallback_sources, dataset.fallback.source]

    if fallback_sources:
        block["fallback_sources"] = [dict(source) for source in fallback_sources]

    return {
        "block": block,
        "notices": [*document["notices"], *merged["notices"]],
        "clipped": document["clipped"],
    }


def _merge_series(layer: LayerRecipe, document: JsonObject, store: PieceStore) -> JsonObject:
    """The time axis, statistics, area means, and notices of a series over its requested steps."""
    dataset = layer.dataset
    grid_id = layer.piece_id
    chunk_documents = {chunk.year: store.document(chunk.piece_id) for chunk in layer.chunks}
    for chunk_document in chunk_documents.values():
        if chunk_document["grid_piece"] != grid_id:
            raise RuntimeError(f"{dataset.id}: a chunk was made for another grid")

    by_date = {step["date"]: step for chunk in chunk_documents.values() for step in chunk["steps"]}
    steps = [by_date[date] for date in layer.steps]

    # The sources depend on the bbox the layer reads, and some datasets remember it for notices.
    sources = dataset.sources_for(document["grid"]["bbox"])
    cell_counts = _chunk_cell_counts(layer, store) if dataset.fallback is not None else None
    fallback_used = cell_counts is not None and (
        cell_counts.fallback > 0 or any(step["filled_stored"] for step in steps)
    )
    stats = merged_statistics(steps)
    style = {**dataset.style, "stops": dataset.stops(stats, stop_quantiles(steps))}

    block = {
        "style": style,
        "stats": stats,
        "area_series": _area_series(steps, dataset),
        "time": {
            "step": dataset.step,
            "end": dataset.period_end(layer.steps[-1]),
            "method": dataset.cell_method,
            "count": len(layer.steps),
            "path": f"{dataset.id}/time",
            "values": layer.steps,
            "chunks": _chunk_blocks(layer),
        },
    }
    notices = dataset.notices(document["grid"]["bbox"], layer.steps)
    if dataset.fallback is not None:
        notices += _fallback_notices(layer, document, steps, cell_counts, sources[0])

    return {"block": block, "sources": sources, "fallback_used": fallback_used, "notices": notices}


def _area_series(steps: list[JsonObject], dataset: SeriesDataset) -> JsonObject:
    series = {
        "statistic": "mean",
        "weights": AREA_WEIGHTS_NAME,
        "values": [step["area_mean"] for step in steps],
        "valid_fraction": [step["valid_fraction"] for step in steps],
    }
    if dataset.fallback is not None:
        series["fallback_fraction"] = [step["fallback_fraction"] for step in steps]

    return series


def _chunk_blocks(layer: LayerRecipe) -> list[JsonObject]:
    """Which requested steps each chunk holds, with the step it starts at and its offset in it."""
    blocks = []
    first = 0
    for chunk in layer.chunks:
        requested = [step for step in chunk.steps if step in layer.steps]
        blocks.append(
            {
                "href": f"{_href(chunk.piece_id)}/{STORE_NAME}",
                "first": first,
                "count": len(requested),
                "offset": chunk.steps.index(requested[0]),
            }
        )
        first += len(requested)

    return blocks


def _fallback_notices(
    layer: LayerRecipe,
    document: JsonObject,
    steps: list[JsonObject],
    cell_counts: _CellCounts,
    main_source: JsonObject,
) -> list[str]:
    """Notices about the cells that took fallback values or that no source filled."""
    dataset = layer.dataset
    inside = document["cells_inside"]

    notices = []
    if cell_counts.fallback:
        notice = dataset.fallback.notice.format(filled=cell_counts.fallback, inside=inside)
        notices.append(f"{notice} {_partial_fill_note(main_source)}")
        filled_flags = [step["filled_in_area"] for step in steps]
        notices += dataset.fallback_notices(layer.steps, filled_flags)

    if cell_counts.missing:
        notices.append(
            f"{dataset.title} has no value from either source in {cell_counts.missing} of "
            f"{inside} cells in some months.{YEAR_COUNT_NOTE}"
        )

    return notices


def _partial_fill_note(main_source: JsonObject) -> str:
    return (
        f"These cells lack {main_source['name']} data at some dates in the calendar years that "
        "the period touches and are filled from ERA5 at those dates."
    )


def _chunk_cell_counts(layer: LayerRecipe, store: PieceStore) -> _CellCounts:
    """Count the cells over all the layer's chunks, which cover whole calendar years."""
    codes, gaps = None, None
    for chunk in layer.chunks:
        group = _chunk_group(chunk, store)[layer.dataset.id]
        chunk_codes, chunk_gaps = group["source"][...], group[GAPS_NAME][...]
        codes = chunk_codes if codes is None else codes | chunk_codes
        gaps = chunk_gaps if gaps is None else gaps | chunk_gaps

    return _CellCounts(int(((codes & FROM_FALLBACK) != 0).sum()), int(gaps.sum()))


def _chunk_group(chunk: ChunkRecipe, store: PieceStore) -> zarr.Group:
    return zarr.open_group(str(store.path(chunk.piece_id) / STORE_NAME), mode="r")


def _static_result(document: JsonObject) -> JsonObject:
    """What a static layer adds to its block, as its piece computed it."""
    result = document["result"]
    sources = document["sources"]
    if "used_sources" in result:
        sources = result["used_sources"] or sources[:1]

    block = {key: result[key] for key in ("stats", "distribution") if key in result}
    return {
        "block": block,
        "sources": sources,
        "fallback_used": False,
        "notices": result.get("notices", []),
    }


def _period_block(recipe: SceneRecipe) -> JsonObject | None:
    """The requested period as ISO dates with an exclusive end, or None without series."""
    if recipe.period is None:
        return None

    start, end = recipe.period
    return {"start": start, "end": end, "step": REQUEST_STEP}


def _enclosing_bbox(area: Area, layer_blocks: list[JsonObject]) -> list[float]:
    """[W, S, E, N] around every layer's grid and the area."""
    bboxes = [*(block["grid"]["bbox"] for block in layer_blocks), list(unwrap(area.geom).bounds)]
    return [
        min(bbox[0] for bbox in bboxes),
        min(bbox[1] for bbox in bboxes),
        max(bbox[2] for bbox in bboxes),
        max(bbox[3] for bbox in bboxes),
    ]


def _href(piece_id: str) -> str:
    """The directory of a piece as the manifest names it, relative to the manifest's own."""
    return f"../{PIECES_DIR_NAME}/{piece_id}"
