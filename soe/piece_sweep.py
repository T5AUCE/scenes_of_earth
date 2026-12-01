"""Delete the pieces that no scene has used for a while, with the scenes made of them."""

import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path

from . import db
from .piece_store import PieceStore

UNUSED_DAYS = 30  # an unpinned piece nobody opened for this long is deleted


def sweep_unused_pieces(
    db_path: Path | str, scenes_dir: Path | str, unused_days: int = UNUSED_DAYS
) -> list[str]:
    """Delete the unpinned pieces unused for `unused_days`, and every scene made of one.

    A deleted scene is built again from its stored request when someone asks for it. Returns
    the ids of the deleted pieces. Pieces of prebuilt scenes stay when those scenes are pinned
    with db.set_scene_pieces_pinned.
    """
    cutoff = (datetime.now(UTC) - timedelta(days=unused_days)).isoformat(timespec="seconds")
    piece_ids = db.unused_piece_ids(db_path, cutoff)
    scene_ids = db.forget_pieces(db_path, piece_ids)

    # Scenes go first, so no manifest ever names a piece that is already gone.
    for scene_id in scene_ids:
        shutil.rmtree(Path(scenes_dir) / scene_id, ignore_errors=True)

    store = PieceStore(scenes_dir)
    for piece_id in piece_ids:
        shutil.rmtree(store.path(piece_id), ignore_errors=True)

    return piece_ids
