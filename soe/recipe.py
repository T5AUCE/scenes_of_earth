"""List the pieces a scene is made of from its request, without planning or reading any data."""

from collections.abc import Mapping
from dataclasses import dataclass

from . import piece_ids
from .areas import AreaError
from .piece_ids import Revision
from .sources import Bbox, Dataset, SeriesDataset

YEAR_START_TEMPLATE = "{year:04d}-01-01"


@dataclass(frozen=True)
class ChunkRecipe:
    """One calendar year of a series layer."""

    piece_id: str
    year: int
    steps: list[str]  # every step the dataset has in the year, not only the requested ones
    revision: Revision


@dataclass(frozen=True)
class LayerRecipe:
    """A layer of the scene and the pieces it reads."""

    dataset: Dataset
    piece_id: str  # the static piece, or the grid piece of a series
    steps: list[str]  # the requested steps; empty for a static layer
    chunks: list[ChunkRecipe]  # empty for a static layer


@dataclass(frozen=True)
class SceneRecipe:
    """Every piece of a scene and the id the pieces give it."""

    scene_id: str
    area_piece_id: str
    period: tuple[str, str] | None
    layers: list[LayerRecipe]


def make_recipe(
    geometry_id: str,
    bbox: Bbox,
    datasets: list[Dataset],
    period: tuple[str, str] | None,
    revisions: Mapping[str, Revision],
) -> SceneRecipe:
    """The pieces of a scene, in layer order, with static layers first.

    `bbox` is the area's bounds with a margin, which the geology layer matches against its
    regional sources. `revisions` holds the revision of each chunk under revision_key. Raises
    AreaError when a series layer has no step in the period.
    """
    ordered = sorted(datasets, key=lambda dataset: dataset.time_varying)
    layers = [_layer_recipe(geometry_id, bbox, dataset, period, revisions) for dataset in ordered]
    area_id = piece_ids.area_piece_id(geometry_id)
    all_ids = [area_id] + [piece_id for layer in layers for piece_id in _layer_piece_ids(layer)]

    return SceneRecipe(piece_ids.scene_id(all_ids, period), area_id, period, layers)


def chunk_steps(dataset: SeriesDataset, period: tuple[str, str]) -> dict[int, list[str]]:
    """Every step of each calendar year that holds a requested step, by year.

    Raises AreaError when the dataset has no step in the period.
    """
    requested = dataset.steps(*period)
    if not requested:
        raise AreaError(f"{dataset.id} has no data in the requested period")

    years = sorted({int(step[:4]) for step in requested})
    return {year: _steps_of_year(dataset, year) for year in years}


def revision_key(dataset_id: str, year: int) -> str:
    """The key of a chunk's revision in the request and in make_recipe's `revisions`."""
    return f"{dataset_id}:{year}"


def _layer_recipe(
    geometry_id: str,
    bbox: Bbox,
    dataset: Dataset,
    period: tuple[str, str] | None,
    revisions: Mapping[str, Revision],
) -> LayerRecipe:
    if not isinstance(dataset, SeriesDataset):
        return LayerRecipe(dataset, piece_ids.static_piece_id(geometry_id, dataset, bbox), [], [])

    grid_id = piece_ids.series_grid_piece_id(geometry_id, dataset, bbox)
    chunks = [
        _chunk_recipe(grid_id, year, steps, revisions[revision_key(dataset.id, year)])
        for year, steps in chunk_steps(dataset, period).items()
    ]

    return LayerRecipe(dataset, grid_id, dataset.steps(*period), chunks)


def _chunk_recipe(grid_id: str, year: int, steps: list[str], revision: Revision) -> ChunkRecipe:
    return ChunkRecipe(piece_ids.chunk_piece_id(grid_id, steps, revision), year, steps, revision)


def _layer_piece_ids(layer: LayerRecipe) -> list[str]:
    return [layer.piece_id, *(chunk.piece_id for chunk in layer.chunks)]


def _steps_of_year(dataset: SeriesDataset, year: int) -> list[str]:
    first_day = YEAR_START_TEMPLATE.format(year=year)
    next_year_first_day = YEAR_START_TEMPLATE.format(year=year + 1)
    return [step for step in dataset.steps(first_day, next_year_first_day) if int(step[:4]) == year]
