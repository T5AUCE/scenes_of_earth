"""Validate scene requests and assign content-addressed scene IDs.

A revision is a marker that changes whenever the provider republishes data of the requested
periods. For CHIRPS, the remote component is the Last-Modified date of the last requested month
that is read over HTTP (none when the CHIRPS cube holds every month) and is cached. The local
component uses the on-disk monthly markers and is read fresh for each preparation. Both
components contribute to scene identity so revised data gets a new scene.
"""

import hashlib
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from shapely.geometry import mapping, shape

from . import db, land
from .areas import Area, AreaError, clean_polygon, unwrap
from .bundle import JsonObject
from .piece_ids import Revision
from .plan import PAD_DEG, check_coverage, check_request_size, scene_datasets
from .recipe import SceneRecipe, chunk_steps, make_recipe, revision_key
from .sources import (
    REQUEST_FORMATS,
    REQUEST_STEP,
    Bbox,
    Dataset,
    Registry,
    SeriesDataset,
    SourceUnavailable,
    add_duration,
    is_request_label,
    request_label,
    request_range,
)

DEFAULT_LAYERS = ["chirps_monthly", "terrain"]  # what a request without layers builds
DRAWN_AREA_TITLE = "Drawn area"
MAX_TITLE_CHARS = 120

LAND_ID_MARK = ":land-"  # followed by the version of the land polygons the area was cut to
NEIGHBOURS_ID_MARK = ":near-"  # followed by the revision of the boundaries around a cut area
CLIP_METHOD_ID_MARK = ":clip-"  # followed by the method version that cut the area to land
LAND_CHANGED_MESSAGE = (
    "The land polygons or neighbouring boundaries changed while the scene was waiting; "
    "request the scene again."
)

AREA_SPEC_DERIVED = ("land", "clip", "neighbours")  # keys of a stored area spec made by the server

REVISION_FRESH_SECS = 6 * 60 * 60  # reuse a revision without another source probe

log = logging.getLogger("soe")


@dataclass
class PreparedScene:
    """A validated request with its scene id and the request JSON stored with the build job."""

    scene_id: str
    request_json: str


def prepare_scene(db_path: Path | str, registry: Registry, body: bytes | str) -> PreparedScene:
    """Validate a request body and name its scene. Raises AreaError or SourceUnavailable.

    Only checks that need no grids are made here, so a large area is named at once. Size limits
    are estimated from the area's bounds, and the ring around the outline can still refuse a
    request when the pieces are planned, which then fails the build.
    """
    data = _parse_body(body)
    layers = _requested_layers(data, registry)
    title = _requested_title(data)
    requested = _parse_area(db_path, data.get("area"))
    area = cut_to_land(db_path, registry, layers, requested)

    datasets = scene_datasets(area, [registry[layer_id] for layer_id in layers])
    start, end = _requested_period(data, datasets)
    period = request_range(start, end, REQUEST_STEP) if start is not None else None
    check_coverage(area, datasets)
    check_request_size(area, datasets)

    geometry_id, area_spec = _area_identity(requested, area)
    revisions = chunk_revisions(
        datasets, period, lambda dataset, year, steps: _remote_revision(db_path, dataset, steps)
    )
    recipe = make_recipe(geometry_id, id_bbox(area), datasets, period, revisions)
    request = {
        "area": area_spec,
        "geometry_id": geometry_id,
        "layers": layers,
        "start": start,
        "end": end,
        "revisions": {key: list(revision) for key, revision in revisions.items()},
        "title": title or (area.boundary["name"] if area.named else DRAWN_AREA_TITLE),
    }

    return PreparedScene(recipe.scene_id, json.dumps(request))


def _parse_body(body: bytes | str) -> JsonObject:
    try:
        data = json.loads(body)
    except (ValueError, RecursionError) as err:
        raise AreaError("body must be JSON") from err

    if not isinstance(data, dict):
        raise AreaError("body must be a JSON object")

    return data


def _requested_layers(data: JsonObject, registry: Registry) -> list[str]:
    layers = data.get("layers", default_layers(registry))
    valid = (
        isinstance(layers, list)
        and layers
        and all(isinstance(layer_id, str) and layer_id in registry for layer_id in layers)
    )
    if not valid:
        raise AreaError("layers must be a non-empty list of: " + ", ".join(registry))

    return sorted(set(layers))


def default_layers(registry: Registry) -> list[str]:
    """The layers of DEFAULT_LAYERS that the registry has."""
    return [layer_id for layer_id in DEFAULT_LAYERS if layer_id in registry]


