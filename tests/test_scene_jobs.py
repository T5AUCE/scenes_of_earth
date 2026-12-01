"""Test that a scene job builds missing pieces once, publishes the manifest and tracks piece use."""

import json
import threading
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from shapely.geometry import box, mapping

from soe import db, jobs, scene_pieces
from soe.api import create_app
from soe.areas import Area
from soe.bundle import MANIFEST_FILE, MANIFEST_VERSION, validate
from soe.jobs import SceneJobs
from soe.piece_store import PieceStore
from soe.piece_sweep import sweep_unused_pieces
from soe.sources import SyntheticSource, make_registry
from tests.helpers import BOUNDARY, NAIROBI, RAIN, TERRAIN, recipe_of, wait_for_build

SQUARE = mapping(box(36.5, -1.5, 37.5, -0.5))


def body(**overrides: object) -> dict:
    return {
        "area": {"type": "polygon", "geometry": SQUARE},
        "start": "2015-01",
        "end": "2015-06",
        "layers": ["esa_worldcover", "chirps_monthly"],
        **overrides,
    }


def request_scene(client: TestClient, **overrides: object) -> dict:
    response = client.post("/api/scenes", json=body(**overrides))
    assert response.status_code in (200, 202), response.text

    return wait_for_build(client, response.json()["id"])


@pytest.fixture
def app_parts(tmp_path):
    source = SyntheticSource()
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source), max_builds=2)
    with TestClient(app) as client:
        yield client, tmp_path


def count_writes(monkeypatch, name: str) -> list[str]:
    calls = []
    real = getattr(scene_pieces, name)

    def spy(*args, **kwargs):
        calls.append(name)
        return real(*args, **kwargs)

    monkeypatch.setattr(f"soe.scene_pieces.{name}", spy)
    return calls


def test_job_publishes_the_manifest_as_the_only_file_of_the_scene(app_parts):
    client, tmp_path = app_parts

    done = request_scene(client)

    scene_dir = tmp_path / "scenes" / done["id"]
    manifest = json.loads((scene_dir / MANIFEST_FILE).read_text(encoding="utf-8"))
    assert done["status"] == "done"
    assert done["bundle_url"] == f"/scenes/{done['id']}/scene.json"
    assert [path.name for path in scene_dir.iterdir()] == [MANIFEST_FILE]
    assert manifest["version"] == MANIFEST_VERSION and manifest["id"] == done["id"]
    assert validate(manifest) == []


