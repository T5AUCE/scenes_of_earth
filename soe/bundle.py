"""Build the blocks that scene manifests share and expose the contract validators."""

from .areas import Area

# Existing importers must keep using bundle.validate and its contract names.
from .bundle_validation import (
    COLOUR_PATTERN,
    MANIFEST_VERSION,
    MIN_STOPS,
    STYLE_KINDS,
    JsonObject,
    _layer_sources,
    validate,
    validate_piece,
)
from .land import border_min_zoom
from .sources import SOURCE_ROLE, SOURCES, STOP_COUNT, Dataset

__all__ = [
    "COLOUR_PATTERN",
    "MANIFEST_VERSION",
    "MIN_STOPS",
    "STOP_COUNT",
    "STYLE_KINDS",
    "validate",
    "validate_piece",
]

MANIFEST_FILE = "scene.json"  # the manifest of a scene, in the scene's own directory

BOUNDARY_SOURCE_FIELDS = ("licence_url", "attribution", "citation", "modified")
LAND_SOURCE = "osm_land"  # key in SOURCES of the land polygons that cut areas are made from
LAND_LICENCE = "ODbL 1.0"
LAND_CUT_NOTE = "intersected with OpenStreetMap land polygons"
SYNTHETIC_DATA_CREDIT = "Data: synthetically generated, not real measurements"


def land_block(area: Area) -> JsonObject:
    """The land polygon source with the version that the area was cut to."""
    return {**SOURCES[LAND_SOURCE], "version": area.land_version}


def land_fields(area: Area, land_source: JsonObject | None) -> JsonObject:
    """The area fields of a scene cut to land, with the border level and its basemap switch zoom."""
    if land_source is None:
        return {}

    level = area.boundary.get("border_level") if area.named else None
    return {"border_level": level, "border_min_zoom": border_min_zoom(level), "land": land_source}


def boundary_block(area: Area) -> JsonObject:
    """Return the named area's boundary metadata with attribution and any land-cut licence."""
    row = area.boundary
    source = SOURCES[row["source"]]
    block = {
        "id": row["id"],
        "name": row["name"],
        "name_local": row.get("name_local"),
        "parent_name_local": row.get("parent_name_local"),
        "level": row["level"],
        "iso3": row["iso3"],
        "source": row["source"],
        "version": source.get("version"),
        "licence": row["licence"],
    }
    block.update({key: source[key] for key in BOUNDARY_SOURCE_FIELDS if key in source})
    if area.land_version:
        if LAND_LICENCE not in row["licence"]:
            block["licence"] = f"{row['licence']} + {LAND_LICENCE}"
        if "modified" in block:
            block["modified"] += f"; {LAND_CUT_NOTE}"

    return block


def array_blocks(dataset: Dataset, result: JsonObject) -> dict[str, JsonObject]:
    """Return array paths and encodings, including source codes when fallback data was used."""
    roles = dict(dataset.roles)
    if result.get("fallback_used"):
        roles[SOURCE_ROLE.name] = SOURCE_ROLE

    return {
        role: {
            "path": f"{dataset.id}/{spec.name}",
            "dtype": spec.dtype,
            "scale_factor": spec.scale,
            "add_offset": spec.offset,
            "fill": spec.fill,
        }
        for role, spec in roles.items()
    }


def credits(
    layer_blocks: list[JsonObject],
    boundary_source: dict[str, str] | None,
    synthetic: bool = False,
    land_source: JsonObject | None = None,
) -> JsonObject:
    """Generate attribution for the sources actually used and any synthetic data."""
    sources = _layer_sources(layer_blocks)
    if boundary_source:
        sources.append(boundary_source)
    if land_source:
        sources.append(land_source)

    lines = list(dict.fromkeys(source["attribution"] for source in sources))
    if synthetic:
        lines.append(SYNTHETIC_DATA_CREDIT)

    disclaimers = (source["disclaimer"] for source in sources if source.get("disclaimer"))
    return {
        "lines": lines,
        "disclaimers": list(dict.fromkeys(disclaimers)),
        "endorsement": "Scenes of Earth is not endorsed by the data providers.",
        "terms_passthrough": (
            "Reuse of this bundle's data is subject to each source's licence "
            "listed in layers[].source, layers[].fallback_sources, layers[].tiles.source "
            "and area.boundary."
        ),
    }
