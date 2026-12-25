#!/usr/bin/env python3
"""Run Schemathesis against the isolated loopback HRMS API, then a custom
header-only adversarial fuzz pass.

THE LEAD RUNS THIS SCRIPT. It never starts a server, binds a port, touches a
database, or calls any external URL. It only sends HTTP requests to API_BASE
(default http://127.0.0.1:3100) in dev-auth mode (x-tenant-id / x-user-id /
x-roles).

Parts:
  1. Three Schemathesis passes over schemathesis_openapi.json (DB-only
     endpoints) with different x-roles bundles, using `not_a_server_error`,
     examples + fuzzing phases, 4 workers and a fresh reporting directory.
  2. A custom Python pass of 150 rapid adversarial requests across
     /v1/payroll/preview, /v1/employees, /v1/employee-imports and
     /v1/salary-imports: deep nested JSON, 100KB strings, huge/negative
     amountPaisa values, wrong employeeIds types, malformed dates, SQLi
     strings, unicode NULs in JSON strings, and non-zip garbage sent as .xlsx.
     Every status must be < 500 and no response body may contain a stack trace
     marker ("Traceback" / "at Object.").

Environment:
  API_BASE          default http://127.0.0.1:3100
  TENANT_ID         pre-provisioned isolated synthetic tenant uuid
  USER_IDS_JSON     JSON list of user uuid strings (rotated per request/pass)
  EMP_IDS_JSON      JSON list of employee uuid strings (optional sample id)
  ST_MAX_EXAMPLES   Schemathesis --max-examples per operation (default 12)

Output lines:
  CUSTOM_FUZZ_FAILURES=<json>
  SCHEMATHESIS_SUMMARY=<json>
Exit code 0 only when every Schemathesis pass and the custom pass succeeded.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote

import requests

BASE_DIR = Path(__file__).resolve().parent
SPEC_PATH = BASE_DIR / "schemathesis_openapi.json"
API_BASE = os.environ.get("API_BASE", "http://127.0.0.1:3100").rstrip("/")
TENANT_ID = os.environ.get("TENANT_ID", "").strip()

XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
FALLBACK_UUID = "00000000-0000-4000-8000-000000000001"
CUSTOM_REQUEST_COUNT = 150


def _json_list_env(name: str, fallback: list[str]) -> list[str]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return list(fallback)
    try:
        parsed = json.loads(raw)
    except Exception:
        return list(fallback)
    if not isinstance(parsed, list) or not parsed:
        return list(fallback)
    return [str(item) for item in parsed]


try:
    MAX_EXAMPLES = max(1, int(os.environ.get("ST_MAX_EXAMPLES", "12")))
except ValueError:
    MAX_EXAMPLES = 12

USER_IDS = _json_list_env("USER_IDS_JSON", [FALLBACK_UUID])
EMP_IDS = _json_list_env("EMP_IDS_JSON", [FALLBACK_UUID])

HR_ROLES = "hr.view,hr.write"
PAYROLL_ROLES = ",".join(
    [
        "payroll.view",
        "payroll.run",
        "payroll.approve",
        "payroll.export",
        "payroll.rules",
        "payroll.bank",
    ]
)
ALL_ROLES = ",".join(
    [
        "hr.view",
        "hr.write",
        "payroll.view",
        "payroll.run",
        "payroll.approve",
        "payroll.export",
        "payroll.rules",
        "payroll.bank",
    ]
)

ROLE_PASSES = [
    ("hr", HR_ROLES),
    ("payroll", PAYROLL_ROLES),
    ("all", ALL_ROLES),
]

CUSTOM_ROLES = "hr.view,hr.write,payroll.view,payroll.run"


def _truncate(text: str, limit: int = 500) -> str:
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 3)] + "..."


# ---------------------------------------------------------------------------
# Schemathesis passes
# ---------------------------------------------------------------------------

_STATUS_KEY_RE = re.compile(r"(?i)^(?:status[_-]?code|status)$")
_STATUS_TEXT_RES = [
    re.compile(r'(?i)"?(?:status[_-]?code|status)"?\s*[:=]\s*"?([1-5]\d{2})\b'),
    re.compile(r"(?i)HTTP/\d(?:\.\d)?\s+([1-5]\d{2})\b"),
]


def _collect_status_codes(node: object, out: set[int]) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if isinstance(key, str) and _STATUS_KEY_RE.match(key):
                if isinstance(value, bool):
                    continue
                if isinstance(value, int) and 100 <= value <= 599:
                    out.add(value)
                elif isinstance(value, str) and value.isdigit() and 100 <= int(value) <= 599:
                    out.add(int(value))
            _collect_status_codes(value, out)
    elif isinstance(node, list):
        for item in node:
            _collect_status_codes(item, out)


def _collect_status_codes_from_text(text: str, out: set[int]) -> None:
    for pattern in _STATUS_TEXT_RES:
        for match in pattern.finditer(text):
            try:
                out.add(int(match.group(1)))
            except ValueError:
                continue


def _report_has_failures(node: object) -> bool:
    if isinstance(node, dict):
        for key, value in node.items():
            if isinstance(key, str):
                lowered = key.lower()
                if lowered in ("failures", "errors") and value not in (
                    None,
                    [],
                    {},
                    0,
                    False,
                    "",
                ):
                    return True
                if lowered in ("failed", "has_failures", "is_failure") and value is True:
                    return True
            if _report_has_failures(value):
                return True
        return False
    if isinstance(node, list):
        return any(_report_has_failures(item) for item in node)
    return False


def _run_role_pass(
    pass_name: str, roles: str, user_id: str, report_path: Path
) -> tuple[dict, bool]:
    # `schemathesis` has no __main__.py — invoke its console script entry point.
    cli_bin = shutil.which("schemathesis")
    if cli_bin:
        base_cmd = [cli_bin]
    else:
        base_cmd = [
            sys.executable,
            "-c",
            "import sys; from schemathesis.cli import schemathesis; sys.exit(schemathesis())",
        ]
    cmd = [
        *base_cmd,
        "run",
        str(SPEC_PATH),
        "--url",
        API_BASE,
        "--checks",
        "not_a_server_error",
        "--max-examples",
        str(MAX_EXAMPLES),
        "--phases",
        "examples,fuzzing",
        "--workers",
        "4",
        "--request-timeout",
        "20",
        "--max-failures",
        "20",
        "--continue-on-failure",
        "-H",
        f"x-tenant-id: {TENANT_ID}",
        "-H",
        f"x-user-id: {user_id}",
        "-H",
        f"x-roles: {roles}",
        "--generation-database",
        "none",
        "--report",
        "json",
        "--report-json-path",
        str(report_path),
        "--suppress-health-check",
        "data_too_large,filter_too_much,too_slow,large_base_example",
    ]

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=1800,
        )
        exit_code = proc.returncode
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
    except subprocess.TimeoutExpired as exc:
        exit_code = 124
        stdout = exc.stdout if isinstance(exc.stdout, str) else ""
        stderr = exc.stderr if isinstance(exc.stderr, str) else ""
        stderr += "\n[runner] schemathesis timed out after 1800s"
    except OSError as exc:
        exit_code = 127
        stdout = ""
        stderr = f"[runner] could not launch schemathesis: {type(exc).__name__}: {exc}"

    combined = stdout + "\n" + stderr
    status_codes: set[int] = set()
    report_failed = False
    report_text = ""
    if report_path.exists():
        try:
            report_text = report_path.read_text(encoding="utf-8", errors="replace")
            report = json.loads(report_text)
        except Exception:
            report = None
            report_text = ""
        if report is not None:
            _collect_status_codes(report, status_codes)
            report_failed = _report_has_failures(report)
    _collect_status_codes_from_text(report_text, status_codes)
    _collect_status_codes_from_text(combined, status_codes)

    has_5xx = any(500 <= code <= 599 for code in status_codes)
    failed = exit_code != 0 or report_failed or has_5xx
    result = {
        "passName": pass_name,
        "exitCode": exit_code,
        "rawTail": (combined.strip()[-4500:]),
        "failSummaryTail": (combined.strip()[-2500:]),
        "statusCodesFound": sorted(status_codes),
        "failed": failed,
    }
    return result, failed


# ---------------------------------------------------------------------------
# Custom header-only adversarial fuzz pass
# ---------------------------------------------------------------------------

VALID_PERIOD = {
    "periodStart": "2026-11-01",
    "periodEnd": "2026-11-30",
    "financialYear": "2026-27",
}
SAMPLE_EMP_ID = EMP_IDS[0] if EMP_IDS else FALLBACK_UUID


def _auth_headers(user_id: str, roles: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = {
        "x-tenant-id": TENANT_ID,
        "x-user-id": user_id,
        "x-roles": roles,
    }
    if extra:
        headers.update(extra)
    return headers


def _deep_nested(depth: int, branch: int) -> object:
    if branch == 0:
        node: object = {"leaf": "x"}
        for _ in range(depth):
            node = {"a": node}
        return node
    if branch == 1:
        node = ["leaf"]
        for _ in range(depth):
            node = [node]
        return node
    node = {"x": 1}
    for _ in range(depth):
        node = {"a": [node]}
    return node


def run_custom_fuzz() -> dict:
    session = requests.Session()
    status_histogram: dict[str, int] = {}
    failures: list[dict] = []
    max_recorded_failures = 50
    total = 0

    def send(
        idx: int,
        label: str,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json_body: object = None,
        data: bytes | None = None,
        content_type: str | None = None,
    ) -> None:
        nonlocal total
        total += 1
        user_id = USER_IDS[idx % len(USER_IDS)]
        extra = {"Content-Type": content_type} if content_type else None
        headers = _auth_headers(user_id, CUSTOM_ROLES, extra)
        kwargs: dict = {
            "headers": headers,
            "params": params,
            "timeout": 20,
            "allow_redirects": False,
        }
        if json_body is not None:
            kwargs["json"] = json_body
        if data is not None:
            kwargs["data"] = data
        try:
            resp = session.request(method, f"{API_BASE}{path}", **kwargs)
            status = resp.status_code
            text = resp.text or ""
        except requests.RequestException as exc:
            status_histogram["ERROR"] = status_histogram.get("ERROR", 0) + 1
            if len(failures) < max_recorded_failures:
                failures.append(
                    {
                        "case": label,
                        "request": f"{method} {path}",
                        "error": _truncate(f"{type(exc).__name__}: {exc}", 300),
                    }
                )
            return

        key = str(status)
        status_histogram[key] = status_histogram.get(key, 0) + 1
        problems: list[str] = []
        if status >= 500:
            problems.append(f"status={status} (>=500)")
        if "Traceback" in text:
            problems.append("body contains 'Traceback'")
        if "at Object." in text:
            problems.append("body contains 'at Object.'")
        if problems and len(failures) < max_recorded_failures:
            failures.append(
                {
                    "case": label,
                    "request": f"{method} {path}",
                    "status": status,
                    "problems": problems,
                    "body": _truncate(text, 300),
                }
            )

    bad_date_values = [
        "not-a-date",
        "2026-02-30",
        "2026-13-01",
        "2026-00-10",
        "0000-00-00",
        "2026-11-31",
        "9999-99-99",
        "2026-1-1",
        "2026/11/01",
        "",
        "2026-11-01T00:00:00Z",
        "006-11-01",
        "2026-02-29",
    ]
    bad_employee_ids: list[object] = [
        "not-array",
        [123, None],
        ["not-uuid"],
        [None],
        [{"id": "x"}],
        [True],
        [[["x"]]],
        12345,
        {"a": 1},
        None,
        ["11111111-1111-4111-8111-111111111111", 123],
        "11111111-1111-4111-8111-111111111111",
    ]
    amount_values: list[object] = [
        -1,
        -500,
        10**18,
        10**30,
        -(10**30),
        "9" * 400,
        "-" + "9" * 400,
        999999999999999999999999,
        0,
        -0.01,
    ]
    sqli = "' OR 1=1 --"
    nul = "bad\u0000value"

    for i in range(CUSTOM_REQUEST_COUNT):
        if i < 30:
            # Deep nested JSON up to depth 40 against /v1/payroll/preview.
            depth = 5 + (i % 36)
            nested = _deep_nested(depth, i % 3)
            if i % 2 == 0:
                body: object = nested
            else:
                body = {
                    "period": VALID_PERIOD,
                    "employeeIds": [SAMPLE_EMP_ID],
                    "policy": nested,
                }
            send(i, "deep-nested-json", "POST", "/v1/payroll/preview", json_body=body)

        elif i < 50:
            # 100KB strings for fullName / employeeCode.
            big = "A" * 100_000
            if i % 3 == 0:
                body = {"employeeCode": f"BIG{i:03d}", "fullName": big}
            elif i % 3 == 1:
                body = {"employeeCode": big, "fullName": "Big Name"}
            else:
                body = {"employeeCode": big, "fullName": big}
            send(i, "100kb-string", "POST", "/v1/employees", json_body=body)

        elif i < 70:
            # Huge / negative numbers in amountPaisa.
            amount = amount_values[i % len(amount_values)]
            if i % 2 == 0:
                body = {
                    "period": VALID_PERIOD,
                    "employeeIds": [SAMPLE_EMP_ID],
                    "policy": {"minimumNetPaise": amount},
                }
                send(i, "amount-paisa", "POST", "/v1/payroll/preview", json_body=body)
            else:
                body = {
                    "employeeCode": f"AMT{i:03d}",
                    "fullName": "Amount Fuzz",
                    "amountPaisa": amount,
                    "loans": [{"amountPaisa": amount}],
                }
                send(i, "amount-paisa", "POST", "/v1/employees", json_body=body)

        elif i < 90:
            # Wrong types for employeeIds.
            bad = bad_employee_ids[i % len(bad_employee_ids)]
            body = {"period": VALID_PERIOD, "employeeIds": bad, "policy": {}}
            send(i, "employee-ids-wrong-type", "POST", "/v1/payroll/preview", json_body=body)

        elif i < 110:
            # Malformed dates in bodies and query parameters.
            bad = bad_date_values[i % len(bad_date_values)]
            variant = i % 4
            if variant == 0:
                body = {
                    "period": {
                        "periodStart": bad,
                        "periodEnd": "2026-11-30",
                        "financialYear": "2026-27",
                    },
                    "employeeIds": [SAMPLE_EMP_ID],
                    "policy": {},
                }
                send(i, "malformed-date", "POST", "/v1/payroll/preview", json_body=body)
            elif variant == 1:
                body = {
                    "period": {
                        "periodStart": "2026-11-01",
                        "periodEnd": bad,
                        "financialYear": "2026-27",
                    },
                    "employeeIds": [SAMPLE_EMP_ID],
                    "policy": {},
                }
                send(i, "malformed-date", "POST", "/v1/payroll/preview", json_body=body)
            elif variant == 2:
                body = {
                    "employeeCode": f"BD{i:03d}",
                    "fullName": "Bad Date",
                    "dateOfBirth": bad,
                    "dateOfJoining": bad,
                }
                send(i, "malformed-date", "POST", "/v1/employees", json_body=body)
            else:
                send(
                    i,
                    "malformed-date",
                    "POST",
                    "/v1/salary-imports",
                    params={"validFrom": bad},
                    data=b"not a zip file",
                    content_type=XLSX_CONTENT_TYPE,
                )

        elif i < 130:
            # SQLi strings in query and body.
            variant = i % 6
            if variant == 0:
                send(
                    i,
                    "sqli-query",
                    "GET",
                    "/v1/employees",
                    params={"search": sqli, "status": sqli, "customField": f"k:{sqli}"},
                )
            elif variant == 1:
                body = {
                    "employeeCode": f"SQ{i:03d}",
                    "fullName": sqli,
                    "pan": sqli,
                    "uan": sqli,
                }
                send(i, "sqli-body", "POST", "/v1/employees", json_body=body)
            elif variant == 2:
                body = {
                    "period": VALID_PERIOD,
                    "employeeIds": [sqli],
                    "policy": {"lopModel": sqli},
                }
                send(i, "sqli-body", "POST", "/v1/payroll/preview", json_body=body)
            elif variant == 3:
                send(
                    i,
                    "sqli-query",
                    "GET",
                    "/v1/employee-imports",
                    params={"mappings": json.dumps({"locationId": sqli})},
                )
            elif variant == 4:
                send(
                    i,
                    "sqli-body",
                    "POST",
                    "/v1/salary-imports",
                    params={"validFrom": "2026-10-01", "sheet": sqli},
                    data=sqli.encode("utf-8"),
                    content_type=XLSX_CONTENT_TYPE,
                )
            else:
                send(
                    i,
                    "sqli-query",
                    "GET",
                    f"/v1/employees?search={quote(sqli, safe='')}&status={quote(sqli, safe='')}",
                )

        elif i < 140:
            # Unicode NUL bytes inside JSON strings.
            variant = i % 4
            if variant == 0:
                body = {"employeeCode": f"NU{i:03d}", "fullName": f"A{nul}B"}
                send(i, "unicode-nul", "POST", "/v1/employees", json_body=body)
            elif variant == 1:
                body = {
                    "period": VALID_PERIOD,
                    "employeeIds": [nul],
                    "policy": {},
                }
                send(i, "unicode-nul", "POST", "/v1/payroll/preview", json_body=body)
            elif variant == 2:
                body = {
                    "employeeCode": f"NU{i:03d}",
                    "fullName": "Null",
                    "pan": nul,
                    "uan": "1\u0000",
                }
                send(i, "unicode-nul", "POST", "/v1/employees", json_body=body)
            else:
                send(
                    i,
                    "unicode-nul",
                    "POST",
                    "/v1/employee-imports",
                    params={"mappings": json.dumps({"locationId": nul})},
                    data=b"not a zip file",
                    content_type=XLSX_CONTENT_TYPE,
                )

        else:
            # Non-zip garbage bytes sent as .xlsx to /v1/salary-imports.
            garbage = (
                b"not-a-zip-workbook\x00\x01\x02"
                + bytes([i % 256]) * (i * 7 + 1)
                + b"PK\x03\x04garbage"
            )
            send(
                i,
                "garbage-xlsx",
                "POST",
                "/v1/salary-imports",
                params={"validFrom": "2026-10-01"},
                data=garbage,
                content_type=XLSX_CONTENT_TYPE,
            )

    failure_count = len(failures)
    passed = failure_count == 0
    return {
        "totalRequests": total,
        "statusHistogram": dict(sorted(status_histogram.items())),
        "failureCount": failure_count,
        "failures": failures,
        "passed": passed,
    }


def main() -> int:
    if not SPEC_PATH.exists():
        summary = {
            "passed": False,
            "error": f"missing OpenAPI spec: {SPEC_PATH}",
            "passes": [],
        }
        print("SCHEMATHESIS_SUMMARY=" + json.dumps(summary, ensure_ascii=True, separators=(",", ":")))
        return 1

    report_dir = tempfile.mkdtemp(prefix="schemathesis-reports-")
    passes: list[dict] = []
    any_failed = False
    try:
        for idx, (pass_name, roles) in enumerate(ROLE_PASSES):
            user_id = USER_IDS[idx % len(USER_IDS)]
            report_path = Path(report_dir) / f"report-{pass_name}.json"
            result, failed = _run_role_pass(pass_name, roles, user_id, report_path)
            passes.append(result)
            if failed:
                any_failed = True
    finally:
        shutil.rmtree(report_dir, ignore_errors=True)

    custom = run_custom_fuzz()
    print(
        "CUSTOM_FUZZ_FAILURES="
        + json.dumps(custom, ensure_ascii=True, separators=(",", ":"))
    )
    if not custom["passed"]:
        any_failed = True

    summary = {
        "passes": passes,
        "customFuzz": {
            "totalRequests": custom["totalRequests"],
            "failureCount": custom["failureCount"],
            "statusHistogram": custom["statusHistogram"],
            "passed": custom["passed"],
        },
        "maxExamples": MAX_EXAMPLES,
        "apiBase": API_BASE,
        "passed": not any_failed,
    }
    print(
        "SCHEMATHESIS_SUMMARY="
        + json.dumps(summary, ensure_ascii=True, separators=(",", ":"))
    )
    return 0 if not any_failed else 1


if __name__ == "__main__":
    sys.exit(main())
