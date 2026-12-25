#!/usr/bin/env python3
"""Property-based HTTP E2E fuzzing for the HRMS API (Hypothesis + Pandera).

RUN ONLY AGAINST AN ISOLATED LOOPBACK API (AUTH_MODE=dev). The lead runs this
script; it never starts a server, touches a database, or calls any external URL.

Four Hypothesis suites, run sequentially:

  1. onboarding workbook preview/read/commit: row conservation and honesty
  2. salary register preview: exact paise oracle, no negative amounts accepted
  3. wide attendance workbook: exact letters, exact summary reconciliation
  4. payroll preview: valid policy patches + per-employee accounting identity

Environment (supplied by the lead):
  API_BASE        default http://127.0.0.1:3100
  TENANT_ID       pre-provisioned isolated synthetic tenant uuid
  LOCATION_ID     work_location uuid in that tenant
  USER_IDS_JSON   JSON list of >= 30 distinct pre-provisioned user uuid strings
  EMP_IDS_JSON    JSON list of >= 60 existing employee uuid strings in TENANT_ID
  EMP_CODES_JSON  JSON list of employee_code strings parallel to EMP_IDS_JSON
  HYP_EXAMPLES    max examples per @given suite (default 25)

Output: a single line `HYPOTHESIS_SUMMARY=<json>`; exit code 0 only when all
four suites pass. Counterexample text is truncated to <= 500 characters.
"""

from __future__ import annotations

import datetime as _dt
import io
import json
import os
import sys
from urllib.parse import quote

import pandas as pd
import requests
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from openpyxl import Workbook

try:  # Pandera >= 0.20 ships `pandera.pandas`; older releases export at top level.
    import pandera.pandas as pa
except Exception:  # pragma: no cover - older pandera
    import pandera as pa

XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
API_BASE = os.environ.get("API_BASE", "http://127.0.0.1:3100").rstrip("/")
TENANT_ID = os.environ.get("TENANT_ID", "").strip()
LOCATION_ID = os.environ.get("LOCATION_ID", "").strip()

_FALLBACK_UUID = "00000000-0000-4000-8000-000000000001"
_FALLBACK_CODES = [f"FALLBACK-{i:03d}" for i in range(1, 9)]


def _env_list(name: str, fallback: list[str]) -> list:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return list(fallback)
    try:
        parsed = json.loads(raw)
    except Exception:
        return list(fallback)
    if not isinstance(parsed, list) or not parsed:
        return list(fallback)
    return parsed


USER_IDS: list[str] = [str(x) for x in _env_list("USER_IDS_JSON", [_FALLBACK_UUID])]
EMP_IDS: list[str] = [str(x) for x in _env_list("EMP_IDS_JSON", [_FALLBACK_UUID])]
EMP_CODES: list[str] = [str(x) for x in _env_list("EMP_CODES_JSON", _FALLBACK_CODES)]

try:
    MAX_EXAMPLES = max(1, int(os.environ.get("HYP_EXAMPLES", "25")))
except ValueError:
    MAX_EXAMPLES = 25

HYPOTHESIS_SETTINGS = settings(
    max_examples=MAX_EXAMPLES,
    deadline=None,
    suppress_health_check=[HealthCheck.too_slow],
    # Never persist the Hypothesis example database into the repo.
    database=None,
)

# ---------------------------------------------------------------------------
# Pandera schema: every onboarding row is structurally validated BEFORE it is
# serialised into the workbook, so schema bugs in our generator fail clearly.
# ---------------------------------------------------------------------------

ONBOARDING_HEADERS = [
    "Emp Code",
    "Employee's Name",
    "Father's Name",
    "DOB",
    "Gender",
    "DOJ",
    "Mobile",
    "PAN",
    "UAN",
    "ESIC",
    "Aadhaar No",
]
ONBOARDING_FIELDS = [
    "code",
    "name",
    "father",
    "dob",
    "gender",
    "doj",
    "mobile",
    "pan",
    "uan",
    "esic",
    "aadhaar",
]

_DATE_RE = r"^\d{4}-\d{2}-\d{2}$"
ONBOARDING_SCHEMA = pa.DataFrameSchema(
    {
        "code": pa.Column(str, nullable=False, checks=pa.Check.str_matches(r"^[A-Za-z0-9]*$")),
        "name": pa.Column(str, nullable=False),
        "father": pa.Column(str, nullable=False),
        "dob": pa.Column(str, nullable=False, checks=pa.Check.str_matches(_DATE_RE)),
        "gender": pa.Column(str, nullable=False, checks=pa.Check.isin(["MALE", "FEMALE", "OTHER"])),
        "doj": pa.Column(str, nullable=False, checks=pa.Check.str_matches(_DATE_RE)),
        "mobile": pa.Column(str, nullable=False, checks=pa.Check.str_matches(r"^\d{10}$")),
        "pan": pa.Column(str, nullable=False),
        "uan": pa.Column(str, nullable=False),
        "esic": pa.Column(str, nullable=False),
        "aadhaar": pa.Column(str, nullable=False),
    },
    strict=True,
    coerce=False,
)

