"""Test that the sweep removes retired v1 bundle files without touching live scenes."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from shapely.geometry import box, mapping

from soe import db
from soe.api import create_app
from soe.bundle import MANIFEST_FILE
from soe.piece_sweep import sweep_dead_scene_files, sweep_unused_pieces
from soe.sources import SyntheticSource, make_registry
from tests.helpers import wait_for_build

SQUARE = mapping(box(36.5, -1.5, 37.5, -0.5))


@pytest.fixture
def app_parts(tmp_path):
    source = SyntheticSource()
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source), max_builds=2)
    with TestClient(app) as client:
        yield client, tmp_path


def test_sweep_removes_dead_files_and_keeps_the_manifest_and_pieces(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    scenes_dir = tmp_path / "scenes"
    scene_dir = scenes_dir / done["id"]

    expected = plant_dead_files(scene_dir)
    (scenes_dir / ".tmp").mkdir(exist_ok=True)
    (scenes_dir / ".tmp" / "scene.v2.json").write_text("{}", encoding="utf-8")
    piece_dir = next(path for path in (scenes_dir / "pieces").iterdir() if path.is_dir())
    (piece_dir / "scene.v2.json").write_text("{}", encoding="utf-8")
    manifest_text = (scene_dir / MANIFEST_FILE).read_text(encoding="utf-8")
    pieces_before = {path.relative_to(scenes_dir) for path in (scenes_dir / "pieces").rglob("*")}

    removed = sweep_dead_scene_files(tmp_path / "soe.db", scenes_dir)

    assert sorted(removed) == sorted(expected)
    assert (scene_dir / MANIFEST_FILE).read_text(encoding="utf-8") == manifest_text
    assert [path.name for path in sorted(scene_dir.iterdir())] == [MANIFEST_FILE]
    assert (scenes_dir / ".tmp" / "scene.v2.json").is_file()
    assert (piece_dir / "scene.v2.json").is_file()
    assert {
        path.relative_to(scenes_dir) for path in (scenes_dir / "pieces").rglob("*")
    } == pieces_before


def request_scene(client: TestClient) -> dict:
    """Build the two-layer polygon scene, returning its finished status."""
    response = client.post(
        "/api/scenes",
        json={
            "area": {"type": "polygon", "geometry": SQUARE},
            "start": "2015-01",
            "end": "2015-06",
            "layers": ["esa_worldcover", "chirps_monthly"],
        },
    )
    assert response.status_code in (200, 202), response.text

    done = wait_for_build(client, response.json()["id"])
    assert done["status"] == "done", done
    return done


def test_sweep_leaves_a_scene_without_leftovers_untouched(tmp_path):
    db_path, scenes_dir = init_empty(tmp_path)
    scene_dir = make_scene_dir(scenes_dir, "a" * 20)
    submit_scene(db_path, "a" * 20, "done")
    manifest_text = (scene_dir / MANIFEST_FILE).read_text(encoding="utf-8")

    assert sweep_dead_scene_files(db_path, scenes_dir) == []
    assert [path.name for path in scene_dir.iterdir()] == [MANIFEST_FILE]
    assert (scene_dir / MANIFEST_FILE).read_text(encoding="utf-8") == manifest_text


def test_sweep_accepts_str_paths(tmp_path):
    db_path, scenes_dir = init_empty(tmp_path)
    scene_dir = make_scene_dir(scenes_dir, "a" * 20)
    expected = plant_dead_files(scene_dir)
    submit_scene(db_path, "a" * 20, "done")

    assert sorted(sweep_dead_scene_files(str(db_path), str(scenes_dir))) == sorted(expected)
    assert [path.name for path in sorted(scene_dir.iterdir())] == [MANIFEST_FILE]


def test_sweep_skips_queued_and_running_scenes_until_they_are_done(tmp_path):
    db_path, scenes_dir = init_empty(tmp_path)
    running = make_scene_dir(scenes_dir, "a" * 20)
    queued = make_scene_dir(scenes_dir, "b" * 20)
    expected = plant_dead_files(running) + plant_dead_files(queued)
    submit_scene(db_path, "a" * 20, "running")
    submit_scene(db_path, "b" * 20, "queued")

    assert sweep_dead_scene_files(db_path, scenes_dir) == []
    assert all((scenes_dir / path).exists() for path in expected)

    db.update_scene(db_path, "a" * 20, status="done")
    db.update_scene(db_path, "b" * 20, status="done")

    assert sorted(sweep_dead_scene_files(db_path, scenes_dir)) == sorted(expected)
    assert (running / MANIFEST_FILE).is_file()
    assert (queued / MANIFEST_FILE).is_file()


def test_sweep_ignores_a_link_to_a_piece_directory(tmp_path):
    db_path, scenes_dir = init_empty(tmp_path)
    pieces_dir = scenes_dir / "pieces"
    pieces_dir.mkdir()
    piece_dir = pieces_dir / ("c" * 20)
    piece_dir.mkdir()
    (piece_dir / "scene.v2.json").write_text("{}", encoding="utf-8")
    (scenes_dir / "link-to-piece").symlink_to(piece_dir, target_is_directory=True)

    assert sweep_dead_scene_files(db_path, scenes_dir) == []
    assert (piece_dir / "scene.v2.json").is_file()
    assert (scenes_dir / "link-to-piece").is_symlink()


def test_sweep_ignores_links_to_temporary_and_cache_stores(tmp_path):
    db_path, scenes_dir = init_empty(tmp_path)
    tmp_store = scenes_dir / ".tmp"
    tmp_store.mkdir()
    (tmp_store / "scene.v2.json").write_text("{}", encoding="utf-8")
    cache_store = scenes_dir / ".cache"
    cache_store.mkdir()
    (cache_store / "scene.v2.json").write_text("{}", encoding="utf-8")
    (scenes_dir / "link-to-tmp").symlink_to(tmp_store, target_is_directory=True)
    (scenes_dir / "link-to-cache").symlink_to(cache_store, target_is_directory=True)

    assert sweep_dead_scene_files(db_path, scenes_dir) == []
    assert (tmp_store / "scene.v2.json").is_file()
    assert (cache_store / "scene.v2.json").is_file()


def test_piece_sweep_also_removes_dead_files_from_idle_scenes(tmp_path):
    db_path, scenes_dir = init_empty(tmp_path)
    scene_dir = make_scene_dir(scenes_dir, "a" * 20)
    plant_dead_files(scene_dir)
    submit_scene(db_path, "a" * 20, "done")

    assert sweep_unused_pieces(db_path, scenes_dir) == []
    assert [path.name for path in sorted(scene_dir.iterdir())] == [MANIFEST_FILE]


def init_empty(tmp_path: Path) -> tuple[Path, Path]:
    """Create a database and a scenes directory with no scenes or pieces."""
    db_path, scenes_dir = tmp_path / "soe.db", tmp_path / "scenes"
    db.init(db_path)
    scenes_dir.mkdir()

    return db_path, scenes_dir


def make_scene_dir(scenes_dir: Path, scene_id: str) -> Path:
    """Create a scene folder holding only a current manifest."""
    scene_dir = scenes_dir / scene_id
    scene_dir.mkdir(parents=True, exist_ok=True)
    (scene_dir / MANIFEST_FILE).write_text(
        json.dumps({"version": "2.0", "id": scene_id}), encoding="utf-8"
    )

    return scene_dir


def submit_scene(db_path: Path, scene_id: str, status: str) -> None:
    """Record a scene job with one status, without building anything."""
    db.submit(db_path, scene_id, json.dumps({"title": "Test"}), True)
    if status != "queued":
        db.update_scene(db_path, scene_id, status=status)


def plant_dead_files(scene_dir: Path) -> list[str]:
    """Write retired v1 bundle files into a scene folder, returning their relative paths."""
    (scene_dir / "scene.v2.json").write_text(json.dumps({"version": "1.0"}), encoding="utf-8")
    (scene_dir / "area.geojson").write_text(
        json.dumps({"type": "Feature", "properties": {}, "geometry": None}), encoding="utf-8"
    )
    store = scene_dir / "data.zarr"
    store.mkdir(parents=True, exist_ok=True)
    (store / ".zgroup").write_text(json.dumps({"zarr_format": 2}), encoding="utf-8")

    return [f"{scene_dir.name}/{name}" for name in ("scene.v2.json", "data.zarr", "area.geojson")]
