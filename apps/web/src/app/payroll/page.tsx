'use client';

import { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { api } from '@/lib/api';
import { rupees, monthLabel as monthName } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Modal } from '@/components/ui/Modal';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { StatusBadge, statusLabel } from '@/components/ui/StatusBadge';
import { Table, THead, TBody } from '@/components/ui/Table';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { usePeriod } from '@/components/layout/PeriodContext';
import { Lock } from 'lucide-react';
import type { RunSummary } from './_components/types';
import { periodLabel } from './_components/period';
import { RUN_STATUSES } from './_components/run-status';
import { RUN_KIND_OPTIONS, isSettlementRunKind, runKindLabel } from './_components/run-kind';
import { OneTimeImportCard } from './_components/OneTimeImportCard';
import {
  SettlementPicker,
  type Leaver,
  type SettlementRow,
} from './_components/SettlementPicker';

/** Days as typed by a manager: empty, or 0..1000 with at most two decimals. */
function parseDays(raw: string): number | null | 'invalid' {
  const text = raw.trim();
  if (text === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return 'invalid';
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > 1000) return 'invalid';
  return value;
}

/** A stored payroll period, as GET /v1/payroll/periods returns it. */
type StoredPeriod = {
  id: string;
  periodKey: string | null;
  label: string | null;
  startDate: string;
  endDate: string;
  status: string;
  year: number;
  month: number;
};

/** The period's identity: its period_key, or the dates when it has none yet. */
function storedPeriodValue(period: StoredPeriod): string {
  return period.periodKey ?? `${period.startDate}/${period.endDate}`;
}

