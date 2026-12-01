"""Shared test shapes, synthetic datasets, boundary rows and plan and build shortcuts."""

import json
import math
import time
from dataclasses import replace
from pathlib import Path

import numpy as np
import zarr
from fastapi.testclient import TestClient
from shapely.geometry import MultiPolygon, Polygon, box

from soe import db
from soe.areas import Area
from soe.build import build_scene
from soe.bundle import JsonObject
from soe.ingest.cubes import write_months
from soe.ingest.era5 import INGEST_SPECS
from soe.piece_ids import Revision
from soe.plan import Plan, plan
from soe.recipe import SceneRecipe, make_recipe
from soe.scene_request import chunk_revisions, id_bbox
from soe.sources import (
    CHIRPS_CUBE,
    CellWindow,
    CubeSpec,
    Dataset,
    Grid,
    SyntheticSource,
    make_registry,
    request_range,
)

POLL_ATTEMPTS = 100
POLL_INTERVAL_SECS = 0.1

NAIROBI = box(36.5, -1.5, 37.5, -0.5)
FIJI = MultiPolygon([box(178, -19, 180, -17), box(-180, -19, -178, -17)])

SYNTHETIC_REGISTRY = make_registry(SyntheticSource())
RAIN, TERRAIN = SYNTHETIC_REGISTRY["chirps_monthly"], SYNTHETIC_REGISTRY["terrain"]
LAND_COVER = SYNTHETIC_REGISTRY["esa_worldcover"]
COARSE = replace(
    RAIN, id="coarse_monthly", resolution_deg=0.1, grid=Grid(-180, 60, 0.1, 3600, 1200)
)

BOUNDARY = {
    "id": "ovt:TEST",
    "name": "Testland",
    "level": "state",
    "iso3": "KEN",
    "source": "Overture Maps divisions",
    "licence": "ODbL 1.0",
}

HASH_A, HASH_B, HASH_C = "a" * 20, "b" * 20, "c" * 20

WORLD_BBOX = (-180.0, -90.0, 180.0, 90.0)

CONTRACT_VERSION = "1.0"  # scene.json format that the validator accepts
GENERATOR_VERSION = "0.9.1"  # soe release that writes the current bundles


def write_cube(
    cubes_dir: Path,
    name: str,
    values: float | np.ndarray,
    month: str = "2016-01",
    expver: str = "0001",
) -> None:
    """Store one month in the named cube; a number fills every cell of the cube's grid."""
    spec = INGEST_SPECS[name]
    grid = spec.cube.grid
    field = np.full((grid.rows, grid.columns), values, "float32")
    write_months(cubes_dir, spec.cube, spec.complete, [(month, field, expver)])


def write_updating_chirps_cube(cubes_dir: Path) -> None:
    """Store a CHIRPS cube with one month still pending, as while an ingest is publishing."""
    group = zarr.open_group(cubes_dir / f"{CHIRPS_CUBE.name}.zarr", mode="w")
    group.create_array(CHIRPS_CUBE.array, shape=(1, 1, 1), dtype=CHIRPS_CUBE.dtype)
    group.attrs["months"] = {"2016-01": "0001:final"}
    group.attrs["pending"] = ["2016-01"]


def wait_for_build(client: TestClient, scene_id: str) -> JsonObject:
    """Poll until the scene is done or failed; raise on timeout."""
    for _ in range(POLL_ATTEMPTS):
        scene = client.get(f"/api/scenes/{scene_id}").json()
        if scene["status"] in ("done", "failed"):
            return scene

        time.sleep(POLL_INTERVAL_SECS)

    raise AssertionError("timeout")


def scene_id_of(
    datasets: list[Dataset],
    geometry_id: str = "poly:abc",
    bbox: tuple[float, ...] = WORLD_BBOX,
    period: tuple[str, str] | None = None,
    revisions: dict[str, Revision] | None = None,
) -> str:
    """The id of a scene of these datasets, which needs no plan and no read."""
    return make_recipe(geometry_id, bbox, datasets, period, revisions or {}).scene_id


def recipe_of(
    area: Area,
    datasets: list[Dataset],
    start: str = "2015-01",
    end: str = "2015-06",
    geometry_id: str = "g",
) -> SceneRecipe:
    """The pieces of a scene of synthetic datasets, over the months start..end if it has series."""
    series = any(dataset.time_varying for dataset in datasets)
    period = request_range(start, end, "P1M") if series else None
    revisions = chunk_revisions(
        datasets, period, lambda dataset, year, steps: dataset.remote_revision(steps)
    )

    return make_recipe(geometry_id, id_bbox(area), datasets, period, revisions)


def plan_months(area: Area, datasets: list[Dataset], months: int = 12) -> Plan:
    """Plan `months` months starting in 1990-01."""
    end = f"{1990 + (months - 1) // 12}-{(months - 1) % 12 + 1:02d}"
    return plan(area, datasets, "1990-01", end)


def build_nairobi(
    tmp_path: Path, months: tuple[str, str] = ("2015-01", "2016-02")
) -> tuple[JsonObject, zarr.Group]:
    """Build a Nairobi terrain and rain scene; return its scene.json and opened Zarr store."""
    build_scene(
        HASH_A, Area(NAIROBI, BOUNDARY), months[0], months[1], [TERRAIN, RAIN], "Test", tmp_path
    )
    scene_dir = tmp_path / HASH_A
    document = json.loads((scene_dir / "scene.json").read_text(encoding="utf-8"))

    return document, zarr.open_group(scene_dir / "data.zarr", mode="r")


def boundary_row(
    boundary_id: str,
    level: str,
    name: str,
    parent_name: str | None = None,
    iso3: str | None = None,
    bbox: tuple[float, float, float, float] = (0, 0, 1, 1),
    cells: int = 400,
    geometry: str = "{}",
    source: str = "Overture Maps divisions",
    licence: str = "ODbL 1.0",
) -> db.BoundaryValues:
    """One boundaries row in the column order of db.INSERT_BOUNDARY."""
    return (boundary_id, level, name, parent_name, iso3, *bbox, cells, geometry, source, licence)


class ReingestedSource(SyntheticSource):
    """Simulate cube re-ingestion after a configured number of reads by changing every marker."""

    def __init__(self, reads_before_reingest: int | None = None) -> None:
        super().__init__()
        self.reads_before_reingest = reads_before_reingest
        self.reingested = False

    def reingest(self) -> None:
        self.reingested = True

    def cube_months(self, spec: CubeSpec) -> dict[str, str]:
        months = super().cube_months(spec)
        if not self.reingested:
            return months

        return {month: marker + ":again" for month, marker in months.items()}

    def read_cube(self, spec: CubeSpec, month: str, window: CellWindow) -> np.ndarray:
        values = super().read_cube(spec, month, window)

        if self.reads_before_reingest is not None and self.reads >= self.reads_before_reingest:
            self.reingest()

        return values


def harmonic_island(
    vertex_count: int, west: float = 35.4, south: float = -2.1, radius: float = 1.0
) -> Polygon:
    """Return an island with harmonic wiggles that stands in for a detailed country outline."""
    points = []
    for index in range(vertex_count):
        angle = 2 * math.pi * index / vertex_count
        wave = (
            1.0
            + 0.05 * math.sin(37 * angle)
            + 0.02 * math.sin(113 * angle + 1.0)
            + 0.008 * math.sin(331 * angle + 2.0)
        )
        points.append(
            (
                west + radius + radius * wave * math.cos(angle),
                south + radius + radius * wave * math.sin(angle),
            )
        )

    return Polygon(points)
