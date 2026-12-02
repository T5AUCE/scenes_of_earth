"""Test offline how drawn shapes are validated, unwrapped across 180 degrees, and planned."""

from dataclasses import replace

import numpy as np
import pytest
from shapely.geometry import LineString, MultiPolygon, Polygon, box, mapping

from soe import db
from soe.areas import Area, AreaError, clean_polygon, simplify_for_display, unwrap
from soe.bundle import JsonObject
from soe.land import clip_area_to_land, write_land_store
from soe.plan import LayerPlan, plan_area
from soe.sources import RealSource, SyntheticSource, make_registry, terrain_tiles
from tests.helpers import COARSE, FIJI, NAIROBI, RAIN, TERRAIN, layer_plan_of, recipe_of


def poly(x0: float, y0: float, x1: float, y1: float) -> JsonObject:
    """Return a GeoJSON rectangle with the given opposite corners."""
    return mapping(box(x0, y0, x1, y1))


def test_clean_polygon_rules():
    polygon = clean_polygon({"type": "Feature", "geometry": poly(36.5, -1.5, 37.5, -0.5)})
    assert polygon.area == pytest.approx(1.0)

    bowtie = {"type": "Polygon", "coordinates": [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]]}
    assert clean_polygon(bowtie).area > 0

    bad = [
        {"type": "Point", "coordinates": [0, 0]},
        {"type": "Polygon", "coordinates": [[[0, 0], [200, 0], [200, 1], [0, 0]]]},
        {"type": "Polygon", "coordinates": [[[0, 0], [float("nan"), 0], [1, 1], [0, 0]]]},
        {"type": "Polygon", "coordinates": [[[0, 0], [1, 1], [2, 2], [0, 0]]]},  # zero area
        {"type": "Polygon", "coordinates": [[[i / 1e4, (i % 7) / 1e4] for i in range(5001)]]},
        "nope",
    ]

    for geometry in bad:
        with pytest.raises(AreaError):
            clean_polygon(geometry)


def test_dedupe_shape_is_canonical():
    jittered = clean_polygon(poly(36.50001, -1.5, 37.5, -0.49999))
    exact = clean_polygon(poly(36.5, -1.5, 37.5, -0.5))

    assert jittered.wkb == exact.wkb


def test_clean_polygon_malformed_inputs():
    malformed_coordinates = (
        [[[0, 0], [10**400, 0], [1, 1], [0, 0]]],
        [[["a", 0], [1, 0], [1, 1], [0, 0]]],
        [[[[[[[0, 0]]]]]]],  # too deeply nested
    )

    for coordinates in malformed_coordinates:
        with pytest.raises(AreaError):
            clean_polygon({"type": "Polygon", "coordinates": coordinates})


def test_unwrap_merges_parts_split_at_180_into_valid_shape():
    split = MultiPolygon([box(179, -1, 180, 1), box(-180, -1, -179, 1)])

    merged = unwrap(split)

    assert split.is_valid and merged.is_valid
    assert merged.geom_type == "Polygon"
    assert merged.bounds == (179, -1, 181, 1)


def test_unwrap_repairs_a_self_intersecting_part_crossing_180():
    bow_tie = Polygon([(179, -1), (181, 1), (181, -1), (179, 1)])
    west_part = box(-180, 2, -179, 3)

    merged = unwrap(MultiPolygon([bow_tie, west_part]))

    assert merged.is_valid
    assert merged.geom_type in ("Polygon", "MultiPolygon")
    assert merged.bounds == (179, -1, 181, 3)


def test_unwrap_rejects_a_shape_with_no_polygon_area():
    line_across_180 = LineString([(179, 0), (-179, 0)])

    with pytest.raises(AreaError, match="empty"):
        unwrap(line_across_180)


def test_simplify_for_display_drops_detail_below_the_tolerance():
    import math

    points = 512
    ring = [
        (math.cos(2 * math.pi * index / points), math.sin(2 * math.pi * index / points))
        for index in range(points)
    ]
    circle = Polygon(ring)

    simplified = simplify_for_display(circle, 0.01)

    assert simplified.is_valid
    assert len(simplified.exterior.coords) < len(circle.exterior.coords)
    assert simplified.area == pytest.approx(circle.area, rel=1e-2)


def test_simplify_for_display_keeps_a_sub_floor_polygon():
    tiny = box(0, 0, 0.0001, 0.0001)
    for tolerance_deg in (0.0005, 0.0125):
        simplified = simplify_for_display(tiny, tolerance_deg)
        assert not simplified.is_empty
        assert simplified.is_valid
        assert simplified.geom_type in ("Polygon", "MultiPolygon")
        assert simplified.area > 0


