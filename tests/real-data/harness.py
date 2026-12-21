"""Real-data validation harness for the pilot HRMS.

WHAT THIS IS
The client sent seven workbooks — payroll registers per vertical (Core, PR WB, UH, Mee Mee,
PR JH, UH Delhi, UH sonipat), about 200 employees. This harness reads them where they are
outside the repository, normalises the different layouts into one schema, and checks them:
first that the files are internally consistent, then that our own rules reproduce them.

PRIVACY — THIS IS REAL EMPLOYEE DATA
* The workbooks are NEVER copied into the repository. The harness reads them from
  REAL_DATA_DIR (default: the user's Downloads folder).
* Nothing it prints or writes names a person, a PAN, an Aadhaar, a bank account or a UAN.
  Row references in the report are (workbook, sheet, EXCEL ROW NUMBER) only.
* Employee codes are hashed before they can appear in a cross-sheet finding.

USAGE
  python tests/real-data/harness.py            # run every check, print the summary
  python tests/real-data/harness.py --report   # also write docs/REAL-DATA-VALIDATION.md
  pytest tests/real-data -q                    # schema + property tests (pandera, hypothesis)

REQUIRES  pip install pandas openpyxl pandera hypothesis pytest
"""
from __future__ import annotations

import hashlib
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd

# The seven workbooks the client sent, by the names they arrived with.
WORKBOOKS = [
    '01-Core - Final.xlsx',
    '02-PR WB Nov.xlsx',
    '03-UH.xlsx',
    '04-Mee Mee.xlsx',
    '05-PR JH.xlsx',
    'UH Delhi.xlsx',
    'UH sonipat.xlsx',
]

# Column names as the sheets spell them are messy (Stiphend, Basic + DA, E_Basic+DA, ...).
# Every label is reduced to letters and digits before it is matched.
def norm(v) -> str:
    return re.sub(r'[^a-z0-9]', '', str(v).lower())


def default_data_dir() -> Path:
    d = os.environ.get('REAL_DATA_DIR')
    if d:
        return Path(d)
    return Path.home() / 'Downloads'


# canonical name -> the kind of value
MONEY = [
    'fixed_inhand', 'basic_da', 'stipend', 'hra', 'mobile_allow', 'ta', 'other_allow',
    'washing', 'stat_bonus', 'gross',
    'e_basic_da', 'e_stipend', 'e_hra', 'e_mobile', 'e_ta', 'e_other', 'e_washing',
    'e_stat_bonus', 'e_gross', 'incentive', 'travel_reim', 'total_gross_earned',
    'emp_pf', 'emp_esic', 'pt', 'lwf', 'other_ded', 'total_ded', 'net_salary',
    'co_pf', 'co_esic', 'co_lwf', 'gratuity', 'ctc',
]
DAYS = ['m_days', 'p_days']
TEXT = ['emp_code', 'vertical', 'emp_name', 'location', 'state', 'remark', 'uan', 'esic_no', 'month']
DATES = ['doj', 'dol']


@dataclass
class PayrollSheet:
    file: str
    sheet: str
    header_row: int          # 0-based index into `raw` (so Excel row = header_row + 1)
    raw: pd.DataFrame        # the whole sheet, no header
    grid_header_row: int     # the group header row above it (0-based), or -1
    df: pd.DataFrame | None = None


def find_payroll_sheets(path: Path) -> list[PayrollSheet]:
    """A payroll sheet is one whose cells include a column headed 'Net Salary'."""
    xl = pd.ExcelFile(path)
    found: list[PayrollSheet] = []
    for sh in xl.sheet_names:
        raw = pd.read_excel(path, sheet_name=sh, header=None, dtype=object)
        for r in range(min(12, len(raw))):
            vals = [norm(v) for v in raw.iloc[r].tolist() if pd.notna(v)]
            if 'netsalary' in vals:
                found.append(PayrollSheet(path.name, sh, r, raw, -1))
                break
    return found


def _find(cols: list[str], *names: str) -> int | None:
    for n in names:
        if n in cols:
            return cols.index(n)
    return None


