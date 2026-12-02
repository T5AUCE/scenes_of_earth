"""Store pieces as immutable directories that are built once and published whole."""

import json
import os
import shutil
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from .bundle import JsonObject

PIECES_DIR_NAME = "pieces"  # in the scenes directory, next to the scenes that list the pieces
TEMP_DIR_NAME = ".tmp"  # the leading dot keeps in-progress builds unserved
CACHE_DIR_NAME = ".cache"  # source reads that later builds reuse; the leading dot keeps it unserved
STORE_NAME = "data.zarr"  # the Zarr store of a piece that holds arrays
DOCUMENT_NAME = "piece.json"  # the facts of a piece that a scene merges without reading arrays


class PieceStore:
    """The pieces under a scenes directory, each published by one atomic rename.

    A piece is built at most once even when several builds ask for it at the same time, and a
    piece that failed to build leaves nothing behind.
    """

    def __init__(self, scenes_dir: Path | str) -> None:
        self.scenes_dir = Path(scenes_dir)
        self._pieces_dir = self.scenes_dir / PIECES_DIR_NAME
        self._temp_dir = self.scenes_dir / TEMP_DIR_NAME
        self._locks: dict[str, tuple[threading.Lock, int]] = {}  # lock and callers using it
        self._locks_guard = threading.Lock()

    def path(self, piece_id: str) -> Path:
        """The directory of a piece, which exists only once the piece is published."""
        return self._pieces_dir / piece_id

    def exists(self, piece_id: str) -> bool:
        """Return whether the piece has a published directory."""
        return self.path(piece_id).is_dir()

    def document(self, piece_id: str) -> JsonObject:
        """The decoded piece.json of a published piece."""
        text = (self.path(piece_id) / DOCUMENT_NAME).read_text(encoding="utf-8")
        return json.loads(text)

    def size(self, piece_id: str) -> int:
        """The bytes of all files of a published piece."""
        return sum(
            file_path.stat().st_size
            for file_path in self.path(piece_id).rglob("*")
            if file_path.is_file()
        )

    def ensure(self, piece_id: str, write: Callable[[Path], None]) -> bool:
        """Publish the piece that `write` fills into a directory, unless it already exists.

        Returns whether this call built it. Raises whatever `write` raises, without publishing.
        """
        with self._locked(piece_id):
            if self.exists(piece_id):
                return False

            temp_dir = self._temp_dir / f"piece-{piece_id}"
            shutil.rmtree(temp_dir, ignore_errors=True)
            temp_dir.mkdir(parents=True)

            try:
                write(temp_dir)
                self._publish(temp_dir, piece_id)
            finally:
                shutil.rmtree(temp_dir, ignore_errors=True)

        return True

    def _publish(self, temp_dir: Path, piece_id: str) -> None:
        self._pieces_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(temp_dir, self.path(piece_id))
        except OSError:
            # Another process may have published the same piece first, and it is the same content.
            if not self.exists(piece_id):
                raise

    @contextmanager
    def _locked(self, piece_id: str) -> Iterator[None]:
        """Hold the piece's lock, and forget the lock once no caller uses it."""
        with self._locks_guard:
            lock, users = self._locks.get(piece_id, (threading.Lock(), 0))
            self._locks[piece_id] = (lock, users + 1)

        try:
            with lock:
                yield
        finally:
            with self._locks_guard:
                _, users = self._locks[piece_id]
                if users == 1:
                    del self._locks[piece_id]
                else:
                    self._locks[piece_id] = (lock, users - 1)
