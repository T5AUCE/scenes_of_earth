"""Test that piece and scene ids come from content alone, with no plan and no read."""

from dataclasses import replace

import pytest

from soe import piece_ids
from soe.areas import AreaError
from soe.recipe import chunk_steps, make_recipe, revision_key
from soe.sources import RealSource, SyntheticSource, make_registry
from tests.helpers import LAND_COVER, RAIN, TERRAIN, scene_id_of

NAIROBI_BBOX = (36.0, -2.0, 38.0, 0.0)
REVISIONS = {revision_key("chirps_monthly", year): ("remote", "local") for year in (2014, 2015)}


def make(datasets, period=("2015-01-01", "2015-07-01"), revisions=REVISIONS, geometry_id="g"):
    return make_recipe(geometry_id, NAIROBI_BBOX, datasets, period, revisions)


def layer_ids(recipe):
    return {layer.dataset.id: layer.piece_id for layer in recipe.layers}


def test_static_piece_id_is_the_same_for_every_period_and_layer_set():
    alone = make([TERRAIN], None)
    with_rain = make([TERRAIN, RAIN])
    other_months = make([RAIN, TERRAIN], ("2014-03-01", "2014-05-01"))

    assert layer_ids(alone)["terrain"] == layer_ids(with_rain)["terrain"]
    assert layer_ids(alone)["terrain"] == layer_ids(other_months)["terrain"]
    assert alone.area_piece_id == with_rain.area_piece_id


def test_series_grid_piece_id_is_the_same_for_every_period():
    first = make([RAIN], ("2015-01-01", "2015-07-01"))
    second = make([RAIN], ("2014-03-01", "2015-02-01"))

    assert layer_ids(first)["chirps_monthly"] == layer_ids(second)["chirps_monthly"]


def test_scene_id_changes_with_the_pieces_and_the_period():
    base = make([TERRAIN, RAIN])

    assert make([TERRAIN]).scene_id != base.scene_id
    assert make([TERRAIN, RAIN], ("2015-01-01", "2015-06-01")).scene_id != base.scene_id
    assert make([TERRAIN, RAIN], geometry_id="other").scene_id != base.scene_id


def test_a_year_that_two_periods_share_gets_one_chunk_id():
    short = make([RAIN], ("2015-01-01", "2015-07-01"))
    longer = make([RAIN], ("2014-06-01", "2015-07-01"))

    short_chunk = short.layers[0].chunks[0]
    shared = next(chunk for chunk in longer.layers[0].chunks if chunk.year == 2015)

    assert shared.piece_id == short_chunk.piece_id
    assert [chunk.year for chunk in longer.layers[0].chunks] == [2014, 2015]


def test_a_new_revision_renames_only_the_chunk_of_its_year():
    period = ("2014-06-01", "2015-07-01")
    before = make([RAIN], period)
    revised = {**REVISIONS, revision_key("chirps_monthly", 2015): ("remote", "newer")}
    after = make([RAIN], period, revised)

    before_chunks = {chunk.year: chunk.piece_id for chunk in before.layers[0].chunks}
    after_chunks = {chunk.year: chunk.piece_id for chunk in after.layers[0].chunks}

    assert after_chunks[2014] == before_chunks[2014]
    assert after_chunks[2015] != before_chunks[2015]
    assert after.layers[0].piece_id == before.layers[0].piece_id
    assert after.scene_id != before.scene_id


def test_chunk_holds_every_step_of_its_year_and_the_layer_the_requested_ones():
    recipe = make([RAIN], ("2015-03-01", "2015-05-01"))

    layer = recipe.layers[0]

    assert layer.steps == ["2015-03-01", "2015-04-01"]
    assert layer.chunks[0].steps == [f"2015-{month:02d}-01" for month in range(1, 13)]


def test_period_without_steps_is_refused_with_the_dataset_named():
    late_rain = replace(RAIN)
    late_rain.first = lambda: "2016-01-01"

    with pytest.raises(AreaError, match="chirps_monthly has no data in the requested period"):
        chunk_steps(late_rain, ("2015-01-01", "2015-02-01"))


@pytest.mark.parametrize("name", ["PIECE_FORMAT", "__version__"])
def test_changing_the_piece_format_or_the_generator_renames_the_pieces(monkeypatch, name):
    before = make([TERRAIN, RAIN])

    monkeypatch.setattr(f"soe.piece_ids.{name}", "next")
    after = make([TERRAIN, RAIN])

    assert after.scene_id != before.scene_id
    assert layer_ids(after)["terrain"] != layer_ids(before)["terrain"]
    assert after.area_piece_id != before.area_piece_id


def test_changing_the_terrain_tiles_url_renames_only_terrain_pieces(monkeypatch):
    def ids():
        datasets = [
            make_registry(SyntheticSource())[name] for name in ("terrain", "chirps_monthly")
        ]
        return layer_ids(make(datasets))

    hosted = ids()
    monkeypatch.setenv("SOE_TERRAIN_TILES", "../../terrain/v1/{z}/{x}/{y}.webp")
    moved = ids()

    assert moved["terrain"] != hosted["terrain"]
    assert moved["chirps_monthly"] == hosted["chirps_monthly"]


def test_synthetic_and_real_terrain_get_different_ids():
    synthetic = scene_id_of([make_registry(SyntheticSource())["terrain"]])
    real = scene_id_of([make_registry(RealSource())["terrain"]])

    assert synthetic != real


def test_fallback_source_version_renames_only_that_series():
    newer_source = {**RAIN.fallback.source, "version": "ERA5 (newer release)"}
    newer = replace(RAIN, fallback=RAIN.fallback._replace(source=newer_source))

    older = make([TERRAIN, LAND_COVER, RAIN])
    changed = make([TERRAIN, LAND_COVER, newer])

    assert layer_ids(changed)["chirps_monthly"] != layer_ids(older)["chirps_monthly"]
    assert layer_ids(changed)["terrain"] == layer_ids(older)["terrain"]


def test_scene_id_is_unchanged_for_known_inputs():
    pieces = ["a" * 20, "b" * 20]

    assert piece_ids.scene_id(pieces, ("2015-01-01", "2015-07-01")) == PINNED_SCENE_ID
    assert piece_ids.scene_id(pieces[::-1], ("2015-01-01", "2015-07-01")) == PINNED_SCENE_ID


PINNED_SCENE_ID = "6420f74f92afb8706ad4"  # Computed for soe 0.9.1, piece format 2 and manifest 2.0.
