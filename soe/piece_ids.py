"""Name the pieces of a scene by content hash, without planning or reading any data.

A scene is a list of pieces, and every piece is named by what it is made from, so two scenes that
share a piece share its files. The ids come from the area, the layer, the source versions, and
the generator version, which are all known before the first read.
"""

import hashlib
import json

from . import __version__
from .bundle import MANIFEST_VERSION
from .sources import Bbox, Dataset, GeologyDataset

ID_CHARS = 20  # hex characters of the sha256 kept as the id (80 bits; short Windows paths)
PIECE_FORMAT = "2"  # raised whenever the files of a piece change shape

Revision = tuple[str | None, str | None]  # (remote, local) revision of the steps of a chunk


def area_piece_id(geometry_id: str) -> str:
    """Id of the piece with the outline and borders of the area."""
    return _hash(["area", geometry_id])


def static_piece_id(geometry_id: str, dataset: Dataset, bbox: Bbox) -> str:
    """Id of the piece with a static layer's grid, arrays, and statistics over the area."""
    return _hash(["static", geometry_id, _layer_identity(dataset, bbox)])


def series_grid_piece_id(geometry_id: str, dataset: Dataset, bbox: Bbox) -> str:
    """Id of the piece with the grid and mask that all chunks of a series layer share."""
    return _hash(["series-grid", geometry_id, _layer_identity(dataset, bbox)])


def chunk_piece_id(grid_piece_id: str, steps: list[str], revision: Revision) -> str:
    """Id of the chunk holding `steps` of a series layer, with the revision of those steps.

    Another revision of one year renames only that year's chunk.
    """
    return _hash(["chunk", grid_piece_id, steps, revision])


def scene_id(piece_ids: list[str], period: tuple[str, str] | None) -> str:
    """Id of the scene made of these pieces.

    `period` is the ISO date range [first day, day after the last), or None without series, so
    the id does not depend on how the request spelled its start and end.
    """
    return _hash(["scene", sorted(piece_ids), period, MANIFEST_VERSION])


def _layer_identity(dataset: Dataset, bbox: Bbox) -> list[object]:
    """What a layer's arrays are made from, apart from the area.

    The versions are those of the dataset's main source and its fallback source, with None for an
    unconfigured fallback. A geology layer adds the id and version of each installed regional
    source over bbox, because they change its content. A layer drawn from tiles names the tile
    URL, so switching to another copy renames its pieces. The terrain product follows from the
    area's size, so the area covers it.
    """
    fallback_version = dataset.fallback.source.get("version") if dataset.fallback else None
    regional = dataset.regional_versions(bbox) if isinstance(dataset, GeologyDataset) else []
    tile_url = dataset.tiles["url"] if dataset.tiles else None

    return [
        dataset.id,
        [dataset.source.get("version"), fallback_version, *regional],
        dataset.synthetic,
        tile_url,
        list(dataset.coverage),
    ]


def _hash(content: list[object]) -> str:
    """Hash the content with the generator and piece format versions."""
    versioned = [*content, __version__, PIECE_FORMAT]
    return hashlib.sha256(json.dumps(versioned, sort_keys=True).encode()).hexdigest()[:ID_CHARS]
