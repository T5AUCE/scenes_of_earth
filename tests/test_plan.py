"""Test that planning stores per-layer geometry and area weights, with a zero-area guard."""

import math
from dataclasses import replace

import numpy as np
import pytest
import shapely
from shapely.geometry import MultiPolygon, Polygon, box

from soe.area_weights import area_weights
from soe.areas import Area, AreaError, unwrap
from soe.plan import YEAR_STEP_COUNT, plan_area, plan_layer, scene_datasets
from soe.sources import SyntheticSource, make_registry
from tests.helpers import FIJI, LAND_COVER, NAIROBI, RAIN, TERRAIN, harmonic_island, layer_plan_of


def test_layer_plan_stores_geometry_and_area_weights():
    area = Area(NAIROBI)
    layer = layer_plan_of(area, RAIN)

    assert layer.geometry.bounds == pytest.approx(area.geom.bounds)
    assert layer.area_weights.shape == layer.mask.shape
    assert layer.area_weights.dtype == np.float64
    assert float(layer.area_weights.sum()) > 0
    assert (layer.area_weights[layer.mask != 1] == 0).all()
    assert float(layer.area_weights[layer.mask == 1].max()) > 0


def test_antimeridian_plan_weights_match_unwrapped_geometry():
    split = layer_plan_of(Area(FIJI), RAIN)
    merged = layer_plan_of(Area(unwrap(FIJI)), RAIN)

    assert split.geometry.equals(merged.geometry)
    np.testing.assert_allclose(split.area_weights, merged.area_weights)


def test_coarsened_plan_keeps_valid_weights(monkeypatch):
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", 6000)
    off_grid = box(36.54, -1.46, 37.46, -0.54)
    layer = layer_plan_of(Area(off_grid), RAIN)

    assert layer.factor == 2
    assert layer.area_weights.shape == layer.mask.shape
    assert layer.area_weights.dtype == np.float64
    assert float(layer.area_weights.sum()) > 0
    assert (layer.area_weights[layer.mask != 1] == 0).all()


def test_polygon_touching_coverage_edge_keeps_weights():
    inside = box(36.0, 58.0, 37.0, 59.0)
    touching = box(38.0, 60.0, 39.0, 61.0)
    layer = layer_plan_of(Area(MultiPolygon([inside, touching])), RAIN)
    members = getattr(layer.geometry, "geoms", [layer.geometry])
    polygons = []
    for member in members:
        if member.geom_type == "Polygon":
            polygons.append(member)
        elif member.geom_type == "MultiPolygon":
            polygons.extend(member.geoms)

    expected = area_weights(MultiPolygon(polygons), layer.transform, layer.shape, layer.mask)
    west = layer.transform.c
    north = layer.transform.f
    step = layer.transform.a
    first = round((38.0 - west) / step)
    last = round((39.0 - west) / step)
    top = round((north - 60.0) / step)

    assert layer.area_weights.shape == layer.mask.shape
    assert float(layer.area_weights.sum()) > 0
    assert (layer.area_weights[layer.mask != 1] == 0).all()
    np.testing.assert_allclose(layer.area_weights, expected, rtol=1e-12, atol=0.0)
    assert (layer.area_weights[top : top + 1, first:last] == 0.0).all()


def test_zero_weights_rejected_before_source_reads(monkeypatch):
    source = SyntheticSource()
    rain = make_registry(source)["chirps_monthly"]
    monkeypatch.setattr(
        "soe.plan.area_weights",
        lambda geometry, transform, shape, mask: np.zeros(shape, dtype="float64"),
    )

    with pytest.raises(AreaError, match="positive overlap"):
        layer_plan_of(Area(box(36.5, -1.5, 37.5, -0.5)), rain)

    assert source.reads == 0


def test_plan_weights_match_the_full_outline_exactly():
    island = harmonic_island(2000)

    layer = layer_plan_of(Area(island), RAIN)
    expected = area_weights(layer.geometry, layer.transform, layer.shape, layer.mask)

    assert layer.geometry.equals(island)
    np.testing.assert_allclose(layer.area_weights, expected, rtol=1e-12, atol=0.0)


def test_plan_keeps_a_sub_tolerance_headland_and_its_cells():
    headland = box(36.6, -0.55, 37.4, -0.5451)
    geometry = box(36.5, -1.5, 37.5, -0.55).union(headland)
    layer = layer_plan_of(Area(geometry), RAIN)

    for index in range(16):
        column, row = ~layer.transform @ (36.625 + 0.05 * index, -0.5475)
        column, row = int(column), int(row)
        centre = layer.transform.f + (row + 0.5) * layer.transform.e
        fraction = layer.area_weights[row, column] / math.cos(math.radians(centre))

        assert layer.mask[row, column] == 1
        assert fraction == pytest.approx(0.098, abs=1e-9)


