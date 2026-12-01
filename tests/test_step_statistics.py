"""Test that merged step statistics stay close to the statistics of all the values together."""

import numpy as np
import pytest

from soe.sources import STOP_COUNT, TOP_PERCENTILE
from soe.step_statistics import merged_statistics, step_sketch, stop_quantiles

CELLS = 20_000


def rain_steps(seed: int = 7) -> list[np.ndarray]:
    """Monthly rain with many dry cells and a long upper tail, wetter in some months."""
    generator = np.random.default_rng(seed)
    steps = []
    for scale in (20, 60, 150, 90, 30, 250):
        values = generator.gamma(0.7, scale, CELLS)
        values[generator.random(CELLS) < 0.15] = 0
        steps.append(values.astype("float32"))

    return steps


def sketches_of(steps: list[np.ndarray]) -> list[dict]:
    inside = np.ones(CELLS, dtype=bool)
    return [step_sketch(step, inside) for step in steps]


def test_merged_p98_is_within_one_percent_of_the_pooled_values():
    steps = rain_steps()

    merged = merged_statistics(sketches_of(steps))

    assert merged["p98"] == pytest.approx(np.percentile(np.concatenate(steps), 98), rel=0.01)


def test_merged_colour_stops_are_within_one_percent_of_the_pooled_values():
    steps = rain_steps()
    percents = np.linspace(0, TOP_PERCENTILE, STOP_COUNT)[1:]

    stops = stop_quantiles(sketches_of(steps))

    assert stops[1:] == pytest.approx(np.percentile(np.concatenate(steps), percents), rel=0.01)


def test_merged_exact_statistics_do_not_depend_on_the_quantiles():
    steps = rain_steps()
    pooled = np.concatenate(steps)

    merged = merged_statistics(sketches_of(steps))

    assert merged["min"] == pooled.min() and merged["max"] == pooled.max()
    assert merged["mean"] == pytest.approx(pooled.mean(dtype="float64"))
