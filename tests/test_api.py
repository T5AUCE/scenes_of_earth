"""API tests with FastAPI's TestClient and the synthetic source (no network)."""

import asyncio
import json
import threading
import time
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import zarr
from fastapi import FastAPI
from fastapi.testclient import TestClient
from shapely.geometry import box, mapping, shape

from soe import api, db
from soe.api import QUEUE_RETRY_AFTER_SECS, SOURCE_RETRY_AFTER_SECS, create_app
from soe.bundle import SYNTHETIC_DATA_CREDIT, JsonObject, validate
from soe.land import write_land_store
from soe.piece_ids import ID_CHARS
from soe.sources import (
    SOURCES,
    CellWindow,
    CubeSpec,
    RealSource,
    SourceUnavailable,
    SyntheticSource,
    chirps,
    make_registry,
)
from tests.helpers import (
    FIJI,
    ReingestedSource,
    boundary_row,
    harmonic_island,
    write_cube,
    write_updating_chirps_cube,
)

POLL_ATTEMPTS = 100
POLL_INTERVAL_SECS = 0.1
SQUARE = mapping(box(36.5, -1.5, 37.5, -0.5))


@pytest.fixture
def land_store(tmp_path, monkeypatch):
    """A land store that holds the request square, for scenes of layers that are not offline."""
    store = tmp_path / "land.sqlite"
    write_land_store(store, "2026-11-14", [box(36, -2, 38, 0)])
    monkeypatch.setenv("SOE_LAND", str(store))

    return store


@pytest.fixture
def env(tmp_path):
    source = SyntheticSource()
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source))
    with TestClient(app) as client:
        geometry = box(36.5, -1.5, 37.5, -0.5)
        nairobi = boundary_row(
            "ovt:NBO",
            "state",
            "Nairobi",
            "Kenya",
            "KEN",
            geometry.bounds,
            geometry=json.dumps(mapping(geometry)),
        )
        washington = boundary_row("ovt:WA", "county", "Washington County", "Maine", "USA")
        db.add_boundaries(
            str(tmp_path / "soe.db"), "Overture Maps divisions", [nairobi, washington]
        )
        yield client, source, tmp_path


def test_health_and_search(env):
    client, _, _ = env
    assert client.get("/api/health").json()["ok"] is True

    hits = client.get("/api/areas/search", params={"q": "nair"}).json()["hits"]
    assert hits[0]["id"] == "ovt:NBO" and hits[0]["parent_name"] == "Kenya"

    county = client.get("/api/areas/search", params={"q": "county"}).json()["hits"][0]
    assert county["name"] == "Washington County"

    assert client.get("/api/areas/search", params={"q": "x", "level": "planet"}).status_code == 422

    assert "geometry" in client.get("/api/areas/ovt:NBO").json()
    assert client.get("/api/areas/nope").status_code == 404


def add_brazil_municipalities(db_path: str) -> None:
    source = "Other source"
    db.add_boundaries(
        db_path,
        source,
        [
            boundary_row("other:BR", "country", "Brazil", iso3="BRA", source=source),
            boundary_row("other:BR-SP", "state", "São Paulo", "Brazil", "BRA", source=source),
            boundary_row(
                "other:BR-camp", "municipality", "Campinas", "São Paulo", "BRA", source=source
            ),
            boundary_row(
                "other:BR-santos", "municipality", "Santos", "São Paulo", "BRA", source=source
            ),
        ],
    )
    with db.connect(db_path) as connection:
        connection.execute("UPDATE boundaries SET state_name = parent_name WHERE iso3 = 'BRA'")


def test_search_hits_carry_adm_names_total_and_match(env):
    client, _, tmp_path = env
    add_brazil_municipalities(str(tmp_path / "soe.db"))

    body = client.get("/api/areas/search", params={"q": "Brazil", "level": "adm2"}).json()
    comma = client.get("/api/areas/search", params={"q": "Campinas, São Paulo"}).json()

    assert body["total"] == 2
    first = body["hits"][0]
    assert first["id"] == "other:BR-camp"
    assert (first["adm"], first["match"]) == (2, "parent")
    assert (first["state_name"], first["country_name"]) == ("São Paulo", "Brazil")
    assert [hit["id"] for hit in comma["hits"]] == ["other:BR-camp"]


def test_search_pages_with_offset(env):
    client, _, tmp_path = env
    add_brazil_municipalities(str(tmp_path / "soe.db"))
    params = {"q": "Brazil", "level": "adm2", "limit": 1}

    first = client.get("/api/areas/search", params=params).json()
    second = client.get("/api/areas/search", params={**params, "offset": 1}).json()

    assert [hit["id"] for hit in first["hits"]] == ["other:BR-camp"]
    assert [hit["id"] for hit in second["hits"]] == ["other:BR-santos"]
    assert first["total"] == second["total"] == 2


@pytest.mark.parametrize(
    "params",
    [
        {"level": "planet"},
        {"level": "county"},
        {"limit": 0},
        {"limit": 51},
        {"offset": -1},
        {"offset": 201},
    ],
)
def test_search_rejects_bad_parameters_before_reading(env, monkeypatch, params):
    client, _, _ = env

    def fail(*_args, **_kwargs):
        raise AssertionError("search read the database")

    monkeypatch.setattr(db, "search_page", fail)

    assert client.get("/api/areas/search", params={"q": "x", **params}).status_code == 422


def test_search_hides_sample_country_covered_by_import(env):
    client, _, tmp_path = env
    db_path = str(tmp_path / "soe.db")
    db.add_boundaries(
        db_path,
        "synthetic",
        [boundary_row("sample:kenya", "country", "Kenya", iso3="KEN", source="synthetic")],
    )
    db.add_boundaries(
        db_path, "Overture Maps divisions", [boundary_row("ovt:KE", "country", "Kenya", iso3="KEN")]
    )

    hits = client.get("/api/areas/search", params={"q": "Kenya"}).json()["hits"]

    assert [hit["id"] for hit in hits] == ["ovt:KE"]
    assert client.get("/api/areas/sample:kenya").json()["name"] == "Kenya"


def test_search_hits_carry_each_countrys_own_level_name(env):
    client, _, tmp_path = env
    db_path = str(tmp_path / "soe.db")
    db.set_admin_kinds(db_path, [("KEN", "state", "County")])

    hits = client.get("/api/areas/search", params={"q": "nair"}).json()["hits"]

    assert hits[0]["kind"] == "County"
    assert client.get("/api/areas/ovt:NBO").json()["kind"] == "County"


def test_search_hits_without_stored_names_carry_null_kind(env):
    client, _, _ = env

    hits = client.get("/api/areas/search", params={"q": "county"}).json()["hits"]

    assert hits[0]["name"] == "Washington County" and hits[0]["kind"] is None