def test_plan_accepts_a_tiny_named_area_with_positive_overlap():
    tiny = box(36.9999, -1.0001, 37.0, -1.0)

    layer = layer_plan_of(Area(tiny, {"name": "Tinyville"}), RAIN)

    assert layer.cells_inside >= 1
    assert float(layer.area_weights.sum()) > 0


def test_area_crossing_60_north_keeps_its_outline_and_each_layer_its_own_coverage():
    crossing = box(36.0, 58.0, 38.0, 62.0)

    rain, terrain = layer_plan_of(Area(crossing), RAIN), layer_plan_of(Area(crossing), TERRAIN)

    assert plan_area(Area(crossing)).geometry.equals(crossing)
    assert rain.clipped and not terrain.clipped
    assert rain.bbox[3] == 60 and rain.geometry.equals(box(36.0, 58.0, 38.0, 60.0))
    assert terrain.bbox[3] >= 62 and terrain.geometry.equals(crossing)
    assert any("outside Rainfall coverage" in note for note in rain.notices)
    assert terrain.notices == []
    assert terrain.coverage[3] == 84


def test_area_beyond_84_north_is_outside_every_layer():
    with pytest.raises(AreaError, match="outside Terrain coverage"):
        layer_plan_of(Area(box(36.0, 85.0, 38.0, 86.0)), TERRAIN)


def test_area_just_below_60_north_keeps_its_windows_below_60():
    edge = box(36.0, 59.0, 37.0, 59.9999)

    for dataset in (RAIN, TERRAIN, LAND_COVER):
        assert layer_plan_of(Area(edge), dataset).bbox[3] == 60

    assert plan_area(Area(edge)).geometry.equals(edge)


def test_area_crossing_60_north_reads_beyond_60_for_terrain_and_land_cover():
    crossing = box(36.0, 59.0, 37.0, 60.5)

    assert layer_plan_of(Area(crossing), TERRAIN).bbox[3] > 60
    assert layer_plan_of(Area(crossing), LAND_COVER).bbox[3] > 60


TWO_ISLANDS = MultiPolygon([box(36.5, -1.5, 37.5, -0.5), box(42.6, 10.8, 43.8, 11.9)])


def test_tile_cap_counts_only_tiles_the_outline_touches():
    area = Area(TWO_ISLANDS)

    terrain_layer = layer_plan_of(area, TERRAIN)
    cover_layer = layer_plan_of(area, LAND_COVER)

    assert TERRAIN.tile_count(terrain_layer.bbox) > TERRAIN.tile_count(
        terrain_layer.bbox, terrain_layer.geometry
    )
    assert LAND_COVER.tile_count(cover_layer.bbox) > LAND_COVER.tile_count(
        cover_layer.bbox, cover_layer.geometry
    )


def test_tile_cap_passes_when_only_touched_tiles_fit_and_fails_on_them():
    area = Area(TWO_ISLANDS)

    assert layer_plan_of(area, replace(TERRAIN, max_tiles=10))

    with pytest.raises(AreaError, match="needs more than 7 source tiles"):
        layer_plan_of(area, replace(TERRAIN, max_tiles=7))

    assert layer_plan_of(area, replace(LAND_COVER, max_tiles=2))

    with pytest.raises(AreaError, match="needs more than 1 source tiles"):
        layer_plan_of(area, replace(LAND_COVER, max_tiles=1))


def test_layer_credits_follow_the_bbox_when_the_outline_touches_fewer_tiles():
    outline = box(42.3, 39.3, 43.0, 39.7).union(box(42.3, 39.3, 42.7, 40.2))

    layer = layer_plan_of(Area(outline), TERRAIN)

    assert TERRAIN.tile_count(layer.bbox, layer.geometry) < TERRAIN.tile_count(layer.bbox)
    assert [source["name"] for source in layer.sources] == [
        "Copernicus DEM GLO-30 Public",
        "Copernicus DEM GLO-90",
    ]
    assert layer.sources == TERRAIN.sources_for(layer.bbox)


def test_plan_keeps_edge_only_contact_across_outline_sizes():
    inside = box(36.0, 58.0, 37.0, 59.0)
    touching = box(38.0, 60.0, 39.0, 61.0)
    small = MultiPolygon([inside, touching])
    large = shapely.segmentize(small, 0.005)

    small_layer = layer_plan_of(Area(small), RAIN)
    large_layer = layer_plan_of(Area(large), RAIN)

    assert small_layer.geometry.bounds == pytest.approx((36.0, 58.0, 39.0, 60.0))
    assert small_layer.transform == large_layer.transform
    assert small_layer.shape == large_layer.shape
    assert small_layer.bbox == large_layer.bbox
    np.testing.assert_array_equal(small_layer.mask, large_layer.mask)
    np.testing.assert_allclose(
        small_layer.area_weights, large_layer.area_weights, rtol=1e-12, atol=0.0
    )
    assert small_layer.sources == large_layer.sources
    assert small_layer.geometry.equals(large_layer.geometry)