def test_a_scene_json_of_the_older_format_is_built_again_and_not_served(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    scene_dir = tmp_path / "scenes" / done["id"]
    (scene_dir / MANIFEST_FILE).write_text(json.dumps({"version": "1.0"}), encoding="utf-8")

    status = client.get(f"/api/scenes/{done['id']}").json()

    assert status["status"] == "done" and status["bundle_url"] is None

    again = request_scene(client)

    assert again["id"] == done["id"] and again["bundle_url"] is not None
    assert json.loads((scene_dir / MANIFEST_FILE).read_text(encoding="utf-8"))["version"] == "2.0"


def test_status_carries_the_request_that_asks_for_the_scene_again(app_parts):
    client, _ = app_parts

    done = request_scene(client)

    request = done["request"]
    assert request["area"]["type"] == "polygon"
    assert request["layers"] == ["chirps_monthly", "esa_worldcover"]
    assert (request["start"], request["end"], request["title"]) == (
        "2015-01",
        "2015-06",
        "Drawn area",
    )
    assert client.post("/api/scenes", json=request).json()["id"] == done["id"]


def test_manifest_hrefs_name_pieces_that_exist(app_parts):
    client, tmp_path = app_parts

    done = request_scene(client)

    scene_dir = tmp_path / "scenes" / done["id"]
    manifest = json.loads((scene_dir / MANIFEST_FILE).read_text(encoding="utf-8"))
    hrefs = [layer["data"]["href"] for layer in manifest["layers"]]
    hrefs += [
        chunk["href"]
        for layer in manifest["layers"]
        if layer["time"]
        for chunk in layer["time"]["chunks"]
    ]
    hrefs.append(manifest["area"]["geometry_href"])
    for href in hrefs:
        assert (scene_dir / href).resolve().exists(), href


def test_scene_with_another_layer_builds_only_the_missing_pieces(app_parts, monkeypatch):
    client, _ = app_parts
    request_scene(client, layers=["esa_worldcover"])

    statics = count_writes(monkeypatch, "write_static_piece")
    chunks = count_writes(monkeypatch, "write_chunk_piece")
    request_scene(client, layers=["esa_worldcover", "chirps_monthly"])

    assert statics == []
    assert chunks == ["write_chunk_piece"]


def test_two_overlapping_requests_build_each_piece_once(app_parts, monkeypatch):
    client, tmp_path = app_parts
    started, release = threading.Event(), threading.Event()
    real = scene_pieces.write_static_piece
    builds = []

    def slow(*args, **kwargs):
        builds.append(args[1])
        started.set()
        release.wait(5)
        return real(*args, **kwargs)

    monkeypatch.setattr("soe.scene_pieces.write_static_piece", slow)
    first = client.post("/api/scenes", json=body(layers=["esa_worldcover", "chirps_monthly"]))
    started.wait(5)
    second = client.post("/api/scenes", json=body(layers=["esa_worldcover"]))
    release.set()

    assert wait_for_build(client, first.json()["id"])["status"] == "done"
    assert wait_for_build(client, second.json()["id"])["status"] == "done"
    assert len(builds) == 1
    assert len(list((tmp_path / "scenes" / "pieces").iterdir())) == 4


def test_pieces_of_a_done_scene_are_recorded_with_their_sizes(app_parts):
    client, tmp_path = app_parts

    done = request_scene(client)

    with db.connect(tmp_path / "soe.db") as connection:
        rows = connection.execute("SELECT kind, bytes, pinned FROM pieces ORDER BY kind").fetchall()
        links = connection.execute(
            "SELECT COUNT(*) FROM scene_pieces WHERE scene_id = ?", (done["id"],)
        ).fetchone()[0]

    assert [row["kind"] for row in rows] == ["area", "chunk", "series-grid", "static"]
    assert all(row["bytes"] > 0 and row["pinned"] == 0 for row in rows)
    assert links == 4


def test_pieces_of_a_failed_job_are_recorded_so_the_sweep_can_remove_them(app_parts, monkeypatch):
    client, tmp_path = app_parts

    def fail(*args, **kwargs):
        raise RuntimeError("disk full")

    monkeypatch.setattr(jobs, "make_manifest", fail)

    failed = request_scene(client)

    with db.connect(tmp_path / "soe.db") as connection:
        recorded = connection.execute("SELECT COUNT(*) FROM pieces").fetchone()[0]
    assert failed["status"] == "failed"
    assert recorded == 4


def test_prebuilt_pieces_can_be_pinned_through_the_same_recording(tmp_path):
    path, scenes_dir = tmp_path / "soe.db", tmp_path / "scenes"
    db.init(path)
    store = PieceStore(scenes_dir)
    area = Area(NAIROBI, BOUNDARY)
    recipe = recipe_of(area, [TERRAIN, RAIN], "2015-01", "2015-02")
    scene_pieces.build_pieces(recipe, area, store, lambda fraction, stage: None)

    scene_pieces.record_pieces(path, recipe.scene_id, recipe, store)
    db.set_scene_pieces_pinned(path, recipe.scene_id, True)
    with db.connect(path) as connection:
        connection.execute("UPDATE pieces SET last_used = '2020-01-01T00:00:00+00:00'")

    assert sweep_unused_pieces(path, scenes_dir) == []


def test_sweep_keeps_the_pieces_of_a_scene_that_is_still_building(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    path, scenes_dir = tmp_path / "soe.db", tmp_path / "scenes"
    long_ago = (datetime.now(UTC) - timedelta(days=31)).isoformat(timespec="seconds")
    with db.connect(path) as connection:
        connection.execute("UPDATE pieces SET last_used = ?", (long_ago,))

    db.update_scene(path, done["id"], status="running")

    assert sweep_unused_pieces(path, scenes_dir) == []

    db.update_scene(path, done["id"], status="done")

    assert len(sweep_unused_pieces(path, scenes_dir)) == 4


def test_opening_a_done_scene_marks_its_pieces_as_used(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    path = tmp_path / "soe.db"
    with db.connect(path) as connection:
        connection.execute("UPDATE pieces SET last_used = '2020-01-01T00:00:00+00:00'")

    client.get(f"/api/scenes/{done['id']}")

    assert db.unused_piece_ids(path, "2021-01-01T00:00:00+00:00") == []


def test_sweep_deletes_unused_unpinned_pieces_with_their_scenes(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    path, scenes_dir = tmp_path / "soe.db", tmp_path / "scenes"
    long_ago = (datetime.now(UTC) - timedelta(days=31)).isoformat(timespec="seconds")
    with db.connect(path) as connection:
        connection.execute("UPDATE pieces SET last_used = ?", (long_ago,))

    removed = sweep_unused_pieces(path, scenes_dir)

    assert len(removed) == 4
    assert not (scenes_dir / done["id"]).exists()
    assert not any(PieceStore(scenes_dir).exists(piece_id) for piece_id in removed)
    assert db.unused_piece_ids(path, "9999") == []


def test_sweep_keeps_pinned_and_recently_used_pieces(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    path, scenes_dir = tmp_path / "soe.db", tmp_path / "scenes"
    long_ago = (datetime.now(UTC) - timedelta(days=31)).isoformat(timespec="seconds")
    with db.connect(path) as connection:
        connection.execute("UPDATE pieces SET last_used = ?", (long_ago,))

    db.set_scene_pieces_pinned(path, done["id"], True)

    assert sweep_unused_pieces(path, scenes_dir) == []
    assert (scenes_dir / done["id"] / "scene.json").is_file()

    db.set_scene_pieces_pinned(path, done["id"], False)
    db.touch_scene_pieces(path, done["id"])

    assert sweep_unused_pieces(path, scenes_dir) == []


def test_a_swept_scene_is_built_again_from_its_stored_request(app_parts):
    client, tmp_path = app_parts
    done = request_scene(client)
    long_ago = (datetime.now(UTC) - timedelta(days=31)).isoformat(timespec="seconds")
    with db.connect(tmp_path / "soe.db") as connection:
        connection.execute("UPDATE pieces SET last_used = ?", (long_ago,))
    sweep_unused_pieces(tmp_path / "soe.db", tmp_path / "scenes")

    again = request_scene(client)

    assert again["id"] == done["id"] and again["status"] == "done"
    assert (tmp_path / "scenes" / done["id"] / MANIFEST_FILE).is_file()


def test_request_stored_before_scenes_were_made_of_pieces_fails_with_the_request_again_message(
    tmp_path,
):
    path = str(tmp_path / "soe.db")
    db.init(path)
    jobs = SceneJobs(path, tmp_path / "scenes", make_registry(SyntheticSource()), 1, 5)
    old_request = {**body(), "title": "T"}
    db.submit(path, "a" * 20, json.dumps(old_request), False)

    jobs._run("a" * 20)

    failed = db.get_scene(path, "a" * 20)
    assert failed["status"] == "failed"
    assert "request the scene again" in failed["error"]