def canonicalise(ps: PayrollSheet) -> pd.DataFrame:
    """Map one payroll sheet's columns onto the canonical schema, by POSITION.

    Position, not name: the sheets repeat names — Mobile, TA, Other and Washing Allowance
    appear once under the fixed group and again under the earned group. The layout is
    regular: <fixed components ... Gross> then <M_Days, P_Days> then <earned components ...
             E_Gross> then the deductions and totals.
    """
    raw = ps.raw
    cols = [norm(v) for v in raw.iloc[ps.header_row].tolist()]

    def at(i: int) -> int | None:
        return i if 0 <= i < len(cols) else None

    idx: dict[str, int] = {}
    for name, key in [
        ('sno', 'sno'), ('vertical', 'vertical'), ('emp_name', 'emp_name'),
        ('location', 'location'), ('state', 'state'), ('doj', 'doj'), ('dol', 'dol'),
        ('fixed_inhand', 'fixedinhand'),
    ]:
        i = _find(cols, key)
        if i is not None:
            idx[name] = i
    i = _find(cols, 'empcode', 'updateempcode')
    if i is not None:
        idx['emp_code'] = i

    b = _find(cols, 'basicda')
    if b is None:
        raise ValueError(f'{ps.file}/{ps.sheet}: no "Basic + DA" column')
    for k, name in enumerate(
        ['basic_da', 'stipend', 'hra', 'mobile_allow', 'ta', 'other_allow', 'washing',
         'stat_bonus', 'gross']
    ):
        idx[name] = b + k

    e = _find(cols, 'ebasicda')
    if e is None:
        raise ValueError(f'{ps.file}/{ps.sheet}: no "E_Basic+DA" column')
    # M_Days / P_Days sit between the fixed group (…Gross) and the earned group.
    idx['m_days'] = e - 2
    idx['p_days'] = e - 1
    for k, name in enumerate(
        ['e_basic_da', 'e_stipend', 'e_hra', 'e_mobile', 'e_ta', 'e_other', 'e_washing',
         'e_stat_bonus', 'e_gross']
    ):
        idx[name] = e + k

    # The tail is NOT positionally stable: `final PR WB` carries an extra "Travel Reim" column
    # between Incentive and Total Gross Earned. So match these by NAME, searching forward
    # from just after E_Gross (the names after that point are unambiguous).
    tail = e + 9

    def find_after(name: str, start: int = tail) -> int | None:
        try:
            return cols.index(name, start)
        except ValueError:
            return None

    for canonical, candidates in [
        ('incentive', ['incentive']),
        ('travel_reim', ['travelreim']),
        ('total_gross_earned', ['totalgrossearned']),
        ('emp_pf', ['emppf']),
        ('emp_esic', ['empesic']),
        ('pt', ['pt']),
        ('lwf', ['lwf']),
        ('total_ded', ['total']),
        ('net_salary', ['netsalary']),
        ('remark', ['remark']),
        ('co_pf', ['copf']),
        ('co_esic', ['coesic']),
        ('co_lwf', ['colwf']),
        ('gratuity', ['gratuity']),
        ('ctc', ['ctc']),
        ('uan', ['uanno', 'uan']),
        ('esic_no', ['esicno']),
        ('month', ['month']),
    ]:
        i = None
        for c in candidates:
            i = find_after(c)
            if i is not None:
                break
        if i is not None:
            idx[canonical] = i
    # "Other" (the deduction) is the `other` that comes AFTER `lwf`.
    lwf_i = idx.get('lwf')
    if lwf_i is not None:
        o = find_after('other', lwf_i + 1)
        if o is not None:
            idx['other_ded'] = o

    # data rows: everything after the header row, keeping the Excel row number (1-based).
    body = raw.iloc[ps.header_row + 1:].copy()
    body.index = range(ps.header_row + 2, ps.header_row + 2 + len(body))  # Excel rows
    data = pd.DataFrame(index=body.index)
    for name, i in idx.items():
        if i < body.shape[1]:
            data[name] = body.iloc[:, i].to_numpy()
    # Drop spacer/total rows that carry neither a code nor an amount. A row with amounts and a
    # BLANK code is kept: it is a real employee with a gap in the client's data, and the
    # structural check reports that gap rather than silently discarding the row.
    has_code = data['emp_code'].notna() & (data['emp_code'].astype(str).str.strip() != '')
    has_money = data['net_salary'].notna() | data['gross'].notna()
    data = data[has_code | has_money]
    data = data.reset_index().rename(columns={'index': 'excel_row'})
    for name in MONEY + DAYS:
        if name in data.columns:
            data[name] = pd.to_numeric(data[name], errors='coerce')
    data['file'] = ps.file
    data['sheet'] = ps.sheet
    return data