def test_search_hits_and_detail_carry_local_names(env):
    client, _, tmp_path = env
    db_path = str(tmp_path / "soe.db")
    nairobi_geometry = box(36.5, -1.5, 37.5, -0.5)
    db.add_boundaries(
        db_path,
        "Overture Maps divisions",
        [
            boundary_row(
                "ovt:FR-BRE",
                "state",
                "Brittany",
                "France",
                "FRA",
                geometry=json.dumps(mapping(box(-5, 47, -1, 49))),
                source="Overture Maps divisions",
            ),
            boundary_row(
                "ovt:NBO",
                "state",
                "Nairobi",
                "Kenya",
                "KEN",
                nairobi_geometry.bounds,
                geometry=json.dumps(mapping(nairobi_geometry)),
                source="Overture Maps divisions",
            ),
        ],
    )
    with db.connect(db_path) as connection:
        connection.execute(
            "UPDATE boundaries SET name_local = 'Bretagne', parent_name_local = 'France', "
            "aliases = ? WHERE id = 'ovt:FR-BRE'",
            (json.dumps(["Breizh"]),),
        )

    db.sync_search_names(db_path)

    hits = client.get("/api/areas/search", params={"q": "breizh"}).json()["hits"]

    assert hits[0]["id"] == "ovt:FR-BRE"
    assert hits[0]["name_local"] == "Bretagne"
    assert hits[0]["parent_name_local"] == "France"

    detail = client.get("/api/areas/ovt:FR-BRE").json()

    assert detail["name_local"] == "Bretagne"
    assert detail["parent_name_local"] == "France"

    legacy = client.get("/api/areas/search", params={"q": "nair"}).json()["hits"][0]

    assert legacy["name_local"] is None and legacy["parent_name_local"] is None


def test_sample_search_hits_carry_null_kind(tmp_path, monkeypatch):
    monkeypatch.setenv("SOE_SYNTHETIC", "1")
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(SyntheticSource()))

    with TestClient(app) as client:
        hits = client.get("/api/areas/search", params={"q": "Kenya"}).json()["hits"]

    assert hits and all(hit["kind"] is None for hit in hits)


def test_post_poll_and_serve(env):
    client, source, _ = env
    response = client.post("/api/scenes", json=body())
    scene_id = response.json()["id"]
    assert response.status_code == 202

    done = wait_for(client, scene_id)
    assert done["status"] == "done", done

    scene = client.get(done["bundle_url"]).json()
    assert scene["credits"]["lines"] and scene["id"] == scene_id
    assert [layer["id"] for layer in scene["layers"]] == ["terrain", "chirps_monthly"]

    terrain = scene["layers"][0]
    assert scene["version"] == "1.0" and terrain["arrays"] == {} and terrain["stats"]["p98"] > 0
    assert terrain["tiles"]["source"]["attribution"] in scene["credits"]["lines"]
    assert scene["credits"]["terms_passthrough"]
    assert scene["generator"]["version"] == "0.9.1"

    rain = scene["layers"][1]
    assert rain["area_series"]["statistic"] == "mean"
    assert len(rain["area_series"]["values"]) == rain["time"]["count"]

    assert terrain["distribution"]["statistic"] == "quantiles"
    assert len(terrain["distribution"]["values"]) == 101
    assert validate(scene) == []
    assert client.get(f"/scenes/{scene_id}/scene.json").json()["id"] == scene_id

    assert client.get(f"/scenes/{scene_id}/data.zarr/zarr.json").status_code == 200
    assert client.get(f"/scenes/.tmp/{scene_id}/scene.json").status_code == 404

    # Immutable bundles must be reusable without new reads.
    reads = source.reads
    repeat = client.post("/api/scenes", json=body())

    assert repeat.status_code == 200 and repeat.json()["id"] == scene_id
    assert len(scene_id) == ID_CHARS
    assert source.reads == reads

    jittered = body()
    jittered["area"]["geometry"] = mapping(box(36.50001, -1.5, 37.5, -0.50001))

    assert client.post("/api/scenes", json=jittered).json()["id"] == scene_id

    reordered = body()
    reordered["area"]["geometry"] = {
        "type": "Polygon",
        "coordinates": [[[37.5, -0.5], [37.5, -1.5], [36.5, -1.5], [36.5, -0.5], [37.5, -0.5]]],
    }

    assert client.post("/api/scenes", json=reordered).json()["id"] == scene_id

    # Bundles are content-addressed, so they are served as immutable.
    assert "immutable" in client.get(f"/scenes/{scene_id}/scene.json").headers["cache-control"]


def body(**overrides: object) -> JsonObject:
    """Make a six-month Nairobi polygon request with optional overrides."""
    return {
        "area": {"type": "polygon", "geometry": SQUARE},
        "start": "2015-01",
        "end": "2015-06",
        "layers": ["terrain", "chirps_monthly"],
        **overrides,
    }


def wait_for(client: TestClient, scene_id: str, wanted_status: str = "done") -> JsonObject:
    """Poll until the scene reaches the wanted status or fails; raise on timeout."""
    for _ in range(POLL_ATTEMPTS):
        scene = client.get(f"/api/scenes/{scene_id}").json()
        if scene["status"] in (wanted_status, "failed"):
            return scene

        time.sleep(POLL_INTERVAL_SECS)
    raise AssertionError("timeout")


def build_rain_scene(tmp_path: Path, source: SyntheticSource) -> tuple[str, JsonObject]:
    """Build the rain scene through a fresh app and return its id and rain layer."""
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source))
    with TestClient(app) as client:
        response = client.post("/api/scenes", json=body(layers=["chirps_monthly"]))
        scene_id = response.json()["id"]
        done = wait_for(client, scene_id)
        assert done["status"] == "done"
        repeat = client.post("/api/scenes", json=body(layers=["chirps_monthly"]))
        assert repeat.json()["id"] == scene_id

        return scene_id, client.get(done["bundle_url"]).json()["layers"][0]


def test_scene_built_from_the_cube_matches_one_built_over_http_within_quantisation(tmp_path):
    http_id, http_rain = build_rain_scene(tmp_path / "http", SyntheticSource())
    cube_source = SyntheticSource(chirps_cube=True)
    cube_id, cube_rain = build_rain_scene(tmp_path / "cube", cube_source)

    assert cube_id != http_id
    assert cube_rain["area_series"]["values"] == pytest.approx(
        http_rain["area_series"]["values"], abs=0.05
    )


class OverRangeRain(SyntheticSource):
    """Give every other column a CHIRPS value above the cube maximum, as the reader masks it."""

    def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
        rain = super().read_rain(month, window)
        rain[:, ::2] = 7676
        chirps.mask_unusable_rain(rain)

        return rain