def test_simplify_for_display_keeps_fiji_valid_across_180():
    unwrapped = unwrap(FIJI)
    for tolerance_deg in (0.0005, 0.0125):
        simplified = simplify_for_display(unwrapped, tolerance_deg)
        assert simplified.is_valid
        assert not simplified.is_empty
        assert simplified.geom_type in ("Polygon", "MultiPolygon")
        assert simplified.bounds[2] > 180


def test_unwrap_and_plan_across_180():
    assert unwrap(FIJI).bounds == (178, -19, 182, -17)

    layer_plan = layer_plan_of(Area(FIJI), RAIN)

    assert layer_plan.bbox[2] > 180
    longitude = layer_plan.bbox[0] + (np.arange(layer_plan.shape[1]) + 0.5) * layer_plan.res
    for side in (longitude < 180, longitude > 180):
        assert (layer_plan.mask[:, side] == 1).any()
        assert (layer_plan.mask[:, side] == 2).any()


def test_plan_rejections(tmp_path, monkeypatch):
    with pytest.raises(AreaError, match="too small"):
        layer_plan_of(Area(box(36.8, -1.1, 36.9, -1.0)), RAIN)

    wide = box(0, 0, 90, 10).union(box(180, 0, 270, 10)).union(box(90, 0, 91, 1))
    with pytest.raises(AreaError, match="more than 180 degrees"):
        layer_plan_of(Area(wide), RAIN)

    with pytest.raises(AreaError, match="outside"):
        layer_plan_of(Area(box(0, 62, 5, 70)), RAIN)

    monkeypatch.setattr("soe.plan.MAX_SOURCE_CELL_STEPS", 1_000_000)
    with pytest.raises(AreaError, match="too large to read"):  # 2M source cells x 12 months
        layer_plan_of(Area(box(-60, -20, 40, 10)), RAIN)

    without_cube = make_registry(RealSource(cubes_dir=tmp_path))
    assert without_cube.keys() == {"terrain", "esa_worldcover"}
    assert len(terrain_tiles((36, -2, 38, 0), "glo90")) == 4

    with pytest.raises(AreaError, match="source tiles"):  # 8190 existing tiles > 2500
        layer_plan_of(Area(box(-100, -50, 70, 60)), TERRAIN)

    assert layer_plan_of(Area(box(0, 0, 11, 11)), TERRAIN).bbox == [-0.05, -0.05, 11.05, 11.05]


def test_plan_aggregates_and_snaps(monkeypatch):
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", 5_000_000)
    # 360k cells x 12 months x 2 B is more than the limit of one year.
    layer_plan = layer_plan_of(Area(box(30, -20, 60, 10)), RAIN)
    factor = layer_plan.factor

    assert factor == 2

    west, south, east, north = layer_plan.bbox
    cell = 0.05 * factor
    edges = (west + 180, 60 - north, east + 180, 60 - south)

    assert all(edge / cell == pytest.approx(round(edge / cell)) for edge in edges)
    assert layer_plan.shape == (round((north - south) / 0.1), round((east - west) / 0.1))
    assert layer_plan.transform.a == pytest.approx(cell)
    assert any("averaged" in note for note in layer_plan.notices)
    assert layer_plan.shape[0] * layer_plan.shape[1] * 26 <= 5_000_000


def test_plan_tiny_named_area_keeps_a_cell_and_pads_the_window():
    tiny = box(36.99, -1.01, 37.0, -1.0)  # sits between cell centres
    layer_plan = layer_plan_of(Area(tiny, {"name": "Tinyville"}), RAIN)

    assert layer_plan.cells_inside >= 1
    assert any("padded" in note for note in layer_plan.notices)

    west, south, east, north = layer_plan.bbox

    assert east - west >= 0.5 - 1e-9 and north - south >= 0.5 - 1e-9


def test_plan_keeps_every_cell_an_off_grid_area_touches():
    off_grid = box(177.04, -18.01, 177.96, -17.04)
    layer_plan = layer_plan_of(Area(off_grid), RAIN)
    height, width = layer_plan.shape

    assert layer_plan.bbox == pytest.approx([176.95, -18.1, 178.05, -16.95])
    assert layer_plan.shape == (23, 22)
    assert _ones_bbox(layer_plan) == (1, height - 2, 1, width - 2)
    assert (layer_plan.mask[0, 1:-1] == 2).all()
    assert (layer_plan.mask[-1, 1:-1] == 2).all()
    assert (layer_plan.mask[1:-1, 0] == 2).all()
    assert (layer_plan.mask[1:-1, -1] == 2).all()
    assert layer_plan.cells_inside == (layer_plan.mask == 1).sum()