def load_all(data_dir: Path) -> tuple[pd.DataFrame, list[PayrollSheet], list[str]]:
    """Read every workbook; return the canonical frame, the sheets, and the problems."""
    frames: list[pd.DataFrame] = []
    sheets: list[PayrollSheet] = []
    problems: list[str] = []
    for wb in WORKBOOKS:
        p = data_dir / wb
        if not p.exists():
            problems.append(f'missing workbook: {wb}')
            continue
        try:
            found = find_payroll_sheets(p)
        except Exception as e:  # noqa: BLE001
            problems.append(f'{wb}: cannot open: {e}')
            continue
        if not found:
            problems.append(f'{wb}: no sheet with a "Net Salary" column')
            continue
        for ps in found:
            try:
                ps.df = canonicalise(ps)
                frames.append(ps.df)
                sheets.append(ps)
            except Exception as e:  # noqa: BLE001
                problems.append(f'{ps.file}/{ps.sheet}: {e}')
    frame = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()
    return frame, sheets, problems


# ── the checks ────────────────────────────────────────────────────────────────────────────────
@dataclass
class RuleResult:
    rule: str
    rows: int
    violations: int
    max_abs_delta: float
    examples: list[str]

    @property
    def ok(self) -> bool:
        return self.violations == 0


def _where(df: pd.DataFrame, mask: pd.Series, delta: pd.Series | None = None, n: int = 8) -> list[str]:
    """Where a rule broke — workbook, sheet and EXCEL row only. No names, no codes."""
    out = []
    idx = df.index[mask.to_numpy()]
    for i in idx[:n]:
        ex = f"{df.at[i, 'file']} :: {df.at[i, 'sheet']} :: row {int(df.at[i, 'excel_row'])}"
        if delta is not None:
            ex += f' (delta {float(delta.at[i]):+.2f})'
        out.append(ex)
    return out


def _compare(df: pd.DataFrame, rule: str, stated: pd.Series, computed: pd.Series,
             tol: float) -> RuleResult:
    both = stated.notna() & computed.notna()
    d = (stated - computed).abs()
    bad = both & (d > tol)
    return RuleResult(rule, int(both.sum()), int(bad.sum()),
                      float(d[bad].max()) if bad.any() else 0.0,
                      _where(df, bad, stated - computed))