def test_rain_above_the_cube_maximum_is_filled_from_era5_with_provenance_and_notice(tmp_path):
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(OverRangeRain()))
    with TestClient(app) as client:
        request = body(layers=["chirps_monthly"], start="2015-01", end="2015-01")
        scene_id = client.post("/api/scenes", json=request).json()["id"]
        done = wait_for(client, scene_id)
        assert done["status"] == "done"
        scene = client.get(done["bundle_url"]).json()

    group = zarr.open_group(tmp_path / "scenes" / scene_id / "data.zarr", mode="r")
    codes = group["chirps_monthly/source"][:]
    inside = group["chirps_monthly/mask"][:] == 1
    layer = scene["layers"][0]
    filled = int((np.isin(codes, [2, 3]) & inside).sum())

    assert (codes[:, ::2][inside[:, ::2]] == 2).all()
    assert (codes[:, 1::2] == 1).any()
    assert layer["area_series"]["valid_fraction"] == [1.0]
    assert layer["area_series"]["fallback_fraction"][0] > 0.4
    assert f"in {filled} of {layer['mask']['cells_inside']} cells" in scene["notices"]["limits"][0]


def test_rain_scene_from_the_cube_makes_no_chirps_http_reads(tmp_path):
    class NoHttp(SyntheticSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            raise AssertionError("the cube holds every month")

        def latest_month(self) -> str:
            raise AssertionError("a build with a cube must not probe CHIRPS")

    scene_id, _ = build_rain_scene(tmp_path, NoHttp(chirps_cube=True))

    assert len(scene_id) == ID_CHARS


def test_rain_scene_without_a_cube_still_builds_over_http(tmp_path):
    class NoCubeRead(SyntheticSource):
        def read_cube(self, spec: CubeSpec, month: str, window: CellWindow) -> np.ndarray:
            assert spec.name != "chirps_monthly"
            return super().read_cube(spec, month, window)

    scene_id, _ = build_rain_scene(tmp_path, NoCubeRead())

    assert len(scene_id) == ID_CHARS


def test_scene_request_gets_503_while_the_chirps_cube_is_updating_before_any_read(tmp_path):
    class NoRead(RealSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            raise AssertionError("an updating cube must not fall back to HTTP")

        def current_revision(self, month: str) -> str:
            raise AssertionError("an updating cube must not ask CHIRPS")

        def latest_month(self) -> str:
            raise AssertionError("an updating cube must not probe CHIRPS")

    cubes = tmp_path / "cubes"
    write_cube(cubes, "era5_precipitation", 0)
    write_updating_chirps_cube(cubes)
    app = create_app(
        tmp_path / "soe.db",
        tmp_path / "scenes",
        make_registry(NoRead(latest="2026-08", cubes_dir=cubes)),
    )

    with TestClient(app) as client:
        response = client.post(
            "/api/scenes", json=body(layers=["chirps_monthly"], start="2016-01", end="2016-01")
        )

    assert response.status_code == 503
    assert response.headers["retry-after"] == str(SOURCE_RETRY_AFTER_SECS)


def test_series_without_steps_is_refused_before_any_read(tmp_path):
    source = SyntheticSource()
    registry = make_registry(source)
    registry["chirps_monthly"] = no_steps_rain = replace(registry["chirps_monthly"])
    no_steps_rain.steps = lambda start, end: []
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", registry)

    with TestClient(app) as client:
        response = client.post("/api/scenes", json=body())

    assert response.status_code == 422
    assert "no data in the requested period" in response.text
    assert source.reads == 0


def test_ring_growth_exceeding_the_source_budget_is_refused_before_any_read(env, monkeypatch):
    client, source, _ = env
    monkeypatch.setattr("soe.plan.MAX_SOURCE_CELL_STEPS", 2600)

    response = client.post("/api/scenes", json=body(layers=["chirps_monthly"]))

    assert response.status_code == 422
    assert "too large to read" in response.text
    assert source.reads == 0


def test_coverage_without_room_for_whole_aggregation_blocks_is_refused_before_read(
    tmp_path, monkeypatch
):
    source = SyntheticSource()
    registry = make_registry(source)
    registry["era5land_temperature"] = replace(
        registry["era5land_temperature"], coverage=(-180, -1, 180, 1)
    )
    monkeypatch.setattr("soe.plan.MAX_OUTPUT_BYTES", 1200)
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", registry)
    request = body(
        layers=["era5land_temperature"],
        area={"type": "polygon", "geometry": mapping(box(36, -1, 38, 1))},
        end="2015-01",
    )

    with TestClient(app) as client:
        response = client.post("/api/scenes", json=request)
        failed = wait_for(client, response.json()["id"])

    assert response.status_code == 202
    assert "whole aggregation cells within source coverage" in failed["error"]
    assert source.reads == 0


def test_boundary_scene(env):
    client, _, _ = env

    nairobi = {"type": "boundary", "id": "ovt:NBO"}
    response = client.post("/api/scenes", json={**body(), "area": nairobi})
    assert response.status_code == 202

    done = wait_for(client, response.json()["id"])
    scene = client.get(done["bundle_url"]).json()
    assert done["status"] == "done"
    assert scene["area"]["boundary"]["attribution"].startswith("Boundaries:")
    assert SYNTHETIC_DATA_CREDIT in scene["credits"]["lines"]

    unknown = {"type": "boundary", "id": "zzz"}
    assert client.post("/api/scenes", json={**body(), "area": unknown}).status_code == 422


def test_overture_boundary_scene_carries_local_names_and_border_zoom(
    tmp_path, revision_source, land_store
):
    db_path = str(tmp_path / "soe.db")
    app = create_app(db_path, tmp_path / "scenes", make_registry(revision_source))
    geometry = box(36.5, -1.5, 37.5, -0.5)

    with TestClient(app) as client:
        db.add_boundaries(
            db_path,
            "Overture Maps divisions",
            [
                boundary_row(
                    "ovt:TEST",
                    "state",
                    "Test State",
                    "Testland",
                    "TTT",
                    geometry.bounds,
                    geometry=json.dumps(mapping(geometry)),
                    source="Overture Maps divisions",
                    licence="CC BY 4.0; ODbL 1.0",
                )
            ],
        )
        with db.connect(db_path) as connection:
            connection.execute(
                "UPDATE boundaries SET name_local = 'Test Local', "
                "parent_name_local = 'Land Local', "
                "has_maritime = 1, border_level = 4 WHERE id = 'ovt:TEST'"
            )

        request = {**body(layers=["terrain"]), "area": {"type": "boundary", "id": "ovt:TEST"}}
        scene_id = client.post("/api/scenes", json=request).json()["id"]
        done = wait_for(client, scene_id)
        scene = client.get(done["bundle_url"]).json()
        outline = client.get(f"/scenes/{scene_id}/area.geojson").json()

    assert done["status"] == "done"
    assert validate(scene) == []
    assert scene["version"] == "1.0"
    assert scene["area"]["border_level"] == 4
    assert scene["area"]["border_min_zoom"] == 5
    assert scene["area"]["boundary"]["name_local"] == "Test Local"
    assert scene["area"]["boundary"]["parent_name_local"] == "Land Local"
    assert scene["area"]["boundary"]["version"] == SOURCES["Overture Maps divisions"]["version"]
    assert "CC BY 4.0" in scene["area"]["boundary"]["licence"]
    assert isinstance(outline["properties"]["border_runs"], list)


def test_rejections_happen_before_any_read(env):
    client, source, _ = env
    tiny = mapping(box(36.8, -1.1, 36.9, -1.0))  # about 10 km: too small

    cases = [
        {"area": {"type": "polygon", "geometry": tiny}},
        {
            "area": {"type": "polygon", "geometry": mapping(box(-100, -50, 70, 60))},
            "layers": ["terrain"],
        },
        {"start": "1980-01"},
        {"start": "2016-01", "end": "2015-01"},
        {"end": "2030-01"},
        {"layers": ["lava"]},
        {"layers": ["rain"]},
        {"area": {"type": "polygon", "geometry": {"type": "Point", "coordinates": [0, 0]}}},
    ]

    for extra in cases:
        response = client.post("/api/scenes", json={**body(), **extra})
        assert response.status_code == 422, (extra, response.text)

    assert source.reads == 0


def test_period_too_long_for_the_v1_bundle_fails_the_build_before_any_read(env):
    client, source, _ = env
    area = {"type": "polygon", "geometry": mapping(box(-60, -20, 40, 10))}

    response = client.post("/api/scenes", json=body(area=area, start="1981-01", end="2026-08"))
    failed = wait_for(client, response.json()["id"])

    assert response.status_code == 202
    assert "too large to read" in failed["error"]
    assert source.reads == 0


def test_non_ascii_digit_months_are_rejected_before_any_read(env):
    client, source, _ = env

    for month in ("2020-0\u00b2", "\u0662020-01", "2020-\u0660\u0661"):
        for field in ("start", "end"):
            response = client.post("/api/scenes", json=body(**{field: month}))

            assert response.status_code == 422, (field, month)
            assert response.json()["detail"] == "start and end must be 'YYYY-MM'"

    assert source.reads == 0


def test_body_cap_and_bad_json(env):
    client, _, _ = env
    assert client.post("/api/scenes", content=b"x" * 1_100_000).status_code == 413
    assert client.post("/api/scenes", content=b"{nope").status_code == 422
    assert client.post("/api/scenes", json=[1]).status_code == 422


def test_scene_id_must_be_hex(env):
    client, _, _ = env
    assert client.get("/api/scenes/../etc").status_code == 404
    assert client.get("/api/scenes/" + "Z" * ID_CHARS).status_code == 404
    assert client.get("/api/scenes/" + "0" * ID_CHARS).status_code == 404


def test_malformed_requests_are_4xx_not_500(env):
    client, _, _ = env
    huge_int = body()
    huge_int["area"]["geometry"] = {
        "type": "Polygon",
        "coordinates": [[[0, 0], [10**400, 0], [1, 1], [0, 0]]],
    }

    response = client.post("/api/scenes", content=json.dumps(huge_int))
    assert response.status_code == 422

    for deep in (b"[" * 400_000, b'{"area":' * 100_000):
        assert client.post("/api/scenes", content=deep).status_code == 422

    nested = body()
    nested["area"]["geometry"] = {"type": "Polygon", "coordinates": json.loads("[" * 50 + "]" * 50)}

    assert client.post("/api/scenes", json=nested).status_code == 422

    response = client.post("/api/scenes", content=b"{}", headers={"content-length": "abc"})
    assert 400 <= response.status_code < 500


def test_queue_full_gives_503_and_unreachable_source_gives_503(tmp_path):
    gate = threading.Event()

    class Slow(SyntheticSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            gate.wait(10)
            return super().read_rain(month, window)

    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(Slow()), max_queue=1)
    with TestClient(app) as client:
        first = client.post("/api/scenes", json=body())
        assert first.status_code == 202

        second = client.post("/api/scenes", json=body(end="2015-07"))
        assert second.status_code == 503
        assert second.headers["retry-after"] == str(QUEUE_RETRY_AFTER_SECS)

        assert client.post("/api/scenes", json=body()).status_code == 202  # same job: not a new one

        gate.set()
        assert wait_for(client, first.json()["id"])["status"] == "done"

    class Down(SyntheticSource):
        def current_revision(self, month: str) -> str:
            raise SourceUnavailable("down")

    app = create_app(tmp_path / "b.db", tmp_path / "scenes2", make_registry(Down()))
    with TestClient(app) as client:
        response = client.post("/api/scenes", json=body())
        assert response.status_code == 503
        assert response.headers["retry-after"] == str(SOURCE_RETRY_AFTER_SECS)


def test_built_scene_is_served_again_when_the_source_goes_down(
    tmp_path, monkeypatch, revision_source, land_store
):
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(revision_source))
    with TestClient(app) as client:
        first = client.post("/api/scenes", json=body())
        assert wait_for(client, first.json()["id"])["status"] == "done"

        monkeypatch.setattr("soe.scene_request.REVISION_FRESH_SECS", 0)
        revision_source.down = True
        again = client.post("/api/scenes", json=body())

        assert again.status_code == 200
        assert again.json()["id"] == first.json()["id"]


def test_scene_cut_to_land_is_built_with_its_outline_and_credit(
    tmp_path, revision_source, land_store
):
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(revision_source))
    with TestClient(app) as client:
        scene_id = client.post("/api/scenes", json=body()).json()["id"]
        done = wait_for(client, scene_id)
        scene = client.get(done["bundle_url"]).json()
        outline = client.get(f"/scenes/{scene_id}/area.geojson").json()
        borders_response = client.get(f"/scenes/{scene_id}/borders.geojson")

    assert done["status"] == "done"
    assert validate(scene) == []
    assert "borders_href" not in scene["area"]
    assert borders_response.status_code == 404
    assert scene["area"]["land"]["version"] == "2026-11-14"
    assert any("OpenStreetMap contributors" in line for line in scene["credits"]["lines"])
    drawn = shape(outline["geometry"])
    assert shape(SQUARE).difference(drawn).area < 1e-9
    assert drawn.difference(shape(SQUARE)).area < 0.011  # only the sea margin overshoots
    assert "border_runs" not in outline["properties"]