/** The Indian financial year (April-March) a date belongs to: 2026-11-21 -> 2026-27. */
function financialYearOf(date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function uniqueLeavers(items: Leaver[]): Leaver[] {
  const seen = new Set<string>();
  const out: Leaver[] = [];
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

const MONTHS = ['Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec','Jan','Feb','Mar'];

export default function PayrollRunsPage() {
  const router = useRouter();
  const period = usePeriod();
  const [allRuns, setAllRuns] = useState<RunSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    periodStart: '',
    periodEnd: '',
    financialYear: '',
    entityId: '',
    runKind: 'REGULAR',
  });
  const [wizardStep, setWizardStep] = useState(0);
  const [wizardError, setWizardError] = useState<string | null>(null);

  // The optional stored-period picker on the dates step. It is a shortcut
  // ABOVE the manual inputs, never a replacement: a period that is not stored
  // yet is still typed exactly as before, and a failed load only hides the
  // shortcut (it never blocks the wizard).
  const [storedPeriods, setStoredPeriods] = useState<StoredPeriod[]>([]);
  const [storedPeriodsError, setStoredPeriodsError] = useState(false);
  const [storedPeriodKey, setStoredPeriodKey] = useState('');

  useEffect(() => {
    if (!newOpen || wizardStep !== 1) return;
    let cancelled = false;
    setStoredPeriodsError(false);
    api
      .get<{ items: StoredPeriod[] }>('/v1/payroll/periods')
      .then((res) => {
        if (cancelled) return;
        setStoredPeriods(Array.isArray(res?.items) ? res.items : []);
      })
      .catch(() => {
        if (cancelled) return;
        setStoredPeriods([]);
        setStoredPeriodsError(true);
      });
    // A late answer for a closed wizard (or another step) is never applied.
    return () => {
      cancelled = true;
    };
  }, [newOpen, wizardStep]);

  /**
   * Choosing a stored period fills the SAME form state the manual inputs and
   * the Create payload read, so the run is created for exactly that range's
   * period_key (`resolvePeriod` finds the stored row by start/end and never a
   * sibling period). The financial year follows the chosen start date; the
   * user can still overwrite it afterwards.
   */
  const chooseStoredPeriod = (value: string) => {
    setStoredPeriodKey(value);
    if (!value) return;
    const picked = storedPeriods.find((candidate) => storedPeriodValue(candidate) === value);
    if (!picked) return;
    setForm((prev) => ({
      ...prev,
      periodStart: picked.startDate,
      periodEnd: picked.endDate,
      financialYear: financialYearOf(picked.startDate),
    }));
  };

  // Settlement-run inputs. Leavers are read only when a settlement kind is
  // chosen, so an ordinary monthly run makes no extra request.
  const [leavers, setLeavers] = useState<Leaver[]>([]);
  const [leaversLoaded, setLeaversLoaded] = useState(false);
  const [leaversLoading, setLeaversLoading] = useState(false);
  const [leaversError, setLeaversError] = useState<string | null>(null);
  const [selectedLeavers, setSelectedLeavers] = useState<Set<string>>(new Set());
  const [settlementRows, setSettlementRows] = useState<Record<string, SettlementRow>>({});

  const loadLeavers = async () => {
    setLeaversLoading(true);
    setLeaversError(null);
    try {
      const [notice, exited]: any[] = await Promise.all([
        api.get('/v1/employees?status=NOTICE&pageSize=200'),
        api.get('/v1/employees?status=EXITED&pageSize=200'),
      ]);
      const items = [
        ...(Array.isArray(notice?.items) ? notice.items : []),
        ...(Array.isArray(exited?.items) ? exited.items : []),
      ] as Leaver[];
      setLeavers(uniqueLeavers(items));
      setLeaversLoaded(true);
    } catch (e: any) {
      setLeaversError(e?.message ?? 'Could not load employees who are leaving');
    } finally {
      setLeaversLoading(false);
    }
  };

  const settlementMode = isSettlementRunKind(form.runKind);
  useEffect(() => {
    if (newOpen && settlementMode && !leaversLoaded && !leaversLoading) {
      void loadLeavers();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newOpen, settlementMode, leaversLoaded]);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const res: any = await api.get('/v1/payroll/runs');
      setAllRuns(Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load runs');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadAll(); }, []);

  /**
   * What the month still needs, before a run is started.
   *
   * The counts come from the pre-flight report for the SELECTED period - the
   * same report the approval gate reads - so the number on this card is the
   * number the run will be refused for. The wizard once showed a hardcoded
   * zero for every section, which is the one thing a payroll manager cannot
   * be shown: a count that says nothing about their month.
   */
  const [preflight, setPreflight] = useState<{ notReady: number; findings: number } | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);

  const loadPreflight = async () => {
    setPreflight(null);
    setPreflightError(null);
    try {
      const report: any = await api.get(`/v1/validation/report?period=${period.period}`);
      const findings = Array.isArray(report?.findings) ? report.findings : [];
      setPreflight({
        notReady: Number(report?.summary?.notReadyCount ?? 0),
        findings: findings.length,
      });
    } catch (e: any) {
      setPreflightError(e?.message ?? 'The pre-flight report could not be read');
    }
  };

  /**
   * Whether the selected period's attendance is locked.
   *
   * The pre-flight report's summary carries `attendanceLocked` (true only
   * when every in-service day of every in-service employee is locked). It is
   * loaded on page load and again whenever the period changes, and it is
   * keyed by period so a slow answer for the previous month can never tick
   * the new month's checklist. Until the answer arrives - or if the report
   * cannot be read - the checklist item stays unticked: a green tick is
   * never shown optimistically.
   */
  const [attendanceLock, setAttendanceLock] = useState<{ period: string; locked: boolean } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const requested = period.period;
    const load = async () => {
      try {
        const report = await api.get<{ summary?: { attendanceLocked?: boolean } }>(
          `/v1/validation/report?period=${requested}`,
        );
        if (!cancelled) {
          setAttendanceLock({ period: requested, locked: report?.summary?.attendanceLocked === true });
        }
      } catch {
        if (!cancelled) setAttendanceLock({ period: requested, locked: false });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [period.period]);

  // month strip for the FY of the selected period
  const fyStartYear = period.month >= 4 ? period.year : period.year - 1;
  const stripMonths = useMemo(() => {
    const out: { year: number; month: number; key: string; label: string }[] = [];
    for (let i = 0; i < 12; i++) {
      const m = 4 + i; // April=4
      const y = m > 12 ? fyStartYear + 1 : fyStartYear;
      const mm = m > 12 ? m - 12 : m;
      out.push({ year: y, month: mm, key: `${y}-${String(mm).padStart(2, '0')}`, label: MONTHS[i] });
    }
    return out;
  }, [fyStartYear]);

  const runsForMonth = (y: number, m: number) =>
    allRuns.filter((r) => r.periodYear === y && r.periodMonth === m);

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of RUN_STATUSES) counts[s] = 0;
    for (const r of allRuns) {
      if (r.periodYear === period.year && r.periodMonth === period.month) {
        counts[r.status] = (counts[r.status] ?? 0) + 1;
      }
    }
    return counts;
  }, [allRuns, period.year, period.month]);

  const visibleRuns = useMemo(() => {
    return allRuns.filter((r) => {
      if (r.periodYear !== period.year || r.periodMonth !== period.month) return false;
      if (status && r.status !== status) return false;
      return true;
    });
  }, [allRuns, period.year, period.month, status]);

  const createRun = async () => {
    setWizardError(null);
    const body: any = {
      period: { periodStart: form.periodStart, periodEnd: form.periodEnd, financialYear: form.financialYear },
      runKind: form.runKind,
    };
    if (form.entityId) body.entityId = form.entityId;

    if (settlementMode) {
      const chosen = leavers.filter((l) => selectedLeavers.has(l.id));
      if (chosen.length === 0) {
        setWizardError('Choose at least one employee to settle. A settlement run never pays the whole payroll by default.');
        return;
      }
      const settlementInputs: { employeeId: string; noticePayDays?: number; leaveEncashmentDays?: number }[] = [];
      for (const employee of chosen) {
        const row = settlementRows[employee.id] ?? { noticePayDays: '', leaveEncashmentDays: '' };
        const notice = parseDays(row.noticePayDays);
        if (notice === 'invalid') {
          setWizardError(`Notice pay days for ${employee.employeeCode} must be 0 to 1000 with at most two decimals, or blank.`);
          return;
        }
        const leave = parseDays(row.leaveEncashmentDays);
        if (leave === 'invalid') {
          setWizardError(`Leave encashment days for ${employee.employeeCode} must be 0 to 1000 with at most two decimals, or blank.`);
          return;
        }
        const entry: { employeeId: string; noticePayDays?: number; leaveEncashmentDays?: number } = {
          employeeId: employee.id,
        };
        if (notice !== null) entry.noticePayDays = notice;
        if (leave !== null) entry.leaveEncashmentDays = leave;
        settlementInputs.push(entry);
      }
      body.employeeIds = chosen.map((e) => e.id);
      body.settlementInputs = settlementInputs;
    }

    setCreating(true);
    try {
      const res: any = await api.post('/v1/payroll/runs', body);
      setNewOpen(false);
      const id = res?.runId ?? res?.id ?? res?.run?.runId;
      if (id) router.push(`/payroll/runs/${id}`);
      else loadAll();
    } catch (e: any) {
      setWizardError(e?.message ?? 'Create failed');
    } finally {
      setCreating(false);
    }
  };

  const openWizard = () => {
    void loadPreflight();
    setForm({
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      financialYear: period.financialYear,
      entityId: form.entityId,
      runKind: 'REGULAR',
    });
    setSelectedLeavers(new Set());
    setSettlementRows({});
    setWizardError(null);
    setStoredPeriodKey('');
    setWizardStep(0);
    setNewOpen(true);
  };

  return (
    <div className="p-4 space-y-4">
      <div className="row">
        <h1 className="text-xl font-semibold">Payroll runs</h1>
        <div className="spacer" />
        <Button variant="primary" onClick={openWizard}>New run</Button>
      </div>

      {/* Month strip Apr-Mar */}
      <Card>
        <div className="flex gap-1 overflow-x-auto pb-1">
          {stripMonths.map((m) => {
            const runs = runsForMonth(m.year, m.month);
            const isCurrent = m.key === `${period.year}-${String(period.month).padStart(2, '0')}`;
            const locked = runs.some((r) => r.status === 'LOCKED');
            const attention = runs.some((r) => r.status === 'FAILED' || (r.blockers?.length ?? 0) > 0 || (r.warnings?.length ?? 0) > 0);
            const empty = runs.length === 0;
            return (
              <button
                key={m.key}
                type="button"
                onClick={() => period.setPeriod(m.key)}
                className={`flex min-w-[52px] flex-col items-center rounded-lg border px-2 py-1 text-xs ${isCurrent ? 'border-[var(--accent)] bg-[var(--info-bg)]' : 'border-[var(--border)]'}`}
                aria-current={isCurrent ? 'date' : undefined}
              >
                <span className="font-medium">{m.label}</span>
                <span className="text-[10px] text-[var(--muted)]">
                  {locked ? <Lock className="inline h-3 w-3" /> : attention ? <span className="text-amber-600">!</span> : empty ? '—' : '•'}
                </span>
              </button>
            );
          })}
        </div>
      </Card>

      {/* Checklist card for selected month */}
      {(() => {
        const runs = runsForMonth(period.year, period.month);
        const r = runs[0];
        // Not answered yet, failed to load, or answered for another month:
        // all of those are "not locked", never a green tick.
        const attendanceLocked = attendanceLock?.period === period.period && attendanceLock.locked === true;
        const items = [
          { label: 'Attendance locked', done: attendanceLocked, href: '/attendance/lock' },
          { label: 'Run computed', done: !!r && (r.status === 'COMPUTED' || r.status === 'PENDING_APPROVAL' || r.status === 'APPROVED' || r.status === 'LOCKED'), href: r ? `/payroll/runs/${r.runId}` : '#' },
          { label: 'Blockers clear', done: !!r && (r.blockers?.length ?? 0) === 0, href: r ? `/payroll/runs/${r.runId}` : '#' },
          { label: 'Approved by second person', done: !!r && (r.status === 'APPROVED' || r.status === 'LOCKED'), href: r ? `/payroll/runs/${r.runId}` : '#' },
          { label: 'Locked', done: !!r && r.status === 'LOCKED', href: r ? `/payroll/runs/${r.runId}` : '#' },
        ];
        return (
          <Card>
            {/* A heading in an UNTITLED card is the card's own title, so it
                is a level 2: the page's h1 is followed by this, and an h3
                here skipped a level (axe's heading-order rule). */}
            <h2 className="mb-2 font-semibold">Checklist - {period.period}</h2>
            <ul className="space-y-1 text-sm">
              {items.map((it, i) => (
                <li key={i} className="flex items-center justify-between">
                  <span className={it.done ? 'text-[var(--success-text)]' : 'text-[var(--muted)]'}>
                    {it.done ? '✓ ' : '○ '}{it.label}
                  </span>
                  {!it.done && (it.href === '#' ? (
                    // No run exists for the month yet: the way to resolve the
                    // checklist is to create one, not to follow a dead "#".
                    <button
                      type="button"
                      onClick={() => setNewOpen(true)}
                      className="inline-flex min-h-6 items-center text-xs text-[var(--accent)] underline"
                    >
                      Resolve
                    </button>
                  ) : (
                    // min-h-6 keeps the target at least 24px tall (WCAG 2.5.8).
                    <a className="inline-flex min-h-6 items-center text-xs text-[var(--accent)] underline" href={it.href}>
                      Resolve
                    </a>
                  ))}
                </li>
              ))}
            </ul>
          </Card>
        );
      })()}

      {/* Status filter chips with counts */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setStatus('')}
          className={`rounded-full border px-3 py-1 text-xs ${status === '' ? 'border-[var(--accent)] bg-[var(--info-bg)]' : 'border-[var(--border)]'}`}
        >
          All ({visibleRuns.length + (status ? 0 : 0) || allRuns.filter(r => r.periodYear === period.year && r.periodMonth === period.month).length})
        </button>
        {RUN_STATUSES.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setStatus(s)}
            className={`rounded-full border px-3 py-1 text-xs ${status === s ? 'border-[var(--accent)] bg-[var(--info-bg)]' : 'border-[var(--border)]'}`}
          >
            {statusLabel(s)} ({statusCounts[s] ?? 0})
          </button>
        ))}
      </div>

      {error && <ErrorBanner message={error} />}

      {loading ? (
        <div className="space-y-2">{[1,2,3].map((i) => <Skeleton key={i} className="h-12" />)}</div>
      ) : visibleRuns.length === 0 ? (
        <EmptyState title="No runs match this month and status" description="Try another month, or clear the status filter." />
      ) : (
        <>
          {/* Table for >= 900px */}
          <Card className="max-[899px]:hidden">
            <Table label="Payroll runs for the selected month">
              <THead>
                <tr>
                  <th>Period</th><th>Status</th><th>Gross</th><th>Deductions</th><th>Net</th><th>Employees</th><th>Blockers</th><th>Warnings</th><th className="hidden lg:table-cell">Hash</th>
                </tr>
              </THead>
              <TBody>
                {visibleRuns.map((r) => (
                  <tr key={r.runId} className="cursor-pointer hover:bg-[var(--background)]" onClick={() => router.push(`/payroll/runs/${r.runId}`)}>
                    <td>
                      {/* The period is the LINK, and it NAMES the run: a
                          focusable opener has to say which thing it opens,
                          and a row that only responds to a click cannot be
                          opened with a keyboard at all. */}
                      <Link
                        href={`/payroll/runs/${r.runId}`}
                        className="font-medium underline-offset-2 hover:underline"
                      >
                        {periodLabel(r) || 'Period unknown'}{' '}
                        <span className="mono text-xs text-[var(--muted)]">run {r.runId.slice(0, 8)}</span>
                      </Link>
                      {runKindLabel(r.runKind) && (
                        <div className="text-xs text-[var(--muted)]">{runKindLabel(r.runKind)}</div>
                      )}
                      {r.status === 'FAILED' && r.failureReason && (
                        <div className="text-xs text-[var(--danger-text)]">{r.failureReason}</div>
                      )}
                    </td>
                    <td><StatusBadge status={r.status} /></td>
                    <td className="mono">{rupees(r.totalGrossPaise)}</td>
                    <td className="mono">{rupees(r.totalDeductionsPaise)}</td>
                    <td className="mono">{rupees(r.totalNetPaise)}</td>
                    <td>{r.employeeCount}</td>
                    <td><span className={r.blockers?.length ? 'text-[var(--danger-text)] font-semibold' : 'text-[var(--muted)]'}>{r.blockers?.length ?? 0}</span></td>
                    <td><span className={r.warnings?.length ? 'text-[var(--warning-text)] font-semibold' : 'text-[var(--muted)]'}>{r.warnings?.length ?? 0}</span></td>
                    <td className="mono text-xs hidden lg:table-cell">{r.runHash?.slice(0, 12)}</td>
                  </tr>
                ))}
              </TBody>
            </Table>
          </Card>
          {/* Stacked cards below 900px */}
          <div className="min-[900px]:hidden space-y-2">
            {visibleRuns.map((r) => (
              <Card key={r.runId} className="cursor-pointer" onClick={() => router.push(`/payroll/runs/${r.runId}`)}>
                <div className="flex items-center justify-between">
                  <Link
                    href={`/payroll/runs/${r.runId}`}
                    className="font-medium underline-offset-2 hover:underline"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {periodLabel(r) || 'Period unknown'}{' '}
                    <span className="mono text-xs text-[var(--muted)]">run {r.runId.slice(0, 8)}</span>
                  </Link>
                  <StatusBadge status={r.status} />
                </div>
                {runKindLabel(r.runKind) && (
                  <div className="text-xs text-[var(--muted)]">{runKindLabel(r.runKind)}</div>
                )}
                <div className="mt-1 text-sm">Net: <span className="mono font-semibold">{rupees(r.totalNetPaise)}</span></div>
                <div className="text-xs text-[var(--muted)]">run {r.runId.slice(0, 8)} · {r.employeeCount} employees</div>
                {r.status === 'FAILED' && r.failureReason && (
                  <div className="mt-1 text-xs text-[var(--danger)]">{r.failureReason}</div>
                )}
              </Card>
            ))}
          </div>
        </>
      )}

      <Modal open={newOpen} title="New payroll run" onClose={() => setNewOpen(false)} size="lg">
        {wizardStep === 0 && (
          <div className="space-y-3">
            <h3 className="font-semibold">Before you run</h3>
            <p className="text-xs text-[var(--muted)]">
              What {monthName(period.year, period.month)} still needs. The counts are the pre-flight report's - the same
              ones a run is refused on.
            </p>
            {preflightError ? (
              <p className="text-sm text-[var(--danger-text)]">
                {preflightError}. Open the pre-flight check to see what is missing.
              </p>
            ) : preflight ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Card>
                  <div className="text-sm font-medium">Employees not ready to pay</div>
                  <div className="text-2xl font-semibold tabular-nums">{preflight.notReady}</div>
                  <a className="inline-flex min-h-6 items-center text-xs text-[var(--accent)] underline" href="/validation">
                    Open the pre-flight check
                  </a>
                </Card>
                <Card>
                  <div className="text-sm font-medium">Findings to acknowledge</div>
                  <div className="text-2xl font-semibold tabular-nums">{preflight.findings}</div>
                  <a className="inline-flex min-h-6 items-center text-xs text-[var(--accent)] underline" href="/validation">
                    Open the pre-flight check
                  </a>
                </Card>
              </div>
            ) : (
              <Skeleton className="h-24 w-full" />
            )}
            <div className="flex flex-wrap gap-3 text-xs">
              <span className="text-[var(--muted)]">Resolvers:</span>
              <a className="text-[var(--accent)] underline" href="/employees">
                TDS declarations
              </a>
              <a className="text-[var(--accent)] underline" href="/employees">
                Loans
              </a>
              <a className="text-[var(--accent)] underline" href="/employees">
                Reimbursements and FBP
              </a>
              <a className="text-[var(--accent)] underline" href="/attendance">
                Leave regularizations
              </a>
            </div>
            <div className="row justify-end">
              <Button onClick={() => setNewOpen(false)}>Cancel</Button>
              <Button variant="primary" onClick={() => setWizardStep(1)}>
                Continue
              </Button>
            </div>
          </div>
        )}
        {wizardStep === 1 && (
          <div className="space-y-3">
            <Select
              id="storedPeriod"
              label="Stored period (optional)"
              aria-label="Stored period (optional)"
              options={[
                { value: '', label: 'Choose a stored period (optional)' },
                ...storedPeriods.map((p) => ({
                  value: storedPeriodValue(p),
                  label: `${p.label ?? (p.periodKey ?? `${p.startDate}/${p.endDate}`)} (${p.startDate} to ${p.endDate})`,
                })),
              ]}
              value={storedPeriodKey}
              onChange={(e) => chooseStoredPeriod(e.target.value)}
            />
            {storedPeriodsError && (
              <p className="text-xs text-[var(--muted)]">Stored periods could not be loaded — enter dates below</p>
            )}
            {storedPeriodKey && (
              <p className="text-xs text-[var(--muted)]">Selected period key: {storedPeriodKey}</p>
            )}
            <Field label="Period start"><input className="input" value={form.periodStart} onChange={(e) => { setStoredPeriodKey(''); setForm({ ...form, periodStart: e.target.value }); }} placeholder="2026-04-01" /></Field>
            <Field label="Period end"><input className="input" value={form.periodEnd} onChange={(e) => { setStoredPeriodKey(''); setForm({ ...form, periodEnd: e.target.value }); }} placeholder="2026-04-30" /></Field>
            <Field label="Financial year"><input className="input" value={form.financialYear} onChange={(e) => setForm({ ...form, financialYear: e.target.value })} placeholder="2026-27" /></Field>
            <Field label="Entity id (optional)"><input className="input" value={form.entityId} onChange={(e) => setForm({ ...form, entityId: e.target.value })} /></Field>
            <Select
              id="runKind"
              label="Run type"
              options={RUN_KIND_OPTIONS}
              value={form.runKind}
              onChange={(e) => {
                setWizardError(null);
                setForm({ ...form, runKind: e.target.value });
              }}
            />
            {settlementMode && (
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">Employees to settle</h3>
                <SettlementPicker
                  leavers={leavers}
                  loading={leaversLoading}
                  error={leaversError}
                  onRetry={() => void loadLeavers()}
                  selected={selectedLeavers}
                  onToggle={(employeeId, checked) => {
                    setWizardError(null);
                    setSelectedLeavers((prev) => {
                      const next = new Set(prev);
                      if (checked) next.add(employeeId);
                      else next.delete(employeeId);
                      return next;
                    });
                    setSettlementRows((prev) =>
                      prev[employeeId]
                        ? prev
                        : { ...prev, [employeeId]: { noticePayDays: '', leaveEncashmentDays: '' } },
                    );
                  }}
                  rows={settlementRows}
                  onRowChange={(employeeId, patch) =>
                    setSettlementRows((prev) => ({
                      ...prev,
                      [employeeId]: {
                        noticePayDays: prev[employeeId]?.noticePayDays ?? '',
                        leaveEncashmentDays: prev[employeeId]?.leaveEncashmentDays ?? '',
                        ...patch,
                      },
                    }))
                  }
                />
              </div>
            )}
            {wizardError && <ErrorBanner message={wizardError} />}
            <div className="row justify-end">
              <Button onClick={() => setWizardStep(0)}>Back</Button>
              <Button variant="primary" onClick={createRun} disabled={creating}>{creating ? 'Creating…' : 'Create'}</Button>
            </div>
          </div>
        )}
      </Modal>
      <OneTimeImportCard />
    </div>
  );
}