def _requested_title(data: JsonObject) -> str | None:
    title = data.get("title")
    if title is not None and not (isinstance(title, str) and len(title) <= MAX_TITLE_CHARS):
        raise AreaError(f"title must be a string of at most {MAX_TITLE_CHARS} characters")

    return title


def resolve_area(db_path: Path | str, spec: object) -> Area:
    """Turn a stored area spec into an Area, cut to land when the spec names a land version.

    The spec is {"type": "boundary", "id"} or {"type": "polygon", "geometry"}. Raises AreaError
    when the land polygons, the clip method, or the boundaries around the area changed after
    the scene was named, because its id is then wrong.
    """
    area = _parse_area(db_path, spec)
    land_version = spec.get("land")
    if land_version is None:
        return area

    cut = land.clip_area_to_land(db_path, land.store_path(), area)
    expected = (land_version, spec.get("neighbours", ""), spec.get("clip"))
    actual = (cut.land_version, cut.neighbour_revision, land.CLIP_METHOD_VERSION)
    if actual != expected:
        raise AreaError(LAND_CHANGED_MESSAGE)

    return cut


def _parse_area(db_path: Path | str, spec: object) -> Area:
    """The area asked for, as named or drawn, ignoring land, clip, and neighbour entries."""
    if not isinstance(spec, dict):
        raise AreaError("area must be an object")

    if spec.get("type") == "boundary":
        boundary_id = spec.get("id")
        row = db.get_boundary(db_path, boundary_id) if isinstance(boundary_id, str) else None
        if row is None:
            raise AreaError("unknown boundary id")

        return Area(shape(json.loads(row["geom_geojson"])), row)

    if spec.get("type") == "polygon":
        return Area(clean_polygon(spec.get("geometry")))

    raise AreaError("area.type must be 'boundary' or 'polygon'")


def cut_to_land(db_path: Path | str, registry: Registry, layers: list[str], area: Area) -> Area:
    """The area cut to land, so cells, statistics, and the outline stop at the coast.

    Raises SourceUnavailable when no land polygons are imported and AreaError when the area has
    no land, both before any data is read. Offline layers keep the area as requested, so tests
    and the synthetic mode need no land store.
    """
    if all(registry[layer_id].synthetic for layer_id in layers):
        return area

    return land.clip_area_to_land(db_path, land.store_path(), area)


def _requested_period(data: JsonObject, datasets: list[Dataset]) -> tuple[str | None, str | None]:
    series = [dataset for dataset in datasets if isinstance(dataset, SeriesDataset)]
    if not series:
        # Periods are irrelevant here, so every terrain-only request is one scene.
        return None, None

    start, end = data.get("start"), data.get("end")
    for dataset in series:
        check_period(start, end, dataset, f"{dataset.title}: ")

    return start, end


def check_period(start: object, end: object, dataset: SeriesDataset, who: str = "") -> None:
    """Validate that the request's first and last months are ordered and available.

    `who` prefixes the messages.
    """
    for label in (start, end):
        if not is_request_label(label, REQUEST_STEP):
            raise AreaError(f"start and end must be '{REQUEST_FORMATS[REQUEST_STEP]}'")

    first, last = request_bounds(dataset)
    if start < first:
        raise AreaError(f"{who}start must be {first} or later")
    if end < start:
        raise AreaError("end must not be before start")
    if end > last:
        raise AreaError(f"{who}end must be {last} or earlier")


def request_bounds(dataset: SeriesDataset) -> tuple[str, str]:
    """First and last request period ('YYYY-MM') a request may name for the dataset."""
    first = request_label(dataset.first(), REQUEST_STEP)
    last_start = add_duration(dataset.period_end(dataset.latest()), REQUEST_STEP, -1)
    return first, request_label(last_start, REQUEST_STEP)


def _area_identity(requested: Area, area: Area) -> tuple[str, JsonObject]:
    """(id that changes when the geometry does, area spec stored in the job's request).

    `requested` is the area as asked for and `area` is the same cut to land. An area cut to land
    also names the land version, the clip method, and the revision of the boundaries around it, so
    a new version of the land polygons, a change to the clip method, or a change to a neighbour
    renames the scene.
    """
    mark = _land_mark(area)

    if requested.named:
        boundary = requested.boundary
        geometry_hash = hashlib.sha256(boundary["geom_geojson"].encode()).hexdigest()
        geometry_id = boundary["id"] + ":" + geometry_hash + mark

        spec = {"type": "boundary", "id": boundary["id"]}
        return geometry_id, _with_land_version(spec, area)

    geometry_hash = hashlib.sha256(requested.geom.wkb).hexdigest()
    spec = {"type": "polygon", "geometry": mapping(requested.geom)}
    return "poly:" + geometry_hash + mark, _with_land_version(spec, area)