def arithmetic_checks(df: pd.DataFrame) -> list[RuleResult]:
    """Does the client's own arithmetic add up? Each identity is checked independently."""
    r: list[RuleResult] = []
    comp = lambda names: df[names].fillna(0).sum(axis=1)  # noqa: E731

    r.append(_compare(df, 'Gross = sum(fixed components)',
                      df['gross'], comp(['basic_da', 'stipend', 'hra', 'mobile_allow', 'ta',
                                         'other_allow', 'washing', 'stat_bonus']), 0.01))
    r.append(_compare(df, 'E_Gross = sum(earned components)',
                      df['e_gross'], comp(['e_basic_da', 'e_stipend', 'e_hra', 'e_mobile', 'e_ta',
                                           'e_other', 'e_washing', 'e_stat_bonus']), 0.01))
    r.append(_compare(df, 'Total Gross Earned = E_Gross + Incentive (+ Travel Reim)',
                      df['total_gross_earned'], df['e_gross'].fillna(0) + df['incentive'].fillna(0)
                      + (df['travel_reim'].fillna(0) if 'travel_reim' in df else 0), 0.01))
    r.append(_compare(df, 'Total deductions = PF + ESIC + PT + LWF + Other',
                      df['total_ded'], comp(['emp_pf', 'emp_esic', 'pt', 'lwf', 'other_ded']), 0.01))
    r.append(_compare(df, 'Net Salary = Total Gross Earned - Total deductions',
                      df['net_salary'], df['total_gross_earned'].fillna(0) - df['total_ded'].fillna(0), 0.01))
    r.append(_compare(df, 'CTC = Total Gross Earned + Co_PF + CO_ESIC + CO_LWF + Gratuity',
                      df['ctc'], df['total_gross_earned'].fillna(0) + comp(['co_pf', 'co_esic', 'co_lwf', 'gratuity']), 0.01))

    # Proration: earned component ~ fixed * P_Days / M_Days, to the paisa (rounding <= 1).
    m, p = df['m_days'], df['p_days']
    ratio = p / m
    for fixed, earned, label in [
        ('basic_da', 'e_basic_da', 'Basic+DA'), ('hra', 'e_hra', 'HRA'), ('stipend', 'e_stipend', 'Stipend'),
        ('ta', 'e_ta', 'TA'), ('other_allow', 'e_other', 'Other'), ('washing', 'e_washing', 'Washing'),
        ('stat_bonus', 'e_stat_bonus', 'Stat. Bonus'),
    ]:
        exp = df[fixed].fillna(0) * ratio
        got = df[earned].fillna(0)
        d = (exp - got).abs()
        both = df[fixed].notna() & df[earned].notna() & m.notna() & p.notna() & (m > 0)
        bad = both & (d > 1.0)
        r.append(RuleResult(
            f'proration: E_{label} ~ fixed x P_Days / M_Days', int(both.sum()), int(bad.sum()),
            float(d[bad].max()) if bad.any() else 0.0, _where(df, bad, exp - got)))

    # Days sanity
    bad_m = m.notna() & ((m < 1) | (m > 31))
    r.append(RuleResult('M_Days is a plausible month length (1..31)', int(m.notna().sum()),
                        int(bad_m.sum()), 0.0, _where(df, bad_m)))
    bad_p = p.notna() & (p < 0) | (p.notna() & m.notna() & (p > m))
    r.append(RuleResult('0 <= P_Days <= M_Days', int(p.notna().sum()), int(bad_p.sum()), 0.0,
                        _where(df, bad_p)))
    return r


