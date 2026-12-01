"""Per-step value statistics of a series chunk, and their merge over any run of steps.

A chunk keeps, for each step, the exact count, sum, minimum and maximum of the values in the
area and their quantiles at SKETCH_PERCENTS. A scene then merges only the steps it shows, so
its colour range and mean follow the viewed period without reading any array.
"""

import numpy as np

from .areas import AreaError
from .sources import STOP_COUNT, TOP_PERCENTILE

# Quarter percents above the 90th keep the 98th percentile close to a read of all the values.
SKETCH_PERCENTS = np.concatenate([np.arange(90), np.linspace(90, 100, 41)])


def step_sketch(raster: np.ndarray, area_mask: np.ndarray) -> dict[str, object]:
    """The statistics of one step's values inside the area; None entries when it has no value."""
    values = raster[area_mask]
    values = values[np.isfinite(values)]
    if values.size == 0:
        return {"count": 0, "sum": 0.0, "min": None, "max": None, "quantiles": None}

    return {
        "count": int(values.size),
        "sum": float(values.sum(dtype="float64")),
        "min": float(values.min()),
        "max": float(values.max()),
        "quantiles": np.percentile(values, SKETCH_PERCENTS).tolist(),
    }


def merged_statistics(sketches: list[dict[str, object]]) -> dict[str, float]:
    """The display statistics of the values of all the steps: min, max, mean and 98th percentile.

    The mean, minimum and maximum are exact. The percentile pools the steps' quantiles, each
    weighted by the number of values it describes, so it is approximate.
    """
    filled = [sketch for sketch in sketches if sketch["count"]]
    if not filled:
        raise AreaError("No valid data inside the area")

    total_count = sum(sketch["count"] for sketch in filled)
    return {
        "min": min(sketch["min"] for sketch in filled),
        "max": max(sketch["max"] for sketch in filled),
        "mean": sum(sketch["sum"] for sketch in filled) / total_count,
        "p98": pooled_percentiles(filled, [TOP_PERCENTILE])[0],
    }


def stop_quantiles(sketches: list[dict[str, object]]) -> list[float]:
    """The pooled values at STOP_COUNT evenly spaced percentiles from 0 to TOP_PERCENTILE."""
    filled = [sketch for sketch in sketches if sketch["count"]]
    return pooled_percentiles(filled, np.linspace(0, TOP_PERCENTILE, STOP_COUNT).tolist())


def pooled_percentiles(sketches: list[dict[str, object]], percents: list[float]) -> list[float]:
    """The values at the given percentiles of the steps taken together.

    Each step's share of values at or below a value is read between its stored quantiles, and
    the shares are added up weighted by the steps' counts.
    """
    values = np.unique(np.concatenate([sketch["quantiles"] for sketch in sketches]))
    total_count = sum(sketch["count"] for sketch in sketches)
    percent_at_or_below = (
        sum(
            sketch["count"] * np.interp(values, sketch["quantiles"], SKETCH_PERCENTS)
            for sketch in sketches
        )
        / total_count
    )

    return np.interp(percents, percent_at_or_below, values).tolist()
