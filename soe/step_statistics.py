"""Per-step value statistics of a series chunk, and their merge over any run of steps.

A chunk keeps, for each step, the exact count, sum, minimum, and maximum of the values in the
area and their quantiles at SKETCH_PERCENTS. A scene then merges only the steps it shows, so
its colour range and mean follow the viewed period without reading any array.
"""

import numpy as np

from .areas import AreaError
from .sources import STOP_COUNT, TOP_PERCENTILE

# Quarter percents above the 90th keep the 98th percentile close to a read of all the values.
SKETCH_PERCENTS = np.concatenate([np.arange(90), np.linspace(90, 100, 41)])
PERCENT_TOLERANCE = 1e-9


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
    """Return the minimum, maximum, mean, and 98th percentile across all steps.

    The mean, minimum, and maximum are exact. The percentile pools the steps' quantiles, each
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

    Each step counts its runs of equal stored quantiles as point masses and spreads the
    single knot interval between two runs over the values between them, and the shares are
    added up weighted by the steps' counts. A percentile inside a point mass returns that
    stored value, so blocky data keeps its cliffs while continuous data keeps its ramps.
    """
    values = np.unique(np.concatenate([sketch["quantiles"] for sketch in sketches]))
    total_count = sum(sketch["count"] for sketch in sketches)
    cumulative = np.zeros(values.size)
    point = np.zeros(values.size)
    for sketch in sketches:
        share, mass = _run_cumulative(sketch, values)
        cumulative += sketch["count"] * share
        point += sketch["count"] * mass
    cumulative /= total_count
    point /= total_count

    below = cumulative - point
    return [_pooled_value(values, below, cumulative, percent) for percent in percents]


def _run_cumulative(sketch: dict[str, object], values: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The step's cumulative share and point mass at each value, at the sketch's resolution."""
    quantiles = np.asarray(sketch["quantiles"], dtype="float64")
    change = np.flatnonzero(np.diff(quantiles) != 0)
    ends = np.append(change, quantiles.size - 1)
    starts = np.concatenate(([0], change + 1))
    run_values = quantiles[ends]
    run_starts = SKETCH_PERCENTS[starts]
    run_tops = SKETCH_PERCENTS[ends]

    first_run_at_or_after = np.searchsorted(run_values, values, side="left")
    below = np.empty(values.size, dtype="float64")
    mass = np.zeros(values.size)

    past_last_run = first_run_at_or_after == run_values.size
    below[past_last_run] = 100.0

    within = np.flatnonzero(~past_last_run)
    run_for_value = first_run_at_or_after[within]
    exact = run_values[run_for_value] == values[within]

    exact_positions = within[exact]
    below[exact_positions] = run_starts[run_for_value[exact]]
    mass[exact_positions] = run_tops[run_for_value[exact]] - run_starts[run_for_value[exact]]

    gap_positions = within[~exact]
    gap_runs = run_for_value[~exact]
    before_first = gap_positions[gap_runs == 0]
    below[before_first] = 0.0

    after_first = gap_positions[gap_runs != 0]
    after_runs = gap_runs[gap_runs != 0]
    lower_values = run_values[after_runs - 1]
    upper_values = run_values[after_runs]
    lower_tops = run_tops[after_runs - 1]
    upper_starts = run_starts[after_runs]
    gap_fraction = (values[after_first] - lower_values) / (upper_values - lower_values)
    below[after_first] = lower_tops + gap_fraction * (upper_starts - lower_tops)

    share = below + mass

    return share, mass


def _pooled_value(
    values: np.ndarray, below: np.ndarray, cumulative: np.ndarray, percent: float
) -> float:
    """The pooled value at one percentile, snapped to a point mass holding it."""
    position = int(np.searchsorted(cumulative, percent - PERCENT_TOLERANCE))
    if position == 0:
        return float(values[0])

    if percent > below[position] + PERCENT_TOLERANCE:
        return float(values[position])

    span = below[position] - cumulative[position - 1]
    if span <= 0:
        return float(values[position])

    fraction = (percent - cumulative[position - 1]) / span
    return float(values[position - 1] + fraction * (values[position] - values[position - 1]))