def test_missing_land_store_gives_503_before_any_read(tmp_path, monkeypatch, revision_source):
    monkeypatch.setenv("SOE_LAND", str(tmp_path / "missing.sqlite"))
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(revision_source))

    with TestClient(app) as client:
        response = client.post("/api/scenes", json=body())

    assert response.status_code == 503
    assert response.headers["retry-after"] == str(SOURCE_RETRY_AFTER_SECS)
    assert revision_source.revision_calls == 0


def test_drawn_area_over_open_sea_gives_422_before_any_read(tmp_path, revision_source, land_store):
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(revision_source))
    sea = {"type": "polygon", "geometry": mapping(box(10, 10, 11, 11))}

    with TestClient(app) as client:
        response = client.post("/api/scenes", json=body(area=sea))

    assert response.status_code == 422
    assert "no land" in response.json()["detail"]
    assert revision_source.revision_calls == 0


def test_job_queued_before_a_cube_update_fails_with_a_request_again_message(tmp_path):
    gate = threading.Event()

    class Slow(ReingestedSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            gate.wait(10)
            return super().read_rain(month, window)

    source = Slow()
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source), max_builds=1)
    with TestClient(app) as client:
        client.post("/api/scenes", json=body())
        queued_id = client.post("/api/scenes", json=body(end="2015-07")).json()["id"]

        source.reingest()
        gate.set()
        out = wait_for(client, queued_id)

        assert out["status"] == "failed"
        assert out["error"] == (
            "The data changed while the scene was waiting; request the scene again."
        )
        assert not (tmp_path / "scenes" / queued_id).exists()