def test_plan_keeps_hole_crossing_coverage_edge_across_outline_sizes():
    outer = box(36.0, 58.0, 38.0, 62.0)
    hole = box(36.5, 59.5, 37.5, 60.5)
    small = Polygon(outer.exterior.coords, [hole.exterior.coords])
    large = shapely.segmentize(small, 0.005)

    small_layer = layer_plan_of(Area(small), RAIN)
    large_layer = layer_plan_of(Area(large), RAIN)

    assert small_layer.transform == large_layer.transform
    assert small_layer.shape == large_layer.shape
    assert small_layer.bbox == large_layer.bbox
    np.testing.assert_array_equal(small_layer.mask, large_layer.mask)
    np.testing.assert_allclose(
        small_layer.area_weights, large_layer.area_weights, rtol=1e-12, atol=0.0
    )
    assert small_layer.sources == large_layer.sources
    assert small_layer.geometry.equals(large_layer.geometry)


def test_plan_keeps_touching_parts_across_outline_sizes():
    lower = box(36.0, 58.0, 37.0, 60.0)
    upper = box(37.0, 60.0, 38.0, 62.0)
    small = MultiPolygon([lower, upper])
    large = shapely.segmentize(small, 0.005)

    small_layer = layer_plan_of(Area(small), RAIN)
    large_layer = layer_plan_of(Area(large), RAIN)

    assert small_layer.geometry.bounds == pytest.approx((36.0, 58.0, 38.0, 60.0))
    assert small_layer.transform == large_layer.transform
    assert small_layer.shape == large_layer.shape
    assert small_layer.bbox == large_layer.bbox
    np.testing.assert_array_equal(small_layer.mask, large_layer.mask)
    np.testing.assert_allclose(
        small_layer.area_weights, large_layer.area_weights, rtol=1e-12, atol=0.0
    )
    assert small_layer.sources == large_layer.sources
    assert small_layer.geometry.equals(large_layer.geometry)


def test_scene_datasets_decide_beyond_60_north_by_the_area_outline():
    class Marked(type(RAIN)):
        def for_scene(self, beyond_legacy_extent):
            return replace(self, title=f"beyond={beyond_legacy_extent}")

    marked = Marked(**vars(RAIN))

    inside = scene_datasets(Area(box(10, 50, 11, 60)), [marked])
    beyond = scene_datasets(Area(box(10, 59, 11, 61)), [marked])

    assert [dataset.title for dataset in inside] == ["beyond=False"]
    assert [dataset.title for dataset in beyond] == ["beyond=True"]
    assert scene_datasets(Area(NAIROBI), [RAIN]) == [RAIN]


def test_layer_plan_does_not_depend_on_other_layers_planned_before_it():
    area = Area(NAIROBI)
    alone = plan_layer(plan_area(area), RAIN)

    shared_plan = plan_area(area)
    plan_layer(shared_plan, TERRAIN)
    plan_layer(shared_plan, LAND_COVER)
    after_others = plan_layer(shared_plan, RAIN)

    assert after_others.bbox == alone.bbox
    assert after_others.shape == alone.shape
    assert after_others.factor == alone.factor
    np.testing.assert_array_equal(after_others.mask, alone.mask)


def test_series_factor_is_chosen_by_the_year_budget(monkeypatch):
    full = plan_layer(plan_area(Area(NAIROBI)), RAIN)
    year_bytes = full.shape[0] * full.shape[1] * (2 * YEAR_STEP_COUNT + 1)

    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", year_bytes // 2)
    coarse = plan_layer(plan_area(Area(NAIROBI)), RAIN)

    assert full.factor == 1
    assert coarse.factor == 2
    assert coarse.res == pytest.approx(2 * full.res)
    assert any("averaged over 2x2 cells" in notice for notice in coarse.notices)


def test_year_that_cannot_fit_even_coarsened_is_refused(monkeypatch):
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", 1)

    with pytest.raises(AreaError, match="too large even at"):
        plan_layer(plan_area(Area(NAIROBI)), RAIN)


def test_layer_plan_notes_the_part_of_the_area_outside_its_coverage():
    area = Area(box(36.0, 58.0, 38.0, 62.0))

    layer = plan_layer(plan_area(area), RAIN)

    assert layer.clipped
    assert any("lies outside" in notice for notice in layer.notices)
    assert not plan_layer(plan_area(Area(NAIROBI)), RAIN).clipped


def test_area_outside_a_layers_coverage_is_refused_for_that_layer_only():
    arctic = plan_area(Area(box(36.0, 70.0, 38.0, 72.0)))

    assert plan_layer(arctic, TERRAIN).bbox[3] >= 72
    with pytest.raises(AreaError, match="outside Rainfall coverage"):
        plan_layer(arctic, RAIN)