# ---------------------------------------------------------------------------
# Test bookkeeping and pure helpers
# ---------------------------------------------------------------------------

SUITE_NAMES = [
    "test_onboarding_row_conservation_and_honesty",
    "test_salary_import_exact_paise_oracle",
    "test_wide_attendance_exact_letters_and_summaries",
    "test_payroll_preview_policy_and_paises_invariants",
]
_EXAMPLES_RUN = {name: 0 for name in SUITE_NAMES}
_CURRENT_SUITE = SUITE_NAMES[0]


def _tick_example() -> int:
    _EXAMPLES_RUN[_CURRENT_SUITE] += 1
    return _EXAMPLES_RUN[_CURRENT_SUITE]


def _truncate(text: str, limit: int = 500) -> str:
    if len(text) <= limit:
        return text
    return text[: limit - 3] + "..."


def _fmt_rupees(paise: int) -> str:
    """Exact decimal-rupee text from integer paise, with Indian-grouping-free
    thousands commas accepted by parseMoneyCell ("15,000.50"). Never a float."""
    if not isinstance(paise, int) or isinstance(paise, bool):
        raise TypeError("paise must be an int")
    if paise < 0:
        raise ValueError("paise must be non-negative")
    rupees, rem = divmod(paise, 100)
    return f"{rupees:,}.{rem:02d}"


def _auth_headers(user_id: str, roles: str) -> dict[str, str]:
    return {
        "x-tenant-id": TENANT_ID,
        "x-user-id": user_id,
        "x-roles": roles,
    }


def _rotate_user(example_no: int, salt: int) -> str:
    # Per-user buckets (write 600/min, payroll_preview 30/min) are spread across
    # all supplied users; there are >= 30 of them, so <= 25 previews touch each
    # user at most once by default.
    idx = (example_no + abs(int(salt))) % len(USER_IDS)
    return USER_IDS[idx]


def _workbook_bytes(sheets: list[tuple[str, list[list[object]]]]) -> bytes:
    wb = Workbook()
    first = True
    for name, rows in sheets:
        ws = wb.active if first else wb.create_sheet()
        ws.title = name
        first = False
        for row in rows:
            ws.append(list(row))
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _expect_status(resp: requests.Response, expected: object, label: str) -> None:
    allowed = expected if isinstance(expected, (tuple, list, set)) else (expected,)
    if resp.status_code not in allowed:
        body = _truncate(resp.text or "", 600)
        raise AssertionError(f"{label}: expected HTTP {sorted(allowed)}, got {resp.status_code}; body={body}")


def _json_body(resp: requests.Response, label: str) -> dict:
    try:
        data = resp.json()
    except Exception as exc:
        raise AssertionError(
            f"{label}: response was not JSON ({exc}); body={_truncate(resp.text or '', 600)}"
        ) from None
    if not isinstance(data, dict):
        raise AssertionError(f"{label}: expected JSON object, got {type(data).__name__}: {_truncate(str(data), 500)}")
    return data