def test_failed_job_has_generic_error_and_class(tmp_path):
    class Boom(SyntheticSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            raise RuntimeError("secret path C:/x/y")

    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(Boom()))
    with TestClient(app) as client:
        scene_id = client.post("/api/scenes", json=body()).json()["id"]
        out = wait_for(client, scene_id)

        assert out["status"] == "failed" and out["error_class"] == "RuntimeError"
        assert "secret" not in out["error"]


def test_layers(env):
    client, _, _ = env
    out = client.get("/api/layers").json()
    by_id = {layer["id"]: layer for layer in out["layers"]}
    rain, terrain = by_id["chirps_monthly"], by_id["terrain"]

    assert out["default"] == ["chirps_monthly", "terrain"]
    assert out["request_step"] == "P1M"
    assert (rain["kind"], rain["time_varying"]) == ("field", True)
    assert rain["time"] == {"step": "P1M", "first": "1981-01", "last": "2026-08"}
    assert (terrain["kind"], terrain["time_varying"], terrain["time"]) == ("terrain", False, None)
    assert rain["title"] == "Rainfall" and rain["units"] == "mm/month"
    assert rain["coverage"] == [-180, -60, 180, 60]
    assert terrain["coverage"] == [-180, -60, 180, 84]


def test_layers_list_omits_rain_and_temperature_without_their_cubes(tmp_path):
    source = RealSource(latest="2026-08", cubes_dir=tmp_path / "cubes")
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source))

    with TestClient(app) as client:
        ids = [layer["id"] for layer in client.get("/api/layers").json()["layers"]]

    assert ids == ["terrain", "esa_worldcover"]


def test_layers_list_survives_an_empty_cube_left_by_a_failed_ingest(tmp_path):
    zarr.create_group(tmp_path / "cubes" / "era5land_temperature.zarr", attributes={"months": {}})
    source = RealSource(latest="2026-08", cubes_dir=tmp_path / "cubes")
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source))

    with TestClient(app) as client:
        response = client.get("/api/layers")

    assert response.status_code == 200
    assert "era5land_temperature" not in [layer["id"] for layer in response.json()["layers"]]


def test_layers_list_omits_rain_without_its_fallback_cube(tmp_path):
    cubes = tmp_path / "cubes"
    write_cube(cubes, "era5land_temperature", 0)
    write_cube(cubes, "era5_temperature", 0)
    source = RealSource(latest="2026-08", cubes_dir=cubes)
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source))

    with TestClient(app) as client:
        ids = [layer["id"] for layer in client.get("/api/layers").json()["layers"]]

    assert ids == ["terrain", "esa_worldcover", "era5land_temperature"]


@pytest.mark.parametrize(
    ("cube_name", "left_out"),
    [
        ("era5land_temperature", "era5land_temperature"),
        ("era5_temperature", "era5land_temperature"),
        ("era5_precipitation", "chirps_monthly"),
    ],
)
def test_layers_list_leaves_out_a_layer_while_one_of_its_cubes_is_updating(
    tmp_path, cube_name, left_out
):
    cubes = tmp_path / "cubes"
    for name in ("era5land_temperature", "era5_temperature", "era5_precipitation"):
        write_cube(cubes, name, 0)

    source = RealSource(latest="2026-08", cubes_dir=cubes)
    registry = make_registry(source)
    zarr.open_group(cubes / f"{cube_name}.zarr", mode="a").attrs["pending"] = ["2016-01"]

    with TestClient(create_app(tmp_path / "soe.db", tmp_path / "scenes", registry)) as client:
        response = client.get("/api/layers")

    assert left_out in registry
    assert response.status_code == 200
    ids = [layer["id"] for layer in response.json()["layers"]]
    assert left_out not in ids and len(ids) == len(registry) - 1


def test_request_without_layers_builds_the_defaults_not_temperature(tmp_path):
    class LateCube(SyntheticSource):
        def cube_months(self, spec: CubeSpec) -> dict[str, str]:
            if spec.name == "era5_precipitation":
                return super().cube_months(spec)

            return {"2016-01": "0001:a", "2016-02": "0001:b"}

    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(LateCube()))
    request = body()
    del request["layers"]

    with TestClient(app) as client:
        response = client.post("/api/scenes", json=request)
        done = wait_for(client, response.json()["id"])
        layers = client.get(done["bundle_url"]).json()["layers"]

    assert response.status_code == 202
    assert sorted(layer["id"] for layer in layers) == ["chirps_monthly", "terrain"]


def test_temperature_period_before_the_cube_start_is_refused_before_any_read(tmp_path):
    class LateCube(SyntheticSource):
        def cube_months(self, spec: CubeSpec) -> dict[str, str]:
            return {"2016-01": "0001:a", "2016-02": "0001:b"}

    source = LateCube()
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(source))

    with TestClient(app) as client:
        response = client.post(
            "/api/scenes",
            json=body(layers=["era5land_temperature"], start="2015-12", end="2016-02"),
        )

    assert response.status_code == 422
    assert response.json()["detail"] == "Temperature: start must be 2016-01 or later"
    assert source.reads == 0


def test_layers_list_request_bounds_in_request_granularity(env):
    client, _, _ = env

    rain = next(layer for layer in client.get("/api/layers").json()["layers"] if layer["time"])

    assert (rain["time"]["first"], rain["time"]["last"]) == ("1981-01", "2026-08")


def test_area_geometry_is_in_the_same_frame_as_its_bbox(env):
    client, _, tmp_path = env
    fiji = boundary_row(
        "ovt:FJ",
        "country",
        "Fiji",
        iso3="FJI",
        bbox=(178, -19, 182, -17),
        geometry=json.dumps(mapping(FIJI)),
    )
    db.add_boundaries(str(tmp_path / "soe.db"), "Overture Maps divisions", [fiji])

    area = client.get("/api/areas/ovt:FJ").json()
    west, _, east, _ = area["bbox"]
    shape_west, _, shape_east, _ = shape(area["geometry"]).bounds

    assert west <= shape_west and shape_east <= east
    assert shape_east == 182