def _ones_bbox(layer_plan: LayerPlan) -> tuple[int, int, int, int]:
    """Return the first and last row and column that hold a one."""
    rows, columns = np.nonzero(layer_plan.mask == 1)
    return int(rows.min()), int(rows.max()), int(columns.min()), int(columns.max())


def test_plan_keeps_every_cell_an_off_grid_area_touches_on_the_half_cell_offset_grid():
    temperature = make_registry(SyntheticSource())["era5land_temperature"]
    off_grid = box(36.52, -1.48, 37.48, -0.52)
    layer_plan = layer_plan_of(Area(off_grid), temperature)
    height, width = layer_plan.shape

    assert layer_plan.bbox == pytest.approx([36.35, -1.65, 37.65, -0.35])
    assert layer_plan.shape == (13, 13)
    assert _ones_bbox(layer_plan) == (1, height - 2, 1, width - 2)
    assert (layer_plan.mask[0, 1:-1] == 2).all()
    assert layer_plan.cells_inside == 121


def test_plan_edge_aligned_area_adds_exactly_one_ring_cell_per_side():
    layer_plan = layer_plan_of(Area(box(177, -18, 178, -17)), RAIN)

    expected = np.ones((22, 22), "uint8")
    expected[0, :] = expected[-1, :] = 2
    expected[:, 0] = expected[:, -1] = 2
    expected[0, 0] = expected[0, -1] = expected[-1, 0] = expected[-1, -1] = 0

    assert layer_plan.shape == (22, 22)
    assert np.array_equal(layer_plan.mask, expected)
    assert layer_plan.cells_inside == 400


def test_plan_keeps_a_sub_cell_island_beside_a_large_polygon():
    large = box(177, -18, 177.5, -17.5)
    island = box(178.001, -18.009, 178.009, -18.001)
    layer_plan = layer_plan_of(Area(MultiPolygon([large, island])), RAIN)

    assert _mask_at(layer_plan, 177.25, -17.75) == 1
    assert _mask_at(layer_plan, 178.005, -18.005) == 1
    assert _mask_at(layer_plan, 176.975, -17.75) == 2
    assert _mask_at(layer_plan, 178.075, -18.005) == 2
    assert _mask_at(layer_plan, 177.75, -17.75) == 0


def _mask_at(layer_plan: LayerPlan, lon: float, lat: float) -> int:
    """Return the mask value of the cell that contains the point."""
    column, row = ~layer_plan.transform @ (lon, lat)
    return int(layer_plan.mask[int(row), int(column)])


def test_ring_stops_at_source_coverage_without_extrapolation():
    rain = replace(RAIN, coverage=(-180, -30, 180, 30))
    layer = layer_plan_of(Area(box(36, 29, 37, 30)), rain)

    assert layer.bbox == pytest.approx([35.95, 28.95, 37.05, 30])
    assert (layer.mask[0, 1:-1] == 1).all()
    assert (layer.mask[-1, 1:-1] == 2).all()
    assert layer.cells_inside == 400


def test_plan_keeps_a_sub_cell_island_east_of_180():
    large = box(179.4, -17, 179.9, -16.5)
    island = box(-179.799, -16.209, -179.791, -16.201)
    layer_plan = layer_plan_of(Area(MultiPolygon([large, island])), RAIN)

    assert layer_plan.bbox[2] > 180
    assert _mask_at(layer_plan, 179.65, -16.75) == 1
    assert _mask_at(layer_plan, 180.205, -16.205) == 1
    assert _mask_at(layer_plan, 179.375, -16.75) == 2
    assert _mask_at(layer_plan, 180.275, -16.205) == 2
    assert _mask_at(layer_plan, 180.205, -16.4) == 0


def test_plan_leaves_cells_wholly_inside_a_hole_out_of_the_mask():
    hole = box(36.51, -1.49, 37.49, -0.51)
    holed = Polygon(box(36, -2, 38, 0).exterior.coords, [hole.exterior.coords])
    layer_plan = layer_plan_of(Area(holed), RAIN)

    assert _mask_at(layer_plan, 37, -1) == 0
    assert _mask_at(layer_plan, 36.25, -1) == 1
    assert _mask_at(layer_plan, 36.525, -1) == 1
    assert _mask_at(layer_plan, 36.575, -1) == 2
    assert _mask_at(layer_plan, 37.425, -1) == 2


def test_drawn_area_with_enough_touched_cells_but_too_few_centres_is_rejected():
    narrow = box(36.526, -1.549, 36.724, -1.251)
    named_plan = layer_plan_of(Area(narrow, {"name": "Narrow Island"}), RAIN)

    assert named_plan.cells_inside >= 25

    with pytest.raises(AreaError, match="too small"):
        layer_plan_of(Area(narrow), RAIN)


