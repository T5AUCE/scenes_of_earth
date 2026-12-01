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


def test_merged_p98_of_few_distinct_values_is_a_stored_value():
    values = [12.1, 13.0, 14.4, 17.9]
    cells = [160, 140, 80, 20]
    step = np.repeat(values, cells).astype("float32")

    merged = merged_statistics([step_sketch(step, np.ones(step.size, dtype=bool))])

    assert merged["p98"] == pytest.approx(17.9, rel=1e-6)


def test_merged_p98_of_a_spike_in_a_few_cells_is_the_spike_value():
    step = np.full(1000, 10.0, dtype="float32")
    step[:50] = 50.0

    merged = merged_statistics([step_sketch(step, np.ones(step.size, dtype=bool))])

    assert merged["p98"] == 50.0


def test_merged_p98_of_two_blocky_steps_is_the_top_spike_value():
    first = np.full(1000, 10.0, dtype="float32")
    first[:50] = 50.0
    second = np.full(1000, 20.0, dtype="float32")
    second[:50] = 100.0

    merged = merged_statistics(
        [
            step_sketch(first, np.ones(first.size, dtype=bool)),
            step_sketch(second, np.ones(second.size, dtype=bool)),
        ]
    )

    assert merged["p98"] == 100.0


def test_merged_p98_of_continuous_values_over_a_few_steps_is_within_a_tenth_of_a_percent():
    generator = np.random.default_rng(11)
    steps = [generator.uniform(50.0, 150.0, CELLS).astype("float32") for _ in range(3)]
    inside = np.ones(CELLS, dtype=bool)

    merged = merged_statistics([step_sketch(step, inside) for step in steps])

    assert merged["p98"] == pytest.approx(np.percentile(np.concatenate(steps), 98), rel=0.001)