def test_area_preview_keeps_fiji_valid_across_180(env):
    client, _, tmp_path = env
    fiji = boundary_row(
        "ovt:FJ",
        "country",
        "Fiji",
        iso3="FJI",
        bbox=(178, -19, 182, -17),
        geometry=json.dumps(mapping(FIJI)),
    )
    db.add_boundaries(str(tmp_path / "soe.db"), "Overture Maps divisions", [fiji])

    area = client.get("/api/areas/ovt:FJ").json()
    preview = shape(area["geometry"])

    assert preview.is_valid
    assert not preview.is_empty
    assert preview.geom_type in ("Polygon", "MultiPolygon")
    assert preview.bounds[2] > 180
    assert area["bbox"][2] == 182


def test_area_preview_is_simplified_but_keeps_shape(env):
    import math

    client, _, tmp_path = env
    points = 512

    def vertex(index: int) -> tuple[float, float]:
        """Return one vertex of a 512-gon around a half-degree circle."""
        angle = 2 * math.pi * index / points
        return 0.5 + 0.5 * math.cos(angle), 0.5 + 0.5 * math.sin(angle)

    ring = [vertex(index) for index in range(points)]
    circle = {"type": "Polygon", "coordinates": [ring + ring[:1]]}
    row = boundary_row(
        "ovt:CIRC",
        "country",
        "Circland",
        iso3="CIR",
        bbox=(0, 0, 1, 1),
        geometry=json.dumps(circle),
    )
    db.add_boundaries(str(tmp_path / "soe.db"), "Overture Maps divisions", [row])

    preview = client.get("/api/areas/ovt:CIRC").json()["geometry"]

    assert len(preview["coordinates"][0]) < len(ring)
    assert shape(preview).area == pytest.approx(math.pi / 4, rel=1e-3)


def test_repeated_area_preview_comes_from_the_cache(env):
    client, _, _ = env
    api._geometry_cache.clear()

    first = client.get("/api/areas/ovt:NBO").json()["geometry"]

    assert len(api._geometry_cache) == 1
    assert client.get("/api/areas/ovt:NBO").json()["geometry"] == first
    assert len(api._geometry_cache) == 1


def test_reimported_identical_boundary_hits_preview_cache(env):
    client, _, tmp_path = env
    api._geometry_cache.clear()
    path = str(tmp_path / "soe.db")

    first = client.get("/api/areas/ovt:NBO").json()["geometry"]

    assert len(api._geometry_cache) == 1

    before = db.get_boundary(path, "ovt:NBO")
    with db.connect(path) as connection:
        connection.execute(db.INSERT_BOUNDARY, _nairobi_values(before))

    after = db.get_boundary(path, "ovt:NBO")

    assert after["geom_digest"] == before["geom_digest"]
    assert api._geometry_cache_key(after) == api._geometry_cache_key(before)

    second = client.get("/api/areas/ovt:NBO").json()["geometry"]

    assert second == first
    assert len(api._geometry_cache) == 1


def _nairobi_values(row: db.Record) -> db.BoundaryValues:
    """The Nairobi boundary row, so a test can store the identical content again."""
    values = boundary_row(
        row["id"],
        row["level"],
        row["name"],
        row["parent_name"],
        row["iso3"],
        (row["bbox_w"], row["bbox_s"], row["bbox_e"], row["bbox_n"]),
        row["cells"],
        geometry=row["geom_geojson"],
        source=row["source"],
        licence=row["licence"],
    )
    return (*values[:11], row["geom_digest"], row["preview_geojson"], *values[11:])


def test_stored_preview_matches_the_served_simplification():
    from soe.boundary_import import _row

    for row_id, geometry in (("ovt:TST", box(36, 4, 38, 6)), ("ovt:FJ", FIJI)):
        row = _row(row_id, "country", "Testland", "", "TST", geometry, "Overture Maps divisions")

        assert row is not None
        full = {
            "geom_geojson": row[10],
            "bbox_w": row[5],
            "bbox_s": row[6],
            "bbox_e": row[7],
            "bbox_n": row[8],
        }

        assert json.loads(row[12]) == json.loads(json.dumps(api._simplify_geometry(full)))


def test_area_detail_serves_the_stored_preview_without_computing(env, monkeypatch):
    client, _, tmp_path = env
    sentinel = mapping(box(0, 0, 1, 1))
    legacy = boundary_row(
        "ovt:SENT",
        "country",
        "Sentinelia",
        iso3="SEN",
        bbox=(0, 0, 1, 1),
        geometry=json.dumps(mapping(box(10, 10, 20, 20))),
    )
    db.add_boundaries(
        str(tmp_path / "soe.db"),
        "Overture Maps divisions",
        [(*legacy[:11], json.dumps(sentinel), *legacy[11:])],
    )

    def failing(row: db.Record) -> JsonObject:
        raise AssertionError("a stored preview must skip computing")

    monkeypatch.setattr(api, "_simplify_geometry", failing)

    assert client.get("/api/areas/ovt:SENT").json()["geometry"] == json.loads(json.dumps(sentinel))


def test_area_detail_without_a_preview_computes_and_stores_it(env, monkeypatch):
    client, _, tmp_path = env
    path = str(tmp_path / "soe.db")
    db.add_boundaries(
        path,
        "Overture Maps divisions",
        [
            boundary_row(
                "ovt:FRESH",
                "country",
                "Freshland",
                iso3="FRE",
                bbox=(0, 0, 1, 1),
                geometry=json.dumps(mapping(box(0, 0, 1, 1))),
            )
        ],
    )
    assert db.get_boundary(path, "ovt:FRESH")["preview_geojson"] is None

    geometry = client.get("/api/areas/ovt:FRESH").json()["geometry"]

    stored = db.get_boundary(path, "ovt:FRESH")["preview_geojson"]
    assert json.loads(stored) == geometry

    def failing(row: db.Record) -> JsonObject:
        raise AssertionError("a stored preview must skip computing")

    monkeypatch.setattr(api, "_simplify_geometry", failing)

    assert client.get("/api/areas/ovt:FRESH").json()["geometry"] == geometry


def test_area_geometry_for_a_boundary_deleted_mid_request_is_404(tmp_path):
    from fastapi import HTTPException

    path = str(tmp_path / "soe.db")
    db.init(path)
    row = {
        "id": "ovt:GONE",
        "geom_digest": "0123456789abcdef",
        "bbox_w": 0.0,
        "bbox_s": 0.0,
        "bbox_e": 1.0,
        "bbox_n": 1.0,
        "preview_geojson": None,
    }

    with pytest.raises(HTTPException, match="unknown area"):
        api._area_geometry(row, path)


def test_area_preview_refreshes_after_reimport(env):
    client, _, tmp_path = env
    before = client.get("/api/areas/ovt:NBO").json()["geometry"]

    assert shape(before).bounds == pytest.approx((36.5, -1.5, 37.5, -0.5))

    moved = boundary_row(
        "ovt:NBO",
        "state",
        "Nairobi",
        "Kenya",
        "KEN",
        bbox=(0, 0, 2, 2),
        geometry=json.dumps(mapping(box(0, 0, 2, 2))),
    )
    db.add_boundaries(str(tmp_path / "soe.db"), "Overture Maps divisions", [moved])
    after = client.get("/api/areas/ovt:NBO").json()["geometry"]

    assert after != before
    assert shape(after).bounds == pytest.approx((0, 0, 2, 2))


