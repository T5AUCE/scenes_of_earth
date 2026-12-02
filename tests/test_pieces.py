"""Test that pieces are built once, reused across scenes, and merged into a valid manifest."""

import json
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
import zarr
from shapely.geometry import Polygon, box

from soe import scene_pieces
from soe.areas import Area
from soe.bundle import MANIFEST_VERSION, validate
from soe.manifest import make_manifest
from soe.piece_store import DOCUMENT_NAME, STORE_NAME, PieceStore
from soe.recipe import SceneRecipe
from soe.scene_pieces import SourceChanged, build_pieces
from soe.sources import SOURCES
from tests.helpers import (
    BOUNDARY,
    LAND_COVER,
    NAIROBI,
    RAIN,
    TERRAIN,
    EmptyFallbackSource,
    rain_with_gaps,
    recipe_of,
)

AREA = Area(NAIROBI, BOUNDARY)


@pytest.fixture
def store(tmp_path):
    return PieceStore(tmp_path)


def build(store: PieceStore, recipe: SceneRecipe, area: Area = AREA) -> None:
    build_pieces(recipe, area, store, lambda fraction, stage: None)


def count_writes(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record the kind of every piece that the builders write."""
    written = []
    for name, kind in (
        ("write_area_piece", "area"),
        ("write_static_piece", "static"),
        ("write_series_grid_piece", "series-grid"),
        ("write_chunk_piece", "chunk"),
    ):
        real = getattr(scene_pieces, name)

        def spy(
            *args: object, _real: Callable[..., None] = real, _kind: str = kind, **kwargs: object
        ) -> None:
            written.append(_kind)
            return _real(*args, **kwargs)

        monkeypatch.setattr(f"soe.scene_pieces.{name}", spy)

    return written


def test_every_piece_of_a_scene_is_published_with_its_document(store):
    recipe = recipe_of(AREA, [TERRAIN, LAND_COVER, RAIN])

    build(store, recipe)

    ids = [recipe.area_piece_id] + [layer.piece_id for layer in recipe.layers]
    ids += [chunk.piece_id for layer in recipe.layers for chunk in layer.chunks]
    for piece_id in ids:
        assert (store.path(piece_id) / DOCUMENT_NAME).is_file()
        assert store.document(piece_id)["id"] == piece_id

    assert (store.path(recipe.area_piece_id) / "area.geojson").is_file()
    assert (store.path(recipe.layers[0].piece_id) / STORE_NAME / "zarr.json").is_file()


def test_a_second_scene_with_one_more_layer_builds_only_the_new_pieces(store, monkeypatch):
    build(store, recipe_of(AREA, [TERRAIN]))

    written = count_writes(monkeypatch)
    build(store, recipe_of(AREA, [TERRAIN, RAIN]))

    assert written == ["series-grid", "chunk"]


def test_a_scene_of_known_pieces_builds_and_plans_nothing(store, monkeypatch):
    recipe = recipe_of(AREA, [TERRAIN, RAIN])
    build(store, recipe)

    def refuse(*args, **kwargs):
        raise AssertionError("planned")

    monkeypatch.setattr("soe.scene_pieces.plan_area", refuse)
    monkeypatch.setattr("soe.scene_pieces.plan_layer", refuse)

    build(store, recipe)


def test_another_period_of_the_same_year_reuses_every_piece(store, monkeypatch):
    build(store, recipe_of(AREA, [TERRAIN, RAIN], "2015-01", "2015-06"))

    written = count_writes(monkeypatch)
    build(store, recipe_of(AREA, [TERRAIN, RAIN], "2015-03", "2015-09"))

    assert written == []


def test_another_year_builds_only_that_years_chunk(store, monkeypatch):
    build(store, recipe_of(AREA, [RAIN], "2015-01", "2015-06"))

    written = count_writes(monkeypatch)
    build(store, recipe_of(AREA, [RAIN], "2015-10", "2016-03"))

    assert written == ["chunk"]


def test_failed_piece_leaves_nothing_behind(store, monkeypatch, tmp_path):
    recipe = recipe_of(AREA, [TERRAIN, RAIN])

    def fail(temp_dir, *args, **kwargs):
        (temp_dir / "partial").write_text("x")
        raise OSError("disk full")

    monkeypatch.setattr("soe.scene_pieces.write_chunk_piece", fail)
    with pytest.raises(OSError, match="disk full"):
        build(store, recipe)

    chunk = recipe.layers[1].chunks[0]
    assert not store.exists(chunk.piece_id)
    assert not list((tmp_path / ".tmp").iterdir())
    assert store.exists(recipe.layers[0].piece_id)


def test_pieces_wanted_twice_at_once_are_built_once(store):
    calls = []
    started, release = threading.Event(), threading.Event()

    def write(temp_dir: Path) -> None:
        calls.append(temp_dir)
        started.set()
        release.wait(5)
        (temp_dir / DOCUMENT_NAME).write_text("{}")

    with ThreadPoolExecutor(2) as executor:
        first = executor.submit(store.ensure, "a" * 20, write)
        started.wait(5)
        second = executor.submit(store.ensure, "a" * 20, write)
        release.set()
        results = [first.result(5), second.result(5)]

    assert results == [True, False]
    assert len(calls) == 1


def test_store_keeps_no_lock_once_a_piece_is_published(store):
    store.ensure("a" * 20, lambda temp_dir: (temp_dir / DOCUMENT_NAME).write_text("{}"))
    store.ensure("a" * 20, lambda temp_dir: None)

    assert store._locks == {}


def test_chunk_whose_local_data_changed_is_not_published(store, monkeypatch):
    recipe = recipe_of(AREA, [RAIN])
    monkeypatch.setattr(type(RAIN), "local_revision", lambda self, steps: "replaced", raising=False)

    with pytest.raises(SourceChanged):
        build(store, recipe)

    assert not store.exists(recipe.layers[0].chunks[0].piece_id)


def test_each_piece_credits_its_own_sources(store):
    recipe = recipe_of(AREA, [TERRAIN, RAIN])
    build(store, recipe)

    for layer in recipe.layers:
        root = zarr.open_group(store.path(layer.piece_id) / STORE_NAME, mode="r")
        sources = store.document(layer.piece_id)["sources"]
        assert root.attrs["credits"]["lines"] == [sources[0]["attribution"]]


def test_manifest_statistics_match_the_values_the_chunks_hold(store):
    recipe = recipe_of(AREA, [TERRAIN, RAIN], "2015-01", "2015-12")
    build(store, recipe)
    layer = recipe.layers[1]

    manifest = make_manifest(recipe, "Test", AREA, store)
    rain = {layer["id"]: layer for layer in manifest["layers"]}["chirps_monthly"]
    grid = zarr.open_group(store.path(layer.piece_id) / STORE_NAME, mode="r")["chirps_monthly"]
    chunk = zarr.open_group(store.path(layer.chunks[0].piece_id) / STORE_NAME, mode="r")
    raw = chunk["chirps_monthly/precip"][...][:, grid["mask"][...] == 1]
    values = raw * chunk["chirps_monthly/precip"].attrs["scale_factor"]

    assert manifest["version"] == MANIFEST_VERSION
    assert rain["stats"]["min"] == pytest.approx(values.min(), abs=0.1)
    assert rain["stats"]["max"] == pytest.approx(values.max(), abs=0.1)
    assert rain["stats"]["mean"] == pytest.approx(values.mean(), rel=0.01)
    assert rain["time"]["count"] == len(rain["area_series"]["values"]) == 12
    assert (
        manifest["credits"]["lines"][0]
        == store.document(recipe.layers[0].piece_id)["sources"][0]["attribution"]
    )
    assert validate(manifest) == []


def test_manifest_statistics_follow_the_requested_months_over_the_same_pieces(store):
    wet_first = recipe_of(AREA, [RAIN], "2015-01", "2015-02")
    later = recipe_of(AREA, [RAIN], "2015-07", "2015-09")
    build(store, wet_first)

    first = make_manifest(wet_first, "T", AREA, store)["layers"][0]
    second = make_manifest(later, "T", AREA, store)["layers"][0]

    assert first["time"]["count"] == 2 and second["time"]["count"] == 3
    assert first["stats"] != second["stats"]
    assert len(second["area_series"]["values"]) == 3


def test_manifest_lists_the_chunks_in_order_with_where_each_step_lies(store):
    recipe = recipe_of(AREA, [RAIN], "2014-11", "2015-02")
    build(store, recipe)

    time = make_manifest(recipe, "T", AREA, store)["layers"][0]["time"]

    assert time["count"] == 4
    assert [(chunk["first"], chunk["count"], chunk["offset"]) for chunk in time["chunks"]] == [
        (0, 2, 10),
        (2, 2, 0),
    ]
    assert all(chunk["href"].startswith("../pieces/") for chunk in time["chunks"])


def test_manifest_names_the_pieces_of_the_area_and_each_layer(store):
    recipe = recipe_of(AREA, [TERRAIN, RAIN])
    build(store, recipe)

    manifest = make_manifest(recipe, "T", AREA, store)

    assert manifest["area"]["geometry_href"] == f"../pieces/{recipe.area_piece_id}/area.geojson"
    hrefs = {layer["id"]: layer["data"]["href"] for layer in manifest["layers"]}
    assert hrefs["terrain"] == f"../pieces/{recipe.layers[0].piece_id}/{STORE_NAME}"


def test_manifest_credits_are_the_union_of_the_pieces(store):
    recipe = recipe_of(AREA, [TERRAIN, LAND_COVER, RAIN])
    build(store, recipe)

    lines = make_manifest(recipe, "T", AREA, store)["credits"]["lines"]

    for layer in recipe.layers:
        for source in store.document(layer.piece_id)["sources"]:
            assert source["attribution"] in lines


def test_manifest_counts_fallback_cells_over_the_years_the_period_touches(store):
    rain = rain_with_gaps(lambda step: [(3, 4), (5, 6)] if step < "2015-08" else [(7, 8)])
    recipe = recipe_of(AREA, [rain], "2015-01", "2015-03")
    build(store, recipe)

    manifest = make_manifest(recipe, "T", AREA, store)

    notice = manifest["notices"]["limits"][-1]
    assert "in 3 of 400 cells" in notice
    assert notice.endswith(
        "lack CHIRPS v3.0 monthly data at some dates in the calendar years that the period "
        "touches and are filled from ERA5 at those dates."
    )
    layer = manifest["layers"][0]
    assert [source["name"] for source in layer["fallback_sources"]] == [SOURCES["era5"]["name"]]
    assert "source" in layer["arrays"]


def test_manifest_credits_the_fallback_whenever_the_notice_counts_its_cells(store):
    rain = rain_with_gaps(lambda step: [(3, 4)] if step >= "2015-08" else [])
    recipe = recipe_of(AREA, [rain], "2015-01", "2015-03")
    build(store, recipe)

    manifest = make_manifest(recipe, "T", AREA, store)

    layer = manifest["layers"][0]
    assert "in 1 of 400 cells" in manifest["notices"]["limits"][-1]
    assert [source["name"] for source in layer["fallback_sources"]] == [SOURCES["era5"]["name"]]
    assert SOURCES["era5"]["attribution"] in manifest["credits"]["lines"]


def test_manifest_of_a_series_that_used_no_fallback_carries_no_trace_of_it(store):
    recipe = recipe_of(AREA, [rain_with_gaps(lambda step: [])])
    build(store, recipe)

    manifest = make_manifest(recipe, "T", AREA, store)

    layer = manifest["layers"][0]
    assert "source" not in layer["arrays"] and "fallback_sources" not in layer
    assert manifest["notices"]["limits"] == []


def test_manifest_counts_cells_that_no_source_filled(store):
    rain = rain_with_gaps(lambda step: [(3, 4)], EmptyFallbackSource())
    recipe = recipe_of(AREA, [rain])
    build(store, recipe)

    notices = make_manifest(recipe, "T", AREA, store)["notices"]["limits"]

    assert notices[0].startswith("Rainfall has no value from either source in 1 of 400 cells")


def test_a_drawn_triangle_gets_the_same_area_piece_for_any_layers(store):
    triangle = Area(Polygon([(36.5, -1.5), (37.5, -1.5), (37.5, -0.5)]))
    first = recipe_of(triangle, [TERRAIN])
    second = recipe_of(triangle, [RAIN])
    build(store, first, triangle)
    build(store, second, triangle)

    outline = json.loads((store.path(first.area_piece_id) / "area.geojson").read_text())

    assert first.area_piece_id == second.area_piece_id
    assert outline["properties"]["name"] == "Drawn area"
    assert box(36.5, -1.5, 37.5, -0.5).contains(Polygon(outline["geometry"]["coordinates"][0]))


def test_manifest_with_a_gap_between_its_chunks_is_invalid(store):
    recipe = recipe_of(AREA, [RAIN], "2014-11", "2015-02")
    build(store, recipe)
    manifest = make_manifest(recipe, "T", AREA, store)

    manifest["layers"][0]["time"]["chunks"][1]["first"] = 3

    assert "chirps_monthly: time.chunks must follow each other without gaps" in validate(manifest)


def test_manifest_layer_without_a_piece_href_is_invalid(store):
    recipe = recipe_of(AREA, [TERRAIN])
    build(store, recipe)
    manifest = make_manifest(recipe, "T", AREA, store)

    del manifest["layers"][0]["data"]

    assert "terrain: data.href must name the layer's piece" in validate(manifest)