def test_coarsened_mask_keeps_the_off_grid_edge_cells(monkeypatch):
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", 6000)
    off_grid = box(36.54, -1.46, 37.46, -0.54)
    layer_plan = layer_plan_of(Area(off_grid), RAIN)

    assert layer_plan.factor == 2
    assert layer_plan.res == pytest.approx(0.1)
    assert layer_plan.bbox == pytest.approx([36.4, -1.6, 37.6, -0.4])
    assert layer_plan.shape == (12, 12)
    assert (layer_plan.mask[1:-1, 1:-1] == 1).all()
    assert (layer_plan.mask[0, 1:-1] == 2).all()


def test_plan_gives_each_layer_its_own_grid_and_mask():
    terrain, rain = layer_plan_of(Area(NAIROBI), TERRAIN), layer_plan_of(Area(NAIROBI), RAIN)

    assert terrain.res == pytest.approx(0.05 / 93) and rain.res == pytest.approx(0.05)
    assert terrain.shape == (2046, 2046) and rain.shape == (22, 22)
    assert terrain.mask.shape == terrain.shape and rain.mask.shape == rain.shape
    assert terrain.cells_inside == (terrain.mask == 1).sum()
    assert rain.cells_inside == (rain.mask == 1).sum()
    assert terrain.factor == 1 and terrain.steps == [] and rain.steps == []


@pytest.mark.parametrize(("budget_bytes", "factor"), [(12584, 1), (12583, 2)])
def test_year_budget_reserves_the_provenance_array_of_a_layer_with_a_fallback(
    monkeypatch, budget_bytes, factor
):
    # The threshold includes twelve uint16 steps plus mask and provenance bytes per cell.
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", budget_bytes)

    assert layer_plan_of(Area(NAIROBI), RAIN).factor == factor


def test_each_series_gets_its_own_factor(monkeypatch):
    area = Area(box(30, -10, 50, 10))  # 160k rain cells, 40k coarse cells
    # A year of rain at native resolution is 4 MB and one of the coarse layer is 1 MB.
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", 2_000_000)

    rain, coarse = layer_plan_of(area, RAIN), layer_plan_of(area, COARSE)

    assert (rain.factor, coarse.factor) == (2, 1)
    assert rain.res == pytest.approx(coarse.res)


def test_series_that_fit_keep_native_resolution():
    rain, coarse = layer_plan_of(Area(NAIROBI), RAIN), layer_plan_of(Area(NAIROBI), COARSE)

    assert (rain.factor, coarse.factor) == (1, 1)
    assert (rain.res, coarse.res) == pytest.approx((0.05, 0.1))


def test_refuses_when_the_series_is_at_the_resolution_cap(monkeypatch):
    monkeypatch.setattr("soe.plan.MAX_YEAR_BYTES", 500)

    with pytest.raises(AreaError, match=r"even at 0\.4 degree aggregation"):
        layer_plan_of(Area(box(36, -2, 38, 0)), RAIN)


def test_series_steps_come_from_the_dataset_axis():
    sixteen_day = replace(RAIN, id="ndvi", title="Vegetation", step="P16D")
    sixteen_day.steps = lambda start, end: ["2020-01-01", "2020-01-17", "2020-02-02"]

    recipe = recipe_of(Area(NAIROBI), [RAIN, sixteen_day], "1990-01", "1990-02")
    steps = {layer.dataset.id: layer.steps for layer in recipe.layers}

    assert steps["chirps_monthly"] == ["1990-01-01", "1990-02-01"]
    assert steps["ndvi"] == ["2020-01-01", "2020-01-17", "2020-02-02"]


def test_static_layer_over_budget_gets_its_own_message(monkeypatch):
    monkeypatch.setattr("soe.plan.MAX_OUTPUT_BYTES", 1_000_000)

    with pytest.raises(AreaError, match="alone exceeds the size budget"):
        layer_plan_of(Area(NAIROBI), TERRAIN)


def test_area_is_not_cut_to_land_until_it_is_clipped():
    area = Area(NAIROBI)

    assert (area.display, area.borders, area.land_version) == (None, None, None)


def test_area_across_180_cut_to_land_is_planned_in_one_longitude_frame(tmp_path):
    db.init(tmp_path / "soe.db")
    write_land_store(
        tmp_path / "land.sqlite", "2026-11-14", [box(178, -19, 180, -17), box(-180, -19, -178, -17)]
    )

    area = clip_area_to_land(tmp_path / "soe.db", tmp_path / "land.sqlite", Area(FIJI))
    planned = plan_area(area)

    assert area.land_version == "2026-11-14"
    assert planned.geometry.bounds == (178, -19, 182, -17)