def test_large_area_preview_is_gzipped(env):
    client, _, tmp_path = env
    island = harmonic_island(512)
    db.add_boundaries(
        str(tmp_path / "soe.db"),
        "Overture Maps divisions",
        [
            boundary_row(
                "ovt:BIG",
                "country",
                "Bigland",
                iso3="BIG",
                bbox=island.bounds,
                geometry=json.dumps(mapping(island)),
            )
        ],
    )

    plain = client.get("/api/areas/ovt:BIG", headers={"Accept-Encoding": "identity"})
    gzipped = client.get("/api/areas/ovt:BIG", headers={"Accept-Encoding": "gzip"})

    assert "content-encoding" not in plain.headers
    assert gzipped.headers["content-encoding"] == "gzip"
    assert gzipped.json() == plain.json()


def test_small_area_preview_skips_gzip(env):
    client, _, _ = env

    response = client.get("/api/areas/ovt:NBO", headers={"Accept-Encoding": "gzip"})

    assert "content-encoding" not in response.headers


def test_area_detail_is_cacheable_for_an_hour(env):
    client, _, _ = env

    response = client.get("/api/areas/ovt:NBO")

    assert response.headers["cache-control"] == "public, max-age=3600, must-revalidate"


def test_area_detail_etag_returns_304_until_reimport(env):
    client, _, tmp_path = env

    first = client.get("/api/areas/ovt:NBO")
    etag = first.headers["etag"]

    assert etag
    cached = client.get("/api/areas/ovt:NBO", headers={"If-None-Match": etag})

    assert cached.status_code == 304
    assert cached.headers["etag"] == etag
    assert cached.headers["cache-control"] == "public, max-age=3600, must-revalidate"

    before = db.get_boundary(str(tmp_path / "soe.db"), "ovt:NBO")
    moved = boundary_row(
        before["id"],
        before["level"],
        before["name"],
        before["parent_name"],
        before["iso3"],
        (0, 0, 2, 2),
        before["cells"],
        geometry=json.dumps(mapping(box(0, 0, 2, 2))),
        source=before["source"],
        licence=before["licence"],
    )
    db.add_boundaries(str(tmp_path / "soe.db"), "Overture Maps divisions", [moved])
    stale = client.get("/api/areas/ovt:NBO", headers={"If-None-Match": etag})

    assert stale.status_code == 200
    assert stale.headers["etag"] != etag


def test_area_detail_etag_changes_with_local_names(env):
    client, _, tmp_path = env

    first = client.get("/api/areas/ovt:NBO")
    etag = first.headers["etag"]

    with db.connect(str(tmp_path / "soe.db")) as connection:
        connection.execute(
            "UPDATE boundaries SET name_local = '中国', parent_name_local = '肯尼亚' "
            "WHERE id = 'ovt:NBO'"
        )

    second = client.get("/api/areas/ovt:NBO", headers={"If-None-Match": etag})

    assert second.status_code == 200
    assert second.headers["etag"] != etag
    assert second.json()["name_local"] == "中国"
    assert second.json()["parent_name_local"] == "肯尼亚"

    third = client.get("/api/areas/ovt:NBO", headers={"If-None-Match": second.headers["etag"]})

    assert third.status_code == 304
    assert third.headers["etag"] == second.headers["etag"]


def test_app_refuses_database_without_search_names(tmp_path):
    path = str(tmp_path / "soe.db")
    db.init(path)
    with db.connect(path) as connection:
        connection.executemany(
            db.INSERT_BOUNDARY, [db._complete_row(boundary_row("x:1", "state", "One"))]
        )

    app = create_app(path, tmp_path / "scenes", make_registry(SyntheticSource()))

    with pytest.raises(SystemExit, match="rebuild-search-names"):
        asyncio.run(_run_lifespan(app))


async def _run_lifespan(app: FastAPI) -> None:
    """Drive the app lifespan once, so startup checks run without a server."""
    async with app.router.lifespan_context(app):
        pass


def test_equal_length_reimport_gets_a_new_etag_and_fresh_outline(env):
    client, _, tmp_path = env
    api._geometry_cache.clear()
    path = str(tmp_path / "soe.db")
    old_geometry = json.dumps(mapping(box(0, 0, 1, 1)))
    new_geometry = json.dumps(mapping(box(1, 1, 2, 2)))

    assert len(new_geometry) == len(old_geometry)

    db.add_boundaries(
        path,
        "test-src",
        [
            boundary_row(
                "test:EQUAL",
                "state",
                "Equalland",
                bbox=(0, 0, 2, 2),
                geometry=old_geometry,
                source="test-src",
            )
        ],
    )
    first = client.get("/api/areas/test:EQUAL")
    etag = first.headers["etag"]
    first_geometry = first.json()["geometry"]

    db.add_boundaries(
        path,
        "test-src",
        [
            boundary_row(
                "test:EQUAL",
                "state",
                "Equalland",
                bbox=(0, 0, 2, 2),
                geometry=new_geometry,
                source="test-src",
            )
        ],
    )
    second = client.get("/api/areas/test:EQUAL")

    assert second.headers["etag"] != etag
    assert second.json()["geometry"] != first_geometry
    assert client.get("/api/areas/test:EQUAL", headers={"If-None-Match": etag}).status_code == 200


def test_scene_files_keep_byte_ranges_without_gzip(env):
    client, _, tmp_path = env
    payload = b"0123456789abcdef" * 1024
    (tmp_path / "scenes" / "probe.txt").write_bytes(payload)

    partial = client.get(
        "/scenes/probe.txt", headers={"Range": "bytes=0-99", "Accept-Encoding": "gzip"}
    )

    assert partial.status_code == 206
    assert "content-encoding" not in partial.headers
    assert partial.content == payload[:100]

    whole = client.get("/scenes/probe.txt", headers={"Accept-Encoding": "gzip"})

    assert whole.status_code == 200
    assert "content-encoding" not in whole.headers
    assert whole.content == payload


