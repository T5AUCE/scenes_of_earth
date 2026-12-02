"""Share test data and helpers for planning, building, and reading scenes."""

import json
import math
import time
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import numpy as np
import zarr
from fastapi.testclient import TestClient
from shapely.geometry import MultiPolygon, Polygon, box

from soe import db
from soe.areas import Area
from soe.bundle import MANIFEST_FILE, JsonObject
from soe.ingest.cubes import write_months
from soe.ingest.era5 import INGEST_SPECS
from soe.layer_writer import ProgressCallback
from soe.manifest import make_manifest, write_manifest
from soe.piece_ids import Revision
from soe.piece_store import PieceStore
from soe.plan import LayerPlan, plan_area, plan_layer, scene_datasets
from soe.recipe import SceneRecipe, make_recipe
from soe.scene_pieces import build_pieces
from soe.scene_request import chunk_revisions, id_bbox
from soe.sources import (
    CHIRPS_CUBE,
    Bbox,
    CellWindow,
    CubeSpec,
    Dataset,
    Grid,
    SeriesDataset,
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


def layer_plan_of(area: Area, dataset: Dataset) -> LayerPlan:
    """The plan of one layer of the area, which never depends on other layers or the period."""
    return plan_layer(plan_area(area), dataset)


def build_scene(
    scene_id: str,
    area: Area,
    start: str | None,
    end: str | None,
    datasets: list[Dataset],
    title: str,
    scenes_dir: Path | str,
    progress: ProgressCallback = lambda fraction, stage: None,
) -> int:
    """Build the pieces and the manifest of a scene and return the manifest's size in bytes.

    The manifest is published under `scene_id`, so tests need not know the id that the pieces
    give the scene.
    """
    datasets = scene_datasets(area, datasets)
    recipe = recipe_of(area, datasets, start or "2015-01", end or "2015-06")
    store = PieceStore(scenes_dir)
    build_pieces(recipe, area, store, progress)

    manifest = {**make_manifest(recipe, title, area, store), "id": scene_id}
    size = write_manifest(scenes_dir, manifest)
    progress(1.0, None)

    return size


def read_manifest(scene_dir: Path) -> JsonObject:
    return json.loads((scene_dir / MANIFEST_FILE).read_text(encoding="utf-8"))


def scene_area_path(scene_dir: Path) -> Path:
    """The area.geojson that the scene's manifest names, which lies in the area piece."""
    manifest = read_manifest(scene_dir)
    return (scene_dir / manifest["area"]["geometry_href"]).resolve()


def build_nairobi(
    tmp_path: Path, months: tuple[str, str] = ("2015-01", "2016-02")
) -> tuple[JsonObject, "SceneArrays"]:
    """Build a Nairobi terrain and rain scene; return its manifest and its joined arrays."""
    build_scene(
        HASH_A, Area(NAIROBI, BOUNDARY), months[0], months[1], [TERRAIN, RAIN], "Test", tmp_path
    )
    scene_dir = tmp_path / HASH_A

    return read_manifest(scene_dir), SceneArrays(scene_dir)


class SceneArrays:
    """The arrays of a built scene by 'layer/array', as one store over its pieces.

    A series array joins the requested steps of its chunks, and the source codes and gaps of the
    chunks are merged. Every other array is read from the layer's piece.
    """

    def __init__(self, scene_dir: Path) -> None:
        self._scene_dir = scene_dir
        self._layers = {layer["id"]: layer for layer in read_manifest(scene_dir)["layers"]}

    def __getitem__(self, path: str) -> "zarr.Array | JoinedArray | LayerArrays":
        layer_id, _, name = path.partition("/")
        layer = LayerArrays(self._scene_dir, self._layers[layer_id])
        return layer[name] if name else layer


class LayerArrays:
    """The arrays of one layer of a built scene, joined across the chunks of a series."""

    def __init__(self, scene_dir: Path, layer: JsonObject) -> None:
        self._layer = layer
        self._group = _open_layer(scene_dir, layer["data"]["href"], layer["id"])
        self.attrs = self._group.attrs

        time = layer["time"]
        chunks = time["chunks"] if time else []
        self._chunks = [_open_layer(scene_dir, chunk["href"], layer["id"]) for chunk in chunks]
        self._spans = [(chunk["offset"], chunk["offset"] + chunk["count"]) for chunk in chunks]

    def __contains__(self, name: str) -> bool:
        return name in dict(self.members())

    def members(self) -> list[tuple[str, "zarr.Array | JoinedArray"]]:
        names = {name for name, _ in self._group.members()}
        if self._chunks:
            names |= {name for name, _ in self._chunks[0].members()}

        return [(name, self[name]) for name in sorted(names)]

    def __getitem__(self, name: str) -> "zarr.Array | JoinedArray":
        if name in dict(self._group.members()):
            return self._group[name]

        parts = [chunk[name] for chunk in self._chunks]
        if name in ("time", self._layer["arrays"]["value"]["path"].split("/")[-1]):
            steps = [
                part[start:stop] for part, (start, stop) in zip(parts, self._spans, strict=True)
            ]
            return JoinedArray(parts[0], np.concatenate(steps))

        return JoinedArray(parts[0], np.bitwise_or.reduce([part[...] for part in parts]))


class JoinedArray:
    """Values joined from several pieces, with the attributes of the first piece's array."""

    def __init__(self, first: zarr.Array, values: np.ndarray) -> None:
        self._first = first
        self._values = values
        self.shape = values.shape
        self.dtype = values.dtype

    def __getattr__(self, name: str) -> object:
        return getattr(self._first, name)

    def __getitem__(self, key: object) -> np.ndarray:
        return self._values[key]


def _open_layer(scene_dir: Path, href: str, layer_id: str) -> zarr.Group:
    return zarr.open_group((scene_dir / href).resolve(), mode="r")[layer_id]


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


class EmptyFallbackSource(SyntheticSource):
    """Keep main-source gaps unfilled by returning no values from fallback cubes."""

    def read_cube(self, spec: CubeSpec, month: str, window: CellWindow) -> np.ndarray:
        return np.full((window[3], window[2]), np.nan, "float32")


def rain_with_gaps(
    gaps_in: Callable[[str], list[tuple[int, int]]], backend: SyntheticSource | None = None
) -> SeriesDataset:
    """Return 10 mm rainfall except at the row-column pairs listed by `gaps_in(step)`."""

    class GappyRain(type(RAIN)):
        def read_step(self, step: str, bbox: Bbox, factor: int = 1) -> np.ndarray:
            res = self.grid.res * factor
            raster = np.full(
                (round((bbox[3] - bbox[1]) / res), round((bbox[2] - bbox[0]) / res)), 10, "float32"
            )
            for row, column in gaps_in(step):
                raster[row, column] = np.nan

            return raster

    return GappyRain(**{**vars(RAIN), "backend": backend or SyntheticSource()})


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