def _as_int(value: object, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise AssertionError(f"{label}: expected integer/paise string, got {value!r}")
    try:
        return int(value)
    except Exception:
        raise AssertionError(f"{label}: not an integer value: {value!r}") from None


# ---------------------------------------------------------------------------
# Suite 1: onboarding workbook preview + GET + commit idempotency
# ---------------------------------------------------------------------------

SYLLABLES = [
    "Aarav", "Bhavna", "Chandra", "Devika", "Eshan", "Farhan", "Gauri", "Harish",
    "Ira", "Jatin", "Kavya", "Lalit", "Meera", "Nikhil", "Oorja", "Pranav",
    "Qadir", "Rohan", "Sanya", "Tarun", "Uma", "Varun", "Wamiqa", "Xavier",
    "Yash", "Zoya", "Advik", "Bela", "Chetan", "Dia", "Ekant", "Falguni",
    "Girish", "Hema", "Ishaan", "Jaya", "Kiran", "Lina", "Manav", "Naina",
]
ONBOARDING_CATEGORIES = ["valid", "missing_code", "bad_pan", "bad_aadhaar_len"]


def _syllable(salt: int, idx: int, base: int) -> str:
    return SYLLABLES[(salt + idx * 17 + base * 29) % len(SYLLABLES)]


def _onboarding_row(salt: int, idx: int, spec: tuple[str, int, int, int, str]) -> dict[str, str]:
    category, year, month, day, gender = spec
    code = f"HY{salt % 100000:05d}{idx:02d}"
    if category == "missing_code":
        code = ""
    name = f"{_syllable(salt, idx, 1)} {_syllable(salt, idx, 2)}"
    father = f"{_syllable(salt, idx, 3)} {_syllable(salt, idx, 4)}"
    dob = f"{year:04d}-{month:02d}-{day:02d}"
    mobile = f"9{((salt * 7919 + idx * 104729) % 1_000_000_000):09d}"
    row = {
        "code": code,
        "name": name,
        "father": father,
        "dob": dob,
        "gender": gender,
        "doj": "2024-04-01",
        "mobile": mobile,
        "pan": "",
        "uan": "",
        "esic": "",
        "aadhaar": "",
    }
    if category == "bad_pan":
        row["pan"] = "12345"
    elif category == "bad_aadhaar_len":
        row["aadhaar"] = "12345678901"  # 11 digits: wrong length
    return row


@st.composite
def onboarding_case(draw: st.DrawFn) -> dict:
    salt = draw(st.integers(min_value=0, max_value=10**9))
    specs = draw(
        st.lists(
            st.tuples(
                st.sampled_from(ONBOARDING_CATEGORIES),
                st.integers(min_value=1960, max_value=2004),
                st.integers(min_value=1, max_value=12),
                st.integers(min_value=1, max_value=28),
                st.sampled_from(["MALE", "FEMALE", "OTHER"]),
            ),
            min_size=1,
            max_size=10,
        )
    )
    rows = [_onboarding_row(salt, idx, spec) for idx, spec in enumerate(specs)]
    return {"salt": salt, "rows": rows}


def _validate_onboarding_rows(rows: list[dict[str, str]]) -> pd.DataFrame:
    frame = pd.DataFrame(
        [{field: str(row[field]) for field in ONBOARDING_FIELDS} for row in rows],
        columns=ONBOARDING_FIELDS,
    )
    ONBOARDING_SCHEMA.validate(frame)
    return frame


def _onboarding_workbook(rows: list[dict[str, str]]) -> bytes:
    data_rows = [[row[field] for field in ONBOARDING_FIELDS] for row in rows]
    return _workbook_bytes([("Employee Master", [list(ONBOARDING_HEADERS), *data_rows])])


_OUTCOME_TO_COUNT = {
    "CREATE": "create",
    "UPDATE": "update",
    "UNCHANGED": "unchanged",
    "NEEDS_DECISION": "needsDecision",
    "REJECT": "rejected",
}


@HYPOTHESIS_SETTINGS
@given(case=onboarding_case())
def test_onboarding_row_conservation_and_honesty(case: dict) -> None:
    example_no = _tick_example()
    salt: int = case["salt"]
    rows: list[dict[str, str]] = case["rows"]
    total_rows = len(rows)

    # Pandera validates the generated structure before serialisation so a
    # generator/schema bug cannot masquerade as an API failure.
    _validate_onboarding_rows(rows)
    workbook = _onboarding_workbook(rows)

    user = _rotate_user(example_no, salt)
    write_headers = {**_auth_headers(user, "hr.view,hr.write"), "Content-Type": XLSX_CONTENT_TYPE, "x-file-name": "hyf-onboarding.xlsx"}
    mappings = quote(json.dumps({"locationId": LOCATION_ID}))
    resp = requests.post(
        f"{API_BASE}/v1/employee-imports?mappings={mappings}",
        data=workbook,
        headers=write_headers,
        timeout=60,
    )
    _expect_status(resp, 201, "onboarding preview")
    data = _json_body(resp, "onboarding preview")

    import_id = data.get("importId")
    if not isinstance(import_id, str) or not import_id:
        raise AssertionError(f"onboarding preview: missing importId; body={_truncate(resp.text, 600)}")

    counts = data.get("counts")
    expected_keys = ["create", "update", "unchanged", "needsDecision", "rejected"]
    if not isinstance(counts, dict) or any(not isinstance(counts.get(k), int) for k in expected_keys):
        raise AssertionError(f"onboarding preview: bad counts {counts!r}; body={_truncate(resp.text, 600)}")
    if sum(counts[k] for k in expected_keys) != total_rows:
        raise AssertionError(
            f"onboarding preview: counts sum {sum(counts[k] for k in expected_keys)} != generated rows {total_rows}; counts={counts}"
        )

    preview_rows = data.get("rows")
    if not isinstance(preview_rows, list) or len(preview_rows) != total_rows:
        raise AssertionError(
            f"onboarding preview: expected {total_rows} rows, got {len(preview_rows) if isinstance(preview_rows, list) else preview_rows!r}"
        )

    derived = {k: 0 for k in expected_keys}
    for row in preview_rows:
        if not isinstance(row, dict):
            raise AssertionError(f"onboarding preview: row is not an object: {row!r}")
        outcome = row.get("outcome")
        if outcome not in _OUTCOME_TO_COUNT:
            raise AssertionError(f"onboarding preview: unknown outcome {outcome!r} in row {row!r}")
        derived[_OUTCOME_TO_COUNT[outcome]] += 1
        if outcome == "REJECT":
            reason = row.get("reason")
            if not isinstance(reason, str) or not reason.strip():
                raise AssertionError(f"onboarding preview: REJECT row without machine reason: {row!r}")
    if derived != {k: counts[k] for k in expected_keys}:
        raise AssertionError(f"onboarding preview: reported counts {counts} disagree with row outcomes {derived}")

    read_headers = _auth_headers(user, "hr.view,hr.write")
    got = requests.get(f"{API_BASE}/v1/employee-imports/{import_id}", headers=read_headers, timeout=60)
    _expect_status(got, 200, "onboarding GET batch")
    got_data = _json_body(got, "onboarding GET batch")
    got_rows = got_data.get("rows")
    if not isinstance(got_rows, list) or len(got_rows) != total_rows:
        raise AssertionError(
            f"onboarding GET: expected {total_rows} rows, got {len(got_rows) if isinstance(got_rows, list) else got_rows!r}"
        )
    for row in got_rows:
        if not isinstance(row, dict):
            raise AssertionError(f"onboarding GET: row is not an object: {row!r}")
        if row.get("outcome") == "REJECT":
            reason = row.get("reason")
            if not isinstance(reason, str) or not reason.strip():
                raise AssertionError(f"onboarding GET: REJECT row without machine reason: {row!r}")

    # First commit: idempotency-key is unique per import/salt.
    commit_headers = {**_auth_headers(user, "hr.view,hr.write"), "Idempotency-Key": f"hyf-commit-{import_id}-{salt}"}
    commit = requests.post(f"{API_BASE}/v1/employee-imports/{import_id}/commit", headers=commit_headers, timeout=60)
    _expect_status(commit, 201, "onboarding first commit")
    committed = _json_body(commit, "onboarding first commit")
    if committed.get("alreadyCommitted") is not False:
        raise AssertionError(f"onboarding first commit: alreadyCommitted should be False, got {committed.get('alreadyCommitted')!r}")

    n_create = counts["create"]
    created = _as_int(committed.get("created"), "commit.created")
    failed = _as_int(committed.get("failed"), "commit.failed")
    if not (created + failed <= n_create):
        raise AssertionError(f"commit: created({created}) + failed({failed}) > CREATE rows({n_create})")
    if not (created <= n_create):
        raise AssertionError(f"commit: created={created} > CREATE rows({n_create})")
    if failed < 0:
        raise AssertionError(f"commit: failed={failed} is negative")

    # Second commit with a FRESH Idempotency-Key: batch state itself says
    # already committed and writes nothing.
    recommit_headers = {**_auth_headers(user, "hr.view,hr.write"), "Idempotency-Key": f"hyf-recommit-{import_id}-{salt}"}
    recommit = requests.post(f"{API_BASE}/v1/employee-imports/{import_id}/commit", headers=recommit_headers, timeout=60)
    _expect_status(recommit, 201, "onboarding second commit")
    recommitted = _json_body(recommit, "onboarding second commit")
    if recommitted.get("alreadyCommitted") is not True:
        raise AssertionError(f"second commit: alreadyCommitted should be True, got {recommitted.get('alreadyCommitted')!r}")
    if recommitted.get("created") != created or recommitted.get("failed") != failed:
        raise AssertionError(
            f"second commit: summary changed (created {recommitted.get('created')!r} vs {created}, failed {recommitted.get('failed')!r} vs {failed})"
        )


# ---------------------------------------------------------------------------
# Suite 2: salary register preview, exact paise oracle, negative refusal
# ---------------------------------------------------------------------------

SALARY_HEADERS = ["Emp Code", "Basic + DA", "HRA"]
NEGATIVE_SENTINEL = "-5.00"


@st.composite
def salary_case(draw: st.DrawFn) -> dict:
    salt = draw(st.integers(min_value=0, max_value=10**9))
    pairs = draw(
        st.lists(
            st.tuples(
                st.sampled_from(EMP_CODES),
                st.integers(min_value=1, max_value=30_000_000),
                st.one_of(st.none(), st.integers(min_value=1, max_value=10_000_000)),
            ),
            unique_by=lambda item: item[0],
            min_size=1,
            max_size=4,
        )
    )
    chosen_codes = {code for code, _, _ in pairs}
    negative_code = next((code for code in EMP_CODES if code not in chosen_codes), None)
    if negative_code is None:
        raise AssertionError("EMP_CODES_JSON needs at least 5 distinct codes for the salary oracle")
    return {"salt": salt, "pairs": pairs, "negativeCode": negative_code}


@HYPOTHESIS_SETTINGS
@given(case=salary_case())
def test_salary_import_exact_paise_oracle(case: dict) -> None:
    example_no = _tick_example()
    salt: int = case["salt"]
    pairs: list[tuple[str, int, int | None]] = case["pairs"]
    negative_code: str = case["negativeCode"]

    rows: list[list[object]] = []
    for code, basic_paise, hra_paise in pairs:
        rows.append([code, _fmt_rupees(basic_paise), _fmt_rupees(hra_paise) if hra_paise is not None else None])
    rows.append([negative_code, NEGATIVE_SENTINEL, None])
    # Make sure the oracle itself is internally consistent before calling HTTP.
    for basic_paise, hra_paise in [(b, h) for _, b, h in pairs]:
        expected_total_paise = basic_paise + (hra_paise or 0)
        if expected_total_paise <= 0:
            raise AssertionError("positive salary rows must sum to a positive paise total")

    workbook = _workbook_bytes([("Salary Register", [list(SALARY_HEADERS), *rows])])
    user = _rotate_user(example_no, salt)
    headers = {**_auth_headers(user, "hr.view,hr.write"), "Content-Type": XLSX_CONTENT_TYPE, "x-file-name": "hyf-salary.xlsx"}
    resp = requests.post(
        f"{API_BASE}/v1/salary-imports?validFrom=2026-10-01",
        data=workbook,
        headers=headers,
        timeout=60,
    )
    _expect_status(resp, 201, "salary preview")
    data = _json_body(resp, "salary preview")
    if data.get("status") != "PREVIEWED":
        raise AssertionError(f"salary preview: expected status PREVIEWED, got {data.get('status')!r}")
    import_id = data.get("importId")
    if not isinstance(import_id, str) or not import_id:
        raise AssertionError(f"salary preview: missing importId; body={_truncate(resp.text, 600)}")

    response_rows = data.get("rows")
    if not isinstance(response_rows, list):
        raise AssertionError(f"salary preview: rows is not a list; body={_truncate(resp.text, 600)}")
    by_code: dict[str, dict] = {}
    for row in response_rows:
        if isinstance(row, dict) and isinstance(row.get("employeeCode"), str):
            by_code.setdefault(row["employeeCode"], row)

    counts = data.get("counts")
    if isinstance(counts, dict):
        total_reported = sum(v for v in counts.values() if isinstance(v, int))
        if total_reported != len(rows):
            raise AssertionError(f"salary preview: counts {counts} do not cover all {len(rows)} generated rows")

    body_excerpt = _truncate(resp.text, 600)
    for code, basic_paise, hra_paise in pairs:
        row = by_code.get(code)
        if row is None:
            raise AssertionError(f"salary preview: positive row for code {code!r} missing from response rows; body={body_excerpt}")
        outcome = row.get("outcome")
        if outcome == "REJECT":
            raise AssertionError(
                f"salary preview: positive amount row {code!r} was REJECTED reason={row.get('reason')!r}; body={body_excerpt}"
            )
        if outcome not in ("CREATE", "UPDATE", "UNCHANGED"):
            raise AssertionError(f"salary preview: unexpected outcome {outcome!r} for {code!r}; body={body_excerpt}")
        monthly = row.get("monthly")
        if not isinstance(monthly, dict):
            raise AssertionError(f"salary preview: row {code!r} has no monthly map; body={body_excerpt}")
        got_basic = monthly.get("BASIC")
        if got_basic != str(basic_paise):
            raise AssertionError(
                f"salary preview: {code!r} monthly.BASIC={got_basic!r} != exact paise {str(basic_paise)!r}"
            )
        if hra_paise is not None:
            got_hra = monthly.get("HRA")
            if got_hra != str(hra_paise):
                raise AssertionError(
                    f"salary preview: {code!r} monthly.HRA={got_hra!r} != exact paise {str(hra_paise)!r}"
                )
        else:
            if "HRA" in monthly and monthly.get("HRA") not in (None, ""):
                raise AssertionError(f"salary preview: blank HRA cell must be omitted, got {monthly.get('HRA')!r}")
        expected_ctc = (basic_paise + (hra_paise or 0)) * 12
        got_ctc = row.get("ctcPaise")
        if got_ctc != str(expected_ctc):
            raise AssertionError(f"salary preview: {code!r} ctcPaise={got_ctc!r} != exact {str(expected_ctc)!r}")

    neg_row = by_code.get(negative_code)
    if neg_row is None:
        raise AssertionError(f"salary preview: negative-amount row {negative_code!r} missing; body={body_excerpt}")
    if neg_row.get("outcome") != "REJECT":
        raise AssertionError(
            f"salary preview: negative amount row must be REJECT, got {neg_row.get('outcome')!r}; row={neg_row!r}"
        )
    neg_reason = neg_row.get("reason")
    if not isinstance(neg_reason, str) or not neg_reason.strip():
        raise AssertionError(f"salary preview: negative amount row has no machine reason: {neg_row!r}")
    neg_monthly = neg_row.get("monthly") or {}
    if not isinstance(neg_monthly, dict):
        raise AssertionError(f"salary preview: negative row monthly is not a map: {neg_monthly!r}")
    if neg_monthly.get("BASIC") is not None:
        raise AssertionError(f"salary preview: negative row must not carry monthly.BASIC, got {neg_monthly.get('BASIC')!r}")
    for comp_code, value in neg_monthly.items():
        if str(value).strip().startswith("-") or (str(value).lstrip("-").isdigit() and int(value) < 0):
            raise AssertionError(f"salary preview: negative monthly paise written for {comp_code!r}: {value!r}")
    # Preview only: never commit in this suite (no salary versions written).


# ---------------------------------------------------------------------------
# Suite 3: wide attendance workbook, exact letters and exact summary totals
# ---------------------------------------------------------------------------

WIDE_LETTERS = ["P", "A", "O", "H"]
WIDE_BASE_DATE = _dt.date(2028, 1, 1)


@st.composite
def wide_attendance_case(draw: st.DrawFn) -> dict:
    salt = draw(st.integers(min_value=0, max_value=10**9))
    row_count = draw(st.integers(min_value=1, max_value=4))
    codes = draw(st.lists(st.sampled_from(EMP_CODES), unique=True, min_size=row_count, max_size=row_count))
    n_days = draw(st.integers(min_value=7, max_value=14))
    # Offset by up to ~18000 days (~49 years) so examples rarely share dates.
    start = WIDE_BASE_DATE + _dt.timedelta(days=salt % 18000)
    dates = [(start + _dt.timedelta(days=offset)).isoformat() for offset in range(n_days)]
    rows = []
    for idx, code in enumerate(codes):
        letters = draw(
            st.lists(st.sampled_from(WIDE_LETTERS), min_size=n_days, max_size=n_days)
        )
        rows.append({"code": code, "name": f"Person {code}", "letters": letters})
    return {"salt": salt, "dates": dates, "rows": rows}


@HYPOTHESIS_SETTINGS
@given(case=wide_attendance_case())
def test_wide_attendance_exact_letters_and_summaries(case: dict) -> None:
    example_no = _tick_example()
    salt: int = case["salt"]
    dates: list[str] = case["dates"]
    rows: list[dict] = case["rows"]
    n_days = len(dates)
    assert 7 <= n_days <= 14

    header = ["Name", "Emp Code", *dates, "Total P", "Total A", "Total O", "Total H"]
    sheet_rows: list[list[object]] = [header]
    for row in rows:
        letters: list[str] = row["letters"]
        if len(letters) != n_days:
            raise AssertionError(f"wide attendance generator mismatch: {len(letters)} letters vs {n_days} dates")
        counted = {
            code: sum(1 for letter in letters if letter == code)
            for code in WIDE_LETTERS
        }
        sheet_rows.append(
            [row["name"], row["code"], *letters, counted["P"], counted["A"], counted["O"], counted["H"]]
        )
    workbook = _workbook_bytes([("Attendance", sheet_rows)])

    user = _rotate_user(example_no, salt)
    headers = _auth_headers(user, "hr.write")
    resp = requests.post(
        f"{API_BASE}/v1/attendance/import/xlsx",
        files={"file": ("attendance.xlsx", workbook, XLSX_CONTENT_TYPE)},
        headers=headers,
        timeout=60,
    )
    _expect_status(resp, 201, "wide attendance import")
    data = _json_body(resp, "wide attendance import")
    body_excerpt = _truncate(resp.text, 600)
    expected_rows = len(rows)

    if data.get("format") != "wide":
        raise AssertionError(f"wide attendance: format={data.get('format')!r} != 'wide'; body={body_excerpt}")
    if data.get("summaryMismatches") != 0:
        raise AssertionError(f"wide attendance: summaryMismatches={data.get('summaryMismatches')!r} != 0; body={body_excerpt}")
    if data.get("unreadableCells") != 0:
        raise AssertionError(f"wide attendance: unreadableCells={data.get('unreadableCells')!r} != 0; body={body_excerpt}")
    errors = data.get("errors")
    if not isinstance(errors, list) or len(errors) != 0:
        raise AssertionError(f"wide attendance: expected 0 errors, got {errors!r}; body={body_excerpt}")
    if data.get("rowsImported") != expected_rows:
        raise AssertionError(
            f"wide attendance: rowsImported={data.get('rowsImported')!r} != {expected_rows}; body={body_excerpt}"
        )
    if data.get("rows") != expected_rows:
        raise AssertionError(f"wide attendance: rows={data.get('rows')!r} != {expected_rows}; body={body_excerpt}")
    if data.get("rejected") not in (0, None):
        raise AssertionError(f"wide attendance: rejected={data.get('rejected')!r}; body={body_excerpt}")


# ---------------------------------------------------------------------------
# Suite 4: payroll preview policy patches + integer accounting invariants
# ---------------------------------------------------------------------------

COMPONENT_CODES = ["BASIC", "HRA", "SPECIAL_ALLOWANCE", "CONVEYANCE", "BONUS", "INCENTIVE"]
DECIMAL_STRINGS = ["0", "0.05", "0.1", "0.25", "0.5", "1", "1.5", "2", "2.5", "3"]


@st.composite
def policy_patch(draw: st.DrawFn) -> dict:
    """Every field/value drawn here is schema-valid per readPolicyPatch in
    apps/api/src/payroll/payroll-policy.ts (no unknown keys, exact types)."""
    patch: dict[str, object] = {}
    if draw(st.booleans()):
        patch["lopModel"] = draw(st.sampled_from(["FIXED_DIVISOR", "CALENDAR_DAYS"]))
    if draw(st.booleans()):
        patch["lopDivisor"] = draw(st.integers(min_value=1, max_value=31))
    if draw(st.booleans()):
        patch["otDivisorDays"] = draw(st.integers(min_value=1, max_value=365))
    if draw(st.booleans()):
        patch["otHoursPerDay"] = draw(st.integers(min_value=1, max_value=24))
    if draw(st.booleans()):
        patch["otMultiplier"] = draw(st.sampled_from(DECIMAL_STRINGS))
    if draw(st.booleans()):
        patch["gratuityProvisionRate"] = draw(st.sampled_from(DECIMAL_STRINGS))
    if draw(st.booleans()):
        patch["bonusProvisionRate"] = draw(st.sampled_from(DECIMAL_STRINGS))
    for flag in ["wageFloorEnabled", "requireLockedAttendance", "periodCredit", "esiAutoApplicability"]:
        if draw(st.booleans()):
            patch[flag] = draw(st.booleans())
    if draw(st.booleans()):
        patch["esiLimitCrossingAction"] = draw(st.sampled_from(["WARN", "BLOCK"]))
    if draw(st.booleans()):
        patch["roundingReconciliation"] = draw(st.sampled_from(["BALANCE", "COMPONENT_SUM"]))
    if draw(st.booleans()):
        patch["incentiveGrossUpRate"] = draw(st.sampled_from(["0", "0.1", "0.25", "0.5", "1"]))
    if draw(st.booleans()):
        patch["minimumNetPaise"] = draw(
            st.one_of(st.none(), st.integers(min_value=0, max_value=10_000_000).map(str))
        )
    if draw(st.booleans()):
        patch["esiWageComponents"] = draw(
            st.one_of(
                st.none(),
                st.lists(st.sampled_from(COMPONENT_CODES), min_size=0, max_size=3),
            )
        )
    if draw(st.booleans()):
        patch["incentiveGrossUpCodes"] = draw(
            st.one_of(
                st.none(),
                st.lists(st.sampled_from(COMPONENT_CODES), min_size=0, max_size=3),
            )
        )
    if draw(st.booleans()):
        patch["esiApplicabilityComponents"] = draw(
            st.one_of(
                st.none(),
                st.lists(st.sampled_from(COMPONENT_CODES), min_size=0, max_size=3),
            )
        )
    if draw(st.booleans()):
        patch["esiWageComponents"] = draw(
            st.one_of(
                st.none(),
                st.lists(st.sampled_from(COMPONENT_CODES), min_size=0, max_size=3),
            )
        )
    return patch


@st.composite
def payroll_preview_case(draw: st.DrawFn) -> dict:
    salt = draw(st.integers(min_value=0, max_value=10**9))
    employee_ids = draw(
        st.lists(st.sampled_from(EMP_IDS), unique=True, min_size=1, max_size=3)
    )
    policy = draw(policy_patch())
    return {"salt": salt, "employeeIds": employee_ids, "policy": policy}


def _assert_preview_accounting_identity(data: dict, requested_ids: list[str], response_text: str) -> None:
    excerpt = _truncate(json.dumps(data, ensure_ascii=False), 600)

    def fail(message: str) -> None:
        raise AssertionError(f"payroll preview: {message}; response={excerpt}")

    results = data.get("results")
    if not isinstance(results, list):
        fail(f"missing results array (keys={sorted(data.keys())})")
    if len(results) != len(requested_ids):
        fail(f"results length {len(results)} != requested employees {len(requested_ids)}")

    requested_set = set(requested_ids)
    seen: set[str] = set()
    sum_gross = 0
    sum_deductions = 0
    sum_net = 0
    for result in results:
        if not isinstance(result, dict):
            fail(f"result entry is not an object: {result!r}")
        employee_id = result.get("employeeId")
        if not isinstance(employee_id, str) or employee_id not in requested_set:
            fail(f"unexpected employeeId {employee_id!r} in results")
        if employee_id in seen:
            fail(f"duplicate employeeId {employee_id!r} in results")
        seen.add(employee_id)
        try:
            gross = _as_int(result["grossPaise"], f"result[{employee_id}].grossPaise")
            deductions = _as_int(result["employeeDeductionsPaise"], f"result[{employee_id}].employeeDeductionsPaise")
            net = _as_int(result["netPaise"], f"result[{employee_id}].netPaise")
        except KeyError as missing:
            fail(f"result for {employee_id} missing key {missing!r} (keys={sorted(result.keys())})")
            return
        except AssertionError as exc:
            fail(str(exc))
            return
        if gross - deductions != net:
            fail(
                f"accounting identity broken for employee {employee_id}: "
                f"grossPaise {gross} - employeeDeductionsPaise {deductions} != netPaise {net}"
            )
        sum_gross += gross
        sum_deductions += deductions
        sum_net += net

    if seen != requested_set:
        fail(f"results employeeIds {sorted(seen)} != requested {sorted(requested_set)}")

    try:
        total_gross = _as_int(data["totalGrossPaise"], "totalGrossPaise")
        total_deductions = _as_int(data["totalDeductionsPaise"], "totalDeductionsPaise")
        total_net = _as_int(data["totalNetPaise"], "totalNetPaise")
    except KeyError as missing:
        fail(f"missing top-level total key {missing!r} (keys={sorted(data.keys())})")
        return
    except AssertionError as exc:
        fail(str(exc))
        return
    if total_gross != sum_gross or total_deductions != sum_deductions or total_net != sum_net:
        fail(
            f"totals disagree with per-employee sums: "
            f"totalGross={total_gross} sum={sum_gross}, totalDeductions={total_deductions} sum={sum_deductions}, "
            f"totalNet={total_net} sum={sum_net}"
        )
    if total_gross - total_deductions != total_net:
        fail(f"top-level identity broken: {total_gross} - {total_deductions} != {total_net}")


@HYPOTHESIS_SETTINGS
@given(case=payroll_preview_case())
def test_payroll_preview_policy_and_paises_invariants(case: dict) -> None:
    example_no = _tick_example()
    salt: int = case["salt"]
    employee_ids: list[str] = case["employeeIds"]
    policy: dict = case["policy"]

    body = {
        "period": {
            "periodStart": "2026-11-01",
            "periodEnd": "2026-11-30",
            "financialYear": "2026-27",
        },
        "employeeIds": employee_ids,
        "policy": policy,
    }
    user = _rotate_user(example_no, salt)
    # payroll.preview requires the payroll.run role; one call per example keeps
    # us far below payroll_preview's 30/min per-user bucket across all users.
    headers = {**_auth_headers(user, "payroll.run"), "Content-Type": "application/json"}
    resp = requests.post(f"{API_BASE}/v1/payroll/preview", json=body, headers=headers, timeout=120)
    if resp.status_code not in (200, 201):
        try:
            body_excerpt = _truncate(json.dumps(resp.json(), ensure_ascii=False), 600)
        except Exception:
            body_excerpt = _truncate(resp.text or "", 600)
        raise AssertionError(
            f"payroll preview: expected HTTP 200/201, got {resp.status_code}; body={body_excerpt}"
        )
    data = _json_body(resp, "payroll preview")
    _assert_preview_accounting_identity(data, employee_ids, resp.text)


SUITES = [
    ("test_onboarding_row_conservation_and_honesty", test_onboarding_row_conservation_and_honesty),
    ("test_salary_import_exact_paise_oracle", test_salary_import_exact_paise_oracle),
    ("test_wide_attendance_exact_letters_and_summaries", test_wide_attendance_exact_letters_and_summaries),
    ("test_payroll_preview_policy_and_paises_invariants", test_payroll_preview_policy_and_paises_invariants),
]


def _validate_env() -> list[str]:
    problems: list[str] = []
    if not TENANT_ID:
        problems.append("TENANT_ID is required")
    if not LOCATION_ID:
        problems.append("LOCATION_ID is required")
    if not os.environ.get("USER_IDS_JSON", "").strip() or USER_IDS == [_FALLBACK_UUID]:
        problems.append("USER_IDS_JSON must be a non-empty JSON list of distinct user uuids")
    if not os.environ.get("EMP_IDS_JSON", "").strip() or EMP_IDS == [_FALLBACK_UUID]:
        problems.append("EMP_IDS_JSON must be a non-empty JSON list of existing employee uuids")
    if not os.environ.get("EMP_CODES_JSON", "").strip():
        problems.append("EMP_CODES_JSON must be a non-empty JSON list of employee codes")
    if len(set(EMP_IDS)) != len(EMP_IDS):
        problems.append("EMP_IDS_JSON contains duplicate uuids")
    if len(EMP_CODES) != len(EMP_IDS):
        problems.append("EMP_CODES_JSON must be parallel to EMP_IDS_JSON (same length)")
    if len(set(EMP_CODES)) != len(EMP_CODES):
        problems.append("EMP_CODES_JSON contains duplicate codes")
    if len(EMP_CODES) < 6:
        problems.append("EMP_CODES_JSON needs at least 6 distinct codes")
    if len(set(USER_IDS)) < 30:
        problems.append("USER_IDS_JSON needs at least 30 distinct user uuids")
    return problems


def main() -> int:
    global _CURRENT_SUITE
    problems = _validate_env()
    if problems:
        summary = {
            "suites": [],
            "examplesSetting": MAX_EXAMPLES,
            "passed": False,
            "configError": "; ".join(problems)[:500],
        }
        print("HYPOTHESIS_SUMMARY=" + json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
        return 2

    results = []
    all_passed = True
    for name, fn in SUITES:
        _CURRENT_SUITE = name
        try:
            fn()
            passed = True
            error = None
        except Exception as exc:  # Hypothesis failures, assertion failures, transport errors
            passed = False
            all_passed = False
            error = _truncate(f"{type(exc).__name__}: {exc}", 500)
        results.append(
            {
                "name": name,
                "examplesRun": _EXAMPLES_RUN[name],
                "passed": passed,
                "errors": [] if error is None else [_truncate(error, 500)],
                "counterexamples": [] if error is None else [_truncate(error, 500)],
            }
        )

    summary = {
        "suites": results,
        "examplesSetting": MAX_EXAMPLES,
        "passed": all_passed,
    }
    print("HYPOTHESIS_SUMMARY=" + json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())