def test_bundle_json_files_are_gzipped_while_zarr_and_ranges_stay_exact(env):
    client, _, tmp_path = env
    scene_id = "0" * ID_CHARS
    scene_dir = tmp_path / "scenes" / scene_id
    scene_dir.mkdir(parents=True)
    scene_payload = b'{"id": "' + b"x" * 5000 + b'"}'
    area_payload = b'{"type": "Feature", "pad": "' + b"y" * 5000 + b'"}'
    zarr_payload = b'{"zarr_format": 3, "pad": "' + b"z" * 5000 + b'"}'
    (scene_dir / "scene.json").write_bytes(scene_payload)
    (scene_dir / "area.geojson").write_bytes(area_payload)
    zarr_dir = scene_dir / "data.zarr"
    zarr_dir.mkdir()
    (zarr_dir / "zarr.json").write_bytes(zarr_payload)

    for name, payload in (("scene.json", scene_payload), ("area.geojson", area_payload)):
        plain = client.get(f"/scenes/{scene_id}/{name}", headers={"Accept-Encoding": "identity"})
        gzipped = client.get(f"/scenes/{scene_id}/{name}", headers={"Accept-Encoding": "gzip"})

        assert plain.content == payload
        assert "content-encoding" not in plain.headers
        assert gzipped.headers["content-encoding"] == "gzip"
        assert gzipped.content == payload
        assert "immutable" in gzipped.headers["cache-control"]
        assert "accept-encoding" in gzipped.headers["vary"].lower()

        cached = client.get(
            f"/scenes/{scene_id}/{name}",
            headers={"Accept-Encoding": "gzip", "If-None-Match": gzipped.headers["etag"]},
        )

        assert cached.status_code == 304

    zarr_response = client.get(
        f"/scenes/{scene_id}/data.zarr/zarr.json", headers={"Accept-Encoding": "gzip"}
    )

    assert zarr_response.status_code == 200
    assert "content-encoding" not in zarr_response.headers
    assert zarr_response.content == zarr_payload

    partial = client.get(
        f"/scenes/{scene_id}/scene.json", headers={"Range": "bytes=0-99", "Accept-Encoding": "gzip"}
    )

    assert partial.status_code == 206
    assert "content-encoding" not in partial.headers
    assert partial.content == scene_payload[:100]


def test_sample_areas_seed_only_in_synthetic_mode_and_when_empty(tmp_path, monkeypatch):
    monkeypatch.delenv("SOE_SYNTHETIC", raising=False)

    def app_in(name: str) -> FastAPI:
        return create_app(
            tmp_path / name / "soe.db", tmp_path / name / "scenes", make_registry(SyntheticSource())
        )

    def sample_ids(client: TestClient) -> set[str]:
        names = ["Kenya", "Fiji", "Nairobi", "Cusco", "Burkina"]
        hits = [
            client.get("/api/areas/search", params={"q": name}).json()["hits"] for name in names
        ]
        return {hit["id"] for found in hits for hit in found if hit["id"].startswith("sample:")}

    with TestClient(app_in("real")) as client:
        assert sample_ids(client) == set()

    monkeypatch.setenv("SOE_SYNTHETIC", "1")

    with TestClient(app_in("synthetic")) as client:
        assert sample_ids(client) == {
            "sample:kenya",
            "sample:fiji",
            "sample:nairobi",
            "sample:cusco",
            "sample:burkina-faso",
        }

        assert client.get("/api/areas/sample:fiji").json()["bbox"][2] > 180

        nairobi = {"type": "boundary", "id": "sample:nairobi"}
        posted = client.post(
            "/api/scenes", json={"area": nairobi, "start": "2015-01", "end": "2015-02"}
        )
        scene_id = posted.json()["id"]

        assert wait_for(client, scene_id)["status"] == "done"

    db_path = str(tmp_path / "other" / "soe.db")  # a non-empty table is left alone
    db.init(db_path)
    db.add_boundaries(db_path, "Overture Maps divisions", [boundary_row("x", "state", "Other")])

    with TestClient(app_in("other")) as client:
        assert sample_ids(client) == set()


def test_startup_survives_a_failing_latest_month_warmup(tmp_path):
    class BrokenSource(SyntheticSource):
        def latest_month(self) -> str:
            raise RuntimeError("network down")

    registry = make_registry(SyntheticSource())
    registry["chirps_monthly"] = replace(registry["chirps_monthly"], backend=BrokenSource())

    with TestClient(create_app(tmp_path / "soe.db", tmp_path / "scenes", registry)) as client:
        assert client.get("/api/health").json()["ok"] is True


def test_terrain_only_ignores_months(env):
    client, _, _ = env
    periods = (("2015-01", "2015-02"), ("2020-05", "2020-09"))
    ids = {
        client.post("/api/scenes", json=body(layers=["terrain"], start=start, end=end)).json()["id"]
        for start, end in periods
    }

    assert len(ids) == 1
    assert wait_for(client, ids.pop())["status"] == "done"


def test_month_range_is_checked_per_dataset(tmp_path):
    source = SyntheticSource()
    registry = make_registry(source)
    late = replace(registry["chirps_monthly"], id="late_rain", title="Late rain")
    late.first = lambda: "2000-01"
    registry["late_rain"] = late

    with TestClient(create_app(tmp_path / "soe.db", tmp_path / "scenes", registry)) as client:
        both = body(layers=["chirps_monthly", "late_rain"], start="1999-01", end="2000-03")
        response = client.post("/api/scenes", json=both)

        assert response.status_code == 422
        assert response.json()["detail"] == "Late rain: start must be 2000-01 or later"

        early_only = body(layers=["chirps_monthly"], start="1999-01", end="2000-03")
        assert client.post("/api/scenes", json=early_only).status_code == 202


def test_status_has_a_stage_while_building_and_null_when_done(tmp_path):
    release, reading = threading.Event(), threading.Event()

    class Slow(SyntheticSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            reading.set()
            release.wait(10)
            return super().read_rain(month, window)

    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(Slow()))
    with TestClient(app) as client:
        scene_id = client.post("/api/scenes", json=body()).json()["id"]
        assert reading.wait(10)

        running = client.get(f"/api/scenes/{scene_id}").json()
        release.set()
        done = wait_for(client, scene_id)

    assert running["status"] == "running" and running["stage"].startswith("Terrain")
    assert done["status"] == "done" and done["stage"] is None and done["progress"] == 1.0


def test_failed_build_clears_the_stage(tmp_path):
    class Boom(SyntheticSource):
        def read_rain(self, month: str, window: CellWindow) -> np.ndarray:
            raise RuntimeError("boom")

    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(Boom()))
    with TestClient(app) as client:
        scene_id = client.post("/api/scenes", json=body()).json()["id"]
        failed = wait_for(client, scene_id)

    assert failed["status"] == "failed" and failed["stage"] is None


def test_land_cover_builds_offline_and_is_not_a_default_layer(env):
    client, _, _ = env
    request = body(layers=["esa_worldcover"])
    scene_id = client.post("/api/scenes", json=request).json()["id"]

    assert wait_for(client, scene_id)["status"] == "done"
    assert "esa_worldcover" not in client.get("/api/layers").json()["default"]


def test_land_cover_over_open_sea_is_refused_before_any_read(tmp_path):
    class NoReads(SyntheticSource):
        def land_cover(self, *args: object, **kwargs: object) -> None:
            raise AssertionError("read before the refusal")

    sea = mapping(box(-150, 0, -148, 2))
    app = create_app(tmp_path / "soe.db", tmp_path / "scenes", make_registry(NoReads()))

    with TestClient(app) as client:
        response = client.post(
            "/api/scenes",
            json=body(area={"type": "polygon", "geometry": sea}, layers=["esa_worldcover"]),
        )

    assert response.status_code == 422
    assert response.json()["detail"] == "Land Cover has no data in this area"
