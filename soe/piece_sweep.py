"""Delete unused pieces with the scenes made of them, and sweep retired bundle files."""

import logging
import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path

from . import db
from .piece_store import CACHE_DIR_NAME, PIECES_DIR_NAME, TEMP_DIR_NAME, PieceStore

UNUSED_DAYS = 30  # an unprotected piece nobody opened for this long is deleted

DEAD_SCENE_FILES = ("scene.v2.json", "data.zarr", "area.geojson")  # retired v1 bundle files

log = logging.getLogger("soe")


def sweep_unused_pieces(
    db_path: Path | str, scenes_dir: Path | str, unused_days: int = UNUSED_DAYS
) -> list[str]:
    """Delete unprotected pieces unused for `unused_days`, and every scene made of one.

    A deleted scene is built again from its stored request when someone asks for it. Returns
    the ids of the deleted pieces. Calling db.set_scene_pieces_pinned protects a prebuilt scene's
    pieces from deletion. Retired v1 bundle files are swept from idle scene folders
    as well, and the sweep logs what it removed.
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

    removed = sweep_dead_scene_files(db_path, scenes_dir)
    if removed:
        log.info("removed dead scene files: %s", ", ".join(removed))

    return piece_ids


def sweep_dead_scene_files(db_path: Path | str, scenes_dir: Path | str) -> list[str]:
    """Delete the retired v1 bundle files from every idle scene folder.

    Scene folders built before the piece layout still hold scene.v2.json, a scene-wide
    data.zarr, and a scene-level area.geojson that nothing reads any more, since the 2.0
    manifest names the pieces' own area.geojson and data.zarr instead. Returns the removed
    paths relative to the scenes directory. Hidden directories and the piece, temporary, and
    cache stores are skipped, as are the folders of queued or running scenes, because a build
    may still be publishing them.
    """
    scenes = Path(scenes_dir)
    if not scenes.is_dir():
        return []

    # A single check is enough because 2.0 builds never write these files.
    skipped = (PIECES_DIR_NAME, TEMP_DIR_NAME, CACHE_DIR_NAME, *_active_scene_ids(db_path))
    removed = []
    for scene_dir in sorted(scenes.iterdir()):
        # Links are skipped first because directory checks follow them into protected stores.
        if scene_dir.is_symlink():
            continue

        if not scene_dir.is_dir() or scene_dir.name in skipped or scene_dir.name.startswith("."):
            continue

        for name in DEAD_SCENE_FILES:
            if _remove_dead_file(scene_dir, name):
                removed.append(f"{scene_dir.name}/{name}")

    return removed


def _active_scene_ids(db_path: Path | str) -> set[str]:
    """The ids of the scenes that are still queued or running."""
    with db.connect(db_path) as connection:
        rows = connection.execute(
            "SELECT id FROM scenes WHERE status IN ('queued', 'running')"
        ).fetchall()

    return {row["id"] for row in rows}


def _remove_dead_file(scene_dir: Path, name: str) -> bool:
    """Delete one retired bundle file, returning whether something was removed."""
    target = scene_dir / name
    if not target.exists() and not target.is_symlink():
        return False

    # A Zarr store is a directory, so it needs rmtree while plain files unlink.
    if target.is_dir() and not target.is_symlink():
        shutil.rmtree(target, ignore_errors=True)
    else:
        target.unlink(missing_ok=True)

    return not target.exists()