def _land_mark(area: Area) -> str:
    """The id suffix naming the land version, clip method, and neighbours, or empty."""
    if not area.land_version:
        return ""

    mark = LAND_ID_MARK + area.land_version + CLIP_METHOD_ID_MARK + str(land.CLIP_METHOD_VERSION)
    if area.neighbour_revision:
        mark += NEIGHBOURS_ID_MARK + area.neighbour_revision

    return mark


def _with_land_version(spec: JsonObject, area: Area) -> JsonObject:
    """The area spec, naming the land version, clip method, and neighbours when cut to land."""
    if not area.land_version:
        return spec

    neighbours = {"neighbours": area.neighbour_revision} if area.neighbour_revision else {}
    return {**spec, "land": area.land_version, "clip": land.CLIP_METHOD_VERSION, **neighbours}


def current_recipe(request: JsonObject, area: Area, datasets: list[Dataset]) -> SceneRecipe:
    """The pieces of a stored request as the sources hold them now.

    The remote revisions are the stored ones, because they are only asked for at preparation,
    while the steps and the local revisions are read fresh. The recipe has the request's scene
    id exactly when no month or local file changed since the request was prepared.
    """
    start, end = request["start"], request["end"]
    period = request_range(start, end, REQUEST_STEP) if start is not None else None
    stored = {key: tuple(revision) for key, revision in request["revisions"].items()}

    def stored_remote(dataset: SeriesDataset, year: int, steps: list[str]) -> str | None:
        return stored[revision_key(dataset.id, year)][0]

    revisions = chunk_revisions(datasets, period, stored_remote)
    return make_recipe(request["geometry_id"], id_bbox(area), datasets, period, revisions)


def chunk_revisions(
    datasets: list[Dataset],
    period: tuple[str, str] | None,
    remote_of: Callable[[SeriesDataset, int, list[str]], str | None],
) -> dict[str, Revision]:
    """The (remote, local) revision of every year chunk of the series, by revision_key."""
    revisions = {}
    for dataset in datasets:
        if not isinstance(dataset, SeriesDataset):
            continue

        for year, steps in chunk_steps(dataset, period).items():
            revisions[revision_key(dataset.id, year)] = (
                remote_of(dataset, year, steps),
                dataset.local_revision(steps),
            )

    return revisions


def id_bbox(area: Area) -> Bbox:
    """The bounds of the area with the margin that layers pad their windows by.

    Sources that cover only part of the world are matched against it, so the pieces of an
    area are renamed when a source over its bounds is replaced.
    """
    west, south, east, north = unwrap(area.geom).bounds
    return [west - PAD_DEG, south - PAD_DEG, east + PAD_DEG, north + PAD_DEG]


def _remote_revision(db_path: Path | str, dataset: Dataset, steps: list[str]) -> str | None:
    """Return the stored remote revision while it is fresh, or a stale one if the source is down.

    Only the months read from the remote server are stored and keyed, so a request that reads
    none of them never meets an old revision.
    """
    # Offline answers must not reach the stored real ones; a dataset without a remote part is cheap.
    if dataset.synthetic or not dataset.remote:
        return dataset.remote_revision(steps)

    # The suffix keeps this apart from the combined digests that older versions stored here.
    cache_key = f"{dataset.id}:remote"
    remote_steps = dataset.remote_steps(steps)
    if not remote_steps:
        return dataset.remote_revision(steps)

    period = f"{remote_steps[0]}/{remote_steps[-1]}"
    stored_revision, age_secs = db.get_revision(db_path, cache_key, period) or (None, None)
    if stored_revision is not None and age_secs < REVISION_FRESH_SECS:
        return stored_revision

    try:
        revision = dataset.remote_revision(steps)
    except SourceUnavailable:
        if stored_revision is None:
            raise

        log.warning("%s revision of %s: source down, using stored one", dataset.id, period)
        return stored_revision

    if revision is not None:
        db.set_revision(db_path, cache_key, period, revision)

    return revision


def posted_request(request_json: str) -> JsonObject:
    """A stored request as a body that a new request accepts, so a scene can be asked for again.

    The land version, clip method, and neighbour revision are left out because a new request
    works them out again from the data it finds.
    """
    request = json.loads(request_json)
    area = {key: value for key, value in request["area"].items() if key not in AREA_SPEC_DERIVED}
    body = {"area": area, "layers": request["layers"], "title": request["title"]}
    if request["start"] is not None:
        body.update(start=request["start"], end=request["end"])

    return body