def statutory_checks(df: pd.DataFrame) -> list[RuleResult]:
    """How far do the client's statutory deductions follow the rules in our rule packs?

    These are OBSERVATIONS, not verdicts. The client computes these by hand in a spreadsheet;
    a mismatch means the two disagree, and an SME decides which is right. We never "correct" the
    client's numbers and we never assert a section of a statute here.
    """
    out: list[RuleResult] = []

    # Employee PF. Derived from the 201 rows as OBSERVED: 12% of
    #   E_Basic+DA + E_Other      (the earned, prorated basic — NOT the fixed one)
    # capped at 12% of the Rs 25,000 ceiling. This convention reproduces all 201 rows.
    # It is the client's spreadsheet convention, not a claim about a statute.
    pf = df['emp_pf'].fillna(0)
    pf_base = df['e_basic_da'].fillna(0) + df['e_other'].fillna(0)
    exp_pf = np.round(np.minimum(pf_base, 25000.0) * 0.12, 2)
    d = (pf - exp_pf).abs()
    bad = d > 1.00
    out.append(RuleResult(
        'PF(employee) = 12% of (E_Basic+DA + E_Other), capped at Rs 3,000 (Rs 25,000 ceiling)',
        int(df['emp_pf'].notna().sum()), int(bad.sum()),
        float(d[bad].max()) if bad.any() else 0.0, _where(df, bad, pf - exp_pf)))

    # ESIC: 0.75% of (E_Basic+DA + E_Other + Incentive), rounded, when THAT base <= Rs 21,000.
    # 3 of 201 rows have a base under the limit and zero ESIC — flagged, not explained.
    esi = df['emp_esic'].fillna(0)
    esi_base = df['e_basic_da'].fillna(0) + df['e_other'].fillna(0) + df['incentive'].fillna(0)
    exp_esi = np.where(esi_base <= 21000, np.round(esi_base * 0.0075, 2), 0.0)
    d = (esi - exp_esi).abs()
    bad = d > 1.00
    out.append(RuleResult(
        'ESIC(employee) = 0.75% of (E_Basic+DA + E_Other + Incentive) when base <= Rs 21,000',
        int(df['emp_esic'].notna().sum()), int(bad.sum()),
        float(d[bad].max()) if bad.any() else 0.0, _where(df, bad, esi - exp_esi)))

    # Every deduction is non-negative
    neg = (df[['emp_pf', 'emp_esic', 'pt', 'lwf', 'other_ded']].fillna(0) < 0).any(axis=1)
    out.append(RuleResult('no statutory deduction is negative', int(len(df)), int(neg.sum()), 0.0,
                          _where(df, neg)))

    # No net pay is negative
    neg_net = df['net_salary'].notna() & (df['net_salary'] < 0)
    out.append(RuleResult('Net Salary is never negative', int(df['net_salary'].notna().sum()),
                          int(neg_net.sum()), 0.0, _where(df, neg_net)))
    return out


def structural_checks(df: pd.DataFrame) -> list[RuleResult]:
    out: list[RuleResult] = []
    missing_code = df['emp_code'].isna() | (df['emp_code'].astype(str).str.strip() == '')
    out.append(RuleResult('every row has an employee code', len(df), int(missing_code.sum()), 0.0,
                          _where(df, missing_code)))
    # Duplicate code within one workbook+sheet (only among rows that HAVE a code)
    has_code = df['emp_code'].notna() & (df['emp_code'].astype(str).str.strip() != '')
    dup = pd.Series(False, index=df.index)
    dup.loc[has_code] = df.loc[has_code].duplicated(subset=['file', 'sheet', 'emp_code'], keep=False)
    out.append(RuleResult('no duplicate employee code inside one sheet', len(df), int(dup.sum()), 0.0,
                          _where(df, dup)))
    # DOJ is present
    missing_doj = df['doj'].isna()
    out.append(RuleResult('DOJ is present', len(df), int(missing_doj.sum()), 0.0, _where(df, missing_doj)))
    # DOJ parseable-ish (not a bare number / not empty)
    return out


