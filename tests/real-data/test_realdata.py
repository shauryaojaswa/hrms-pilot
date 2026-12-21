"""Tests over the client's seven real workbooks.

These are the checks that need a real client dataset to be worth anything. They assert two
different things and must not be confused:

  * the client's OWN arithmetic reconciles — these MUST be zero failures;
  * known data-quality anomalies in the files — these are asserted to be EXACTLY the set we
    documented, so a NEW anomaly fails the suite while the documented ones stay visible.

The workbooks are never in the repository. If they are absent (e.g. on CI) the module skips.
Point REAL_DATA_DIR at the folder that holds them.
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from hypothesis import assume, given, settings
from hypothesis import strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parent))
import harness as h  # noqa: E402

pandera = pytest.importorskip('pandera.pandas')
from pandera.pandas import Check, Column, DataFrameSchema  # noqa: E402

DATA_DIR = h.default_data_dir()
HAVE_DATA = all((DATA_DIR / wb).exists() for wb in h.WORKBOOKS)

pytestmark = pytest.mark.skipif(
    not HAVE_DATA,
    reason=f'real client workbooks not present in {DATA_DIR} (set REAL_DATA_DIR)',
)

# Documented anomalies in the files as received. A NEW anomaly changes these numbers and fails.
DOCUMENTED = {
    'p_days_gt_m_days': 2,          # UH Delhi.xlsx :: UH-DL rows 53, 64
    'missing_employee_code': 4,      # 01-Core - Final.xlsx :: Core- final rows 8-11
    'esic_expected_but_zero': 3,     # 01-Core x2, 03-UH x1
    'attendance_totals_off': 10,     # UH Delhi.xlsx :: Attendence (of 474 statements)
}


@pytest.fixture(scope='module')
def frame() -> pd.DataFrame:
    df, _sheets, problems = h.load_all(DATA_DIR)
    assert problems == [], f'could not read the workbooks: {problems}'
    assert len(df) == 201, f'expected 201 payroll rows across the seven files, got {len(df)}'
    return df


def _rule(results: list[h.RuleResult], prefix: str) -> h.RuleResult:
    for r in results:
        if r.rule.startswith(prefix):
            return r
    raise AssertionError(f'no rule starting {prefix!r} in {[r.rule for r in results]}')


# ── 1. the schema, via pandera ───────────────────────────────────────────────────────────────
def test_the_canonical_schema_holds(frame: pd.DataFrame) -> None:
    """Every column the analysis depends on exists, is numeric where it should be, and sane."""
    money_cols = {c: Column(float, Check.ge(0), nullable=True, coerce=True) for c in h.MONEY if c != 'fixed_inhand'}
    schema = DataFrameSchema(
        {
            **money_cols,
            'm_days': Column(float, Check.in_range(1, 31), nullable=True, coerce=True),
            'p_days': Column(float, Check.ge(0), nullable=True, coerce=True),
            'doj': Column(object, nullable=True),
            'location': Column(object, nullable=True),
            'state': Column(object, nullable=True),
        },
        strict=False,
        coerce=True,
    )
    schema.validate(frame, lazy=True)


# ── 2. the client's own arithmetic reconciles — MUST be zero failures ───────────────────────
def test_every_arithmetic_identity_reconciles(frame: pd.DataFrame) -> None:
    results = h.arithmetic_checks(frame)
    identities = [r for r in results if r.rule.startswith(
        ('Gross', 'E_Gross', 'Total Gross Earned', 'Total deductions', 'Net Salary', 'CTC', 'proration'))]
    assert identities, 'no identity rules were produced'
    bad = [f'{r.rule}: {r.violations}/{r.rows} max delta {r.max_abs_delta:.2f}' for r in identities if not r.ok]
    assert not bad, 'the client’s own arithmetic does not reconcile:\n' + '\n'.join(bad)


def test_pf_follows_the_client_convention_exactly(frame: pd.DataFrame) -> None:
    """PF = 12% of (E_Basic+DA + E_Other), capped at 3000 — reproduces all 201 rows."""
    r = _rule(h.statutory_checks(frame), 'PF(employee)')
    assert r.violations == 0, f'{r.violations} rows disagree:\n' + '\n'.join(r.examples)


def test_esic_matches_apart_from_the_documented_anomalies(frame: pd.DataFrame) -> None:
    r = _rule(h.statutory_checks(frame), 'ESIC(employee)')
    assert r.violations == DOCUMENTED['esic_expected_but_zero'], (
        f'{r.violations} ESIC mismatches (expected {DOCUMENTED["esic_expected_but_zero"]}):\n'
        + '\n'.join(r.examples))


# ── 3. the known data-quality anomalies are exactly the documented set ──────────────────────
def test_only_the_documented_data_anomalies_exist(frame: pd.DataFrame) -> None:
    results = h.arithmetic_checks(frame) + h.structural_checks(frame) + h.attendance_checks(DATA_DIR)

    days = _rule(results, '0 <= P_Days')
    assert days.violations == DOCUMENTED['p_days_gt_m_days'], days.examples

    codes = _rule(results, 'every row has an employee code')
    assert codes.violations == DOCUMENTED['missing_employee_code'], codes.examples

    att = _rule(results, 'attendance matrix counts = the sheet\'s own totals (UH Delhi')
    assert att.violations == DOCUMENTED['attendance_totals_off'], (
        f'{att.violations} attendance statements disagree (expected {DOCUMENTED["attendance_totals_off"]}):\n'
        + '\n'.join(att.examples))

    mee = _rule(results, 'attendance matrix counts = the sheet\'s own totals (Mee Mee')
    assert mee.violations == 0, mee.examples


# ── 4. property-based checks with hypothesis ────────────────────────────────────────────────
@given(
    amount=st.integers(min_value=0, max_value=500_000),
    m=st.integers(min_value=1, max_value=31),
    p=st.integers(min_value=0, max_value=31),
)
@settings(max_examples=400, deadline=None)
def test_proration_property(amount: int, m: int, p: int) -> None:
    """For ANY fixed amount and ANY days, the client's proration rule cannot exceed the fixed
    amount and rounds to within half a rupee. This is the property the 201 real rows exhibit."""
    assume(p <= m)
    exact = amount * p / m
    rounded = round(exact)
    assert 0 <= rounded <= amount, f'{amount} x {p}/{m} = {exact} rounded {rounded}'
    assert abs(rounded - exact) <= 0.5 + 1e-9


@given(st.data(), st.integers(min_value=0, max_value=500_000))
@settings(max_examples=200, deadline=None)
def test_proration_is_monotonic_in_paid_days(data: st.DataObject, amount: int) -> None:
    """More paid days never means less earned — the property any proration must satisfy."""
    m = 30
    p1 = data.draw(st.integers(min_value=0, max_value=m))
    p2 = data.draw(st.integers(min_value=p1, max_value=m))
    assert round(amount * p1 / m) <= round(amount * p2 / m)


def test_the_workbooks_are_all_present_and_read(frame: pd.DataFrame) -> None:
    files = sorted(frame['file'].unique())
    assert files == sorted(h.WORKBOOKS), f'workbooks read: {files}'
    assert len(frame) == 201
