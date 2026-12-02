"""Build the pieces of a scene that the store does not have yet."""

from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path

from . import db
from .areas import Area
from .layer_writer import LayerProgress, ProgressCallback, ProgressShares, layer_cost
from .piece_builders import (
    write_area_piece,
    write_chunk_piece,
    write_series_grid_piece,
    write_static_piece,
)
from .piece_store import CACHE_DIR_NAME, PieceStore
from .plan import AreaPlan, LayerPlan, plan_area, plan_layer
from .recipe import ChunkRecipe, LayerRecipe, SceneRecipe
from .sources import SeriesDataset, StaticDataset

AREA_COST = 0.5  # relative work, in the unit of layer_writer's STATIC_BLOCK_COST
SERIES_GRID_COST = 0.1
CHUNK_STEP_COST = 0.2

Writer = Callable[[Path, LayerProgress], None]  # fills a piece's directory, reporting progress


class SourceChanged(Exception):
    """Local source data was replaced after the scene's id was made, so the id would be wrong."""


@dataclass
class _PieceTask:
    """A piece to build, with its estimated work and the function that writes it."""

    piece_id: str
    cost: float
    write: Writer


def build_pieces(
    recipe: SceneRecipe, area: Area, store: PieceStore, progress: ProgressCallback
) -> None:
    """Build every piece of the recipe that the store lacks, each at most once.

    Planning is skipped for pieces that exist, so a scene made only of known pieces costs
    nothing. Raises AreaError when a layer is refused and SourceChanged when a chunk's local
    data was replaced after the scene was named.
    """
    tasks = _missing_tasks(recipe, area, store, store.scenes_dir / CACHE_DIR_NAME)
    shares = ProgressShares(progress, {task.piece_id: task.cost for task in tasks})
    for task in tasks:
        report = shares.for_layer(task.piece_id)
        store.ensure(task.piece_id, partial(task.write, report=report))


def _missing_tasks(
    recipe: SceneRecipe, area: Area, store: PieceStore, cache_dir: Path
) -> list[_PieceTask]:
    area_plan = _Planner(area)
    tasks = []
    if not store.exists(recipe.area_piece_id):
        tasks.append(_area_task(recipe.area_piece_id, area, area_plan))

    for layer in recipe.layers:
        tasks += _layer_tasks(layer, area_plan, store, cache_dir)

    return tasks


class _Planner:
    """The area's plan and the layers' plans, made when the first missing piece asks for them."""

    def __init__(self, area: Area) -> None:
        self._area = area
        self._area_plan: AreaPlan | None = None
        self._layers: dict[str, LayerPlan] = {}

    def area(self) -> AreaPlan:
        if self._area_plan is None:
            self._area_plan = plan_area(self._area)

        return self._area_plan

    def layer(self, dataset: StaticDataset | SeriesDataset) -> LayerPlan:
        if dataset.id not in self._layers:
            self._layers[dataset.id] = plan_layer(self.area(), dataset)

        return self._layers[dataset.id]


def _area_task(piece_id: str, area: Area, area_plan: _Planner) -> _PieceTask:
    def write(temp_dir: Path, report: LayerProgress) -> None:
        write_area_piece(temp_dir, piece_id, area, area_plan.area().notices)
        report(1, "Outline")

    return _PieceTask(piece_id, AREA_COST, write)


def _layer_tasks(
    layer: LayerRecipe, area_plan: _Planner, store: PieceStore, cache_dir: Path
) -> list[_PieceTask]:
    dataset = layer.dataset
    if isinstance(dataset, StaticDataset):
        if store.exists(layer.piece_id):
            return []

        return [_static_task(layer, dataset, area_plan, cache_dir)]

    tasks = []
    if not store.exists(layer.piece_id):
        tasks.append(_series_grid_task(layer, dataset, area_plan))

    tasks += [
        _chunk_task(layer, dataset, chunk, area_plan)
        for chunk in layer.chunks
        if not store.exists(chunk.piece_id)
    ]
    return tasks


def _static_task(
    layer: LayerRecipe, dataset: StaticDataset, area_plan: _Planner, cache_dir: Path
) -> _PieceTask:
    layer_plan = area_plan.layer(dataset)

    def write(temp_dir: Path, report: LayerProgress) -> None:
        write_static_piece(temp_dir, layer.piece_id, dataset, layer_plan, cache_dir, report)

    return _PieceTask(layer.piece_id, layer_cost(dataset, layer_plan, cache_dir), write)


def _series_grid_task(
    layer: LayerRecipe, dataset: SeriesDataset, area_plan: _Planner
) -> _PieceTask:
    layer_plan = area_plan.layer(dataset)

    def write(temp_dir: Path, report: LayerProgress) -> None:
        write_series_grid_piece(temp_dir, layer.piece_id, dataset, layer_plan)
        report(1, dataset.title)

    return _PieceTask(layer.piece_id, SERIES_GRID_COST, write)


def _chunk_task(
    layer: LayerRecipe, dataset: SeriesDataset, chunk: ChunkRecipe, area_plan: _Planner
) -> _PieceTask:
    layer_plan = area_plan.layer(dataset)

    def write(temp_dir: Path, report: LayerProgress) -> None:
        write_chunk_piece(
            temp_dir, chunk.piece_id, dataset, layer_plan, chunk, layer.piece_id, report
        )
        _check_unchanged(dataset, chunk)

    return _PieceTask(chunk.piece_id, len(chunk.steps) * CHUNK_STEP_COST, write)


def _check_unchanged(dataset: SeriesDataset, chunk: ChunkRecipe) -> None:
    """Refuse to publish a chunk whose local data was replaced while it was read."""
    if dataset.local_revision(chunk.steps) != chunk.revision[1]:
        raise SourceChanged(f"{dataset.title} data changed after the scene was prepared")


def record_pieces(
    db_path: Path | str, scene_id: str, recipe: SceneRecipe, store: PieceStore
) -> None:
    """Record the recipe's published pieces as used by the scene, so the sweep sees them.

    Pieces that are not published yet are skipped, so this is called before building to keep
    existing pieces safe and again after to record the new ones.
    """
    piece_ids = [recipe.area_piece_id]
    for layer in recipe.layers:
        piece_ids.append(layer.piece_id)
        piece_ids += [chunk.piece_id for chunk in layer.chunks]

    records = [
        (piece_id, store.document(piece_id)["kind"], store.size(piece_id))
        for piece_id in piece_ids
        if store.exists(piece_id)
    ]
    db.record_scene_pieces(db_path, scene_id, records)