def attendance_checks(data_dir: Path) -> list[RuleResult]:
    """The attendance sheets carry a day-by-day matrix AND a summary row. Do they agree?

    This is a check of the CLIENT'S OWN totals: count the P/A/O/H/HD/V cells and compare with
    the sheet's stated totals. It needs no rule about how leave should be treated.
    """
    out: list[RuleResult] = []

    p = data_dir / 'UH Delhi.xlsx'
    if p.exists():
        raw = pd.read_excel(p, sheet_name='Attendence', header=0, dtype=object)
        raw.columns = [str(c).strip() for c in raw.columns]
        att = raw[raw['Emp Code'].notna()] if 'Emp Code' in raw.columns else raw.iloc[0:0]
        day_cols = [c for c in raw.columns if c.startswith('2026-11')]
        totals = {'P': 'Total P', 'A': 'Total A', 'O': 'Total O', 'V': 'Total V',
                  'HD': 'Total HD', 'H': 'Total H'}
        statements = 0
        violations = 0
        examples: list[str] = []
        for idx, row in att.iterrows():
            for code, tcol in totals.items():
                if tcol not in raw.columns:
                    continue
                statements += 1
                counted = sum(1 for x in row[day_cols] if str(x).strip() == code)
                try:
                    stated = int(float(row[tcol]))
                except Exception:  # noqa: BLE001
                    stated = -1
                if counted != stated:
                    violations += 1
                    if len(examples) < 8:
                        examples.append(
                            f'UH Delhi.xlsx :: Attendence :: row {int(idx) + 2} :: {code} counted {counted} stated {stated}')
        out.append(RuleResult(
            'attendance matrix counts = the sheet\'s own totals (UH Delhi, 79 employees)', statements,
            violations, 0.0, examples))

    p = data_dir / '04-Mee Mee.xlsx'
    if p.exists():
        raw = pd.read_excel(p, sheet_name='Sheet1', header=0, dtype=object)
        raw.columns = [str(c).strip() for c in raw.columns]
        day_cols = [c for c in raw.columns if c.startswith('2026-11')]
        mapping = {'P': 'Present (P)', 'L': 'Leave (L)', 'A': 'Absent', 'H': 'H(Holiday)', 'O': 'Week Off (O)'}
        statements = 0
        violations = 0
        examples = []
        for idx, row in raw.iterrows():
            if pd.isna(row.get('EMP Code')):
                continue
            for code, tcol in mapping.items():
                if tcol not in raw.columns:
                    continue
                statements += 1
                counted = sum(1 for x in row[day_cols] if str(x).strip() == code)
                try:
                    stated = int(float(row[tcol]))
                except Exception:  # noqa: BLE001
                    stated = -1
                if counted != stated:
                    violations += 1
                    if len(examples) < 8:
                        examples.append(
                            f'04-Mee Mee.xlsx :: Sheet1 :: row {int(idx) + 2} :: {code} counted {counted} stated {stated}')
        out.append(RuleResult(
            'attendance matrix counts = the sheet\'s own totals (Mee Mee)', statements, violations, 0.0,
            examples))
    return out


def run_all(data_dir: Path | None = None) -> dict:
    data_dir = data_dir or default_data_dir()
    df, sheets, problems = load_all(data_dir)
    if df.empty:
        return {'ok': False, 'problems': problems, 'rows': 0}
    results = (arithmetic_checks(df) + statutory_checks(df) + structural_checks(df)
               + attendance_checks(data_dir))
    return {
        'data_dir': str(data_dir),
        'workbooks': [s.file for s in sheets],
        'sheets': [(s.file, s.sheet) for s in sheets],
        'rows': len(df),
        'per_file': df.groupby('file').size().to_dict(),
        'state_distinct': df['state'].dropna().nunique(),
        'vertical_distinct': df['vertical'].dropna().nunique(),
        'months': sorted(df['month'].dropna().astype(str).unique().tolist())[:12],
        'results': results,
        'problems': problems,
    }


def mask(df: pd.DataFrame) -> pd.DataFrame:
    """A copy with the identifying columns removed/hashed — for anything written to disk."""
    out = df.copy()
    if 'emp_name' in out:
        out = out.drop(columns=['emp_name'])
    out['emp_code_hash'] = out['emp_code'].astype(str).map(lambda s: hashlib.sha256(s.encode()).hexdigest()[:12])
    out = out.drop(columns=['emp_code'])
    for c in ('uan', 'esic_no', 'remark'):
        if c in out:
            out[c] = np.where(out[c].notna(), '<masked>', None)
    return out


def print_summary(res: dict) -> None:
    print('REAL-DATA VALIDATION')
    print('=' * 96)
    print(f"data dir: {res.get('data_dir')}")
    print(f"rows: {res.get('rows')}")
    for k, v in (res.get('per_file') or {}).items():
        print(f"   {k:24s} {v}")
    for r in res.get('results', []):
        mark = 'ok  ' if r.ok else 'FAIL'
        print(f"{mark}  {r.rule:74s} {r.violations}/{r.rows}  max delta={r.max_abs_delta:.2f}")
        for e in r.examples[:4]:
            print('        ' + e)
    for p in res.get('problems', []):
        print('PROBLEM:', p)


if __name__ == '__main__':
    res = run_all()
    print_summary(res)
    if '--report' in sys.argv:
        sys.path.insert(0, str(Path(__file__).parent))
        from report import write_report  # type: ignore
        write_report(res)
