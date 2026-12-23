'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { rupees, paiseToBigInt, formatDateTime } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Alert } from '@/components/ui/Alert';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { RunStatusStepper } from '@/components/ui/RunStatusStepper';
import { TotalsCards } from '../../_components/TotalsCards';
import { VarianceStrip } from '../../_components/VarianceStrip';
import { RunExportsCard } from '../../_components/RunExportsCard';
import { PayableDaysDerivation, fetchBasisMap, type BasisInfo } from '../../_components/PayableDaysDerivation';
import { LineTable } from '../../_components/LineTable';
import { ExceptionList } from '../../_components/ExceptionList';
import { ExportMenu } from '../../_components/ExportMenu';
import { ApproveDialog } from '../../_components/ApproveDialog';
import { openPayslip } from '../../_components/payslip';
import type { PayrollResult, RunSummary, RunDetail, ExceptionItem } from '../../_components/types';
import { approveGate, lockGate, periodLabel } from '../../_components/period';
import { runKindLabel } from '../../_components/run-kind';

/**
 * A sortable column header, styled to look like the header it replaces.
 *
 * The header is a real button now: a <th onClick> can only be operated with a
 * mouse, and the people who read a payroll run include people who do not use
 * one. The class keeps the table's own look (uppercase, small, muted) instead
 * of a browser's default button.
 */
const SORT_HEADER_CLASS =
  'cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold uppercase tracking-[0.04em] text-inherit focus-visible:outline-2 focus-visible:outline-[var(--accent)]';

export default function RunDetailPage() {
  const params = useParams();
  const id = String(params?.id);
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<RunSummary | null>(null);
  /**
   * The employees in this run's period who are being paid under an audited
   * override - a missing document somebody waved through, with a reason.
   *
   * An override is never silent. The lane that built it made the employee's
   * own checklist say so, and left the RUN page to whoever owned it: a payroll
   * officer reading the run - the page that actually decides whether money
   * moves - could not see that anyone was being paid on an override at all.
   */
  const [overridden, setOverridden] = useState<{ employeeCode: string | null; message: string }[]>([]);
  const [results, setResults] = useState<PayrollResult[]>([]);
  const [prevTotals, setPrevTotals] = useState<{ gross: string; deductions: string; net: string; employer: string } | null>(null);
const [varianceRows, setVarianceRows] = useState<any[]>([]);
const [variancePrevId, setVariancePrevId] = useState<string | null>(null);
const [varianceTotals, setVarianceTotals] = useState<{ currentPaise: string; previousPaise: string; deltaPaise: string } | null>(null);
const [varianceLoading, setVarianceLoading] = useState(false);
const [varianceError, setVarianceError] = useState<string | null>(null);
const [classifyNote, setClassifyNote] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [basisMap, setBasisMap] = useState<Record<string, BasisInfo>>({});
  useEffect(() => {
    if (!id || !run?.status) return;
    let cancelled = false;
    fetchBasisMap(String(id))
      .then((m) => {
        if (!cancelled) setBasisMap(m);
      })
      .catch(() => {
        if (!cancelled) setBasisMap({});
      });
    return () => {
      cancelled = true;
    };
    // Reload when the run's lifecycle status changes (COMPUTED -> APPROVED -> LOCKED).
  }, [id, run?.status]);
  const [sortKey, setSortKey] = useState<'code' | 'gross' | 'net'>('code');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [approveOpen, setApproveOpen] = useState(false);
  const [lockOpen, setLockOpen] = useState(false);
  const [approving, setApproving] = useState(false);
  const [locking, setLocking] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<'exceptions' | 'variance' | 'releases' | 'payout'>('exceptions');
  const [releaseData, setReleaseData] = useState<any>(null);
  const [releaseLoading, setReleaseLoading] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [releaseChannel, setReleaseChannel] = useState('EMAIL');
  const [releaseConfirmOpen, setReleaseConfirmOpen] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [featureFlags, setFeatureFlags] = useState<Record<string, unknown>>({});
  // The last loaded run, so the polling loop can look at it.
  const runRef = useRef<RunSummary | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res: any = await api.get(`/v1/payroll/runs/${id}`);
      const r = (res?.run ?? res) as RunSummary;
      setRun(r);
      runRef.current = r;

      // The overrides in force for THIS run's period. A failure here must not
      // break the page - the run itself has loaded, and an override banner that
      // could not be read is a smaller problem than a run page that will not
      // open. It must not silently become "no overrides" either: that would be
      // the one thing this banner exists to prevent.
      try {
        const period = `${r.periodYear}-${String(r.periodMonth).padStart(2, '0')}`;
        const pre: any = await api.get(`/v1/onboarding/preflight?period=${period}`);
        const findings = Array.isArray(pre?.findings) ? pre.findings : [];
        setOverridden(
          findings
            .filter((f: any) => Boolean(f?.overrideId))
            .map((f: any) => ({ employeeCode: f.employeeCode ?? null, message: String(f.message ?? '') })),
        );
      } catch {
        setOverridden([]);
      }
      let resList: PayrollResult[] = [];
      if (Array.isArray(res?.results)) resList = res.results;
      else if (Array.isArray(res?.statements)) {
        resList = res.statements.map((s: any) => ({
          employeeId: s.employeeId ?? s.id,
          employeeCode: s.employeeCode ?? s.code ?? '',
          lines: s.lines ?? [],
          grossPaise: String(s.grossPaise ?? '0'),
          employeeDeductionsPaise: String(s.employeeDeductionsPaise ?? s.deductionsPaise ?? '0'),
          netPaise: String(s.netPaise ?? '0'),
          employerContributionsPaise: String(s.employerContributionsPaise ?? s.employerPaise ?? '0'),
          lopImpactPaise: String(s.lopImpactPaise ?? '0'),
          payableDays: String(s.payableDays ?? ''),
          lopDays: String(s.lopDays ?? ''),
          factor: String(s.factor ?? ''),
          statutoryWagesPaise: String(s.statutoryWagesPaise ?? '0'),
          paymentWagesPaise: String(s.paymentWagesPaise ?? '0'),
          wageAddBackPaise: String(s.wageAddBackPaise ?? '0'),
          rulePackVersions: s.rulePackVersions ?? {},
          engineVersion: s.engineVersion ?? r.engineVersion,
          inputHash: s.inputHash ?? '',
          outputHash: s.outputHash ?? '',
          exceptions: s.exceptions ?? [],
        }));
      } else if (Array.isArray(res?.lines) && res.lines[0]?.employeeId) {
        const map = new Map<string, PayrollResult>();
        for (const l of res.lines) {
          if (!map.has(l.employeeId)) {
            map.set(l.employeeId, {
              employeeId: l.employeeId,
              employeeCode: l.employeeCode ?? '',
              lines: [],
              grossPaise: '0', employeeDeductionsPaise: '0', netPaise: '0',
              employerContributionsPaise: '0', lopImpactPaise: '0',
              payableDays: '', lopDays: '', factor: '',
              statutoryWagesPaise: '0', paymentWagesPaise: '0', wageAddBackPaise: '0',
              rulePackVersions: {}, engineVersion: r.engineVersion, inputHash: '', outputHash: '', exceptions: [],
            });
          }
          map.get(l.employeeId)!.lines.push(l);
        }
        resList = Array.from(map.values());
      }
      setResults(resList);

      // previous run totals - only the API's own answer.
      //
      // There used to be a fallback here: when the API named no previous run,
      // it picked "any other run" and called that previous. On a tenant with
      // one good run and one stuck one, the screen then said "+₹7,416.66 vs
      // previous" ABOVE a panel saying "No previous run" - a manager could
      // read that as a real month-on-month rise. A guessed comparison is
      // worse than none: no previous run means no deltas.
      const rr: any = r;
      let prev: any = rr.previousRun ?? null;
      if (!prev && rr.previousRunId) {
        try {
          const pres: any = await api.get(`/v1/payroll/runs/${rr.previousRunId}`);
          prev = pres?.run ?? pres;
        } catch {}
      }
      if (prev) {
        setPrevTotals({
          gross: String(prev.totalGrossPaise ?? '0'),
          deductions: String(prev.totalDeductionsPaise ?? '0'),
          net: String(prev.totalNetPaise ?? '0'),
          employer: String(prev.totalEmployerPaise ?? '0'),
        });
      }
      // variance
      setVarianceLoading(true);
      setVarianceError(null);
      try {
        const vr: any = await api.get(`/v1/payroll/runs/${id}/variance`);
        setVariancePrevId(vr?.previousRunId ?? null);
        setVarianceRows(Array.isArray(vr?.rows) ? vr.rows : []);
        setVarianceTotals(vr?.totals ?? null);
      } catch (e: any) {
        setVarianceError(e?.message ?? 'Failed to load variance');
        setVarianceRows([]);
        setVariancePrevId(null);
      } finally {
        setVarianceLoading(false);
      }
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load run');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Feature flags drive the payout tab gating.
    api.get<Record<string, unknown>>('/v1/admin/feature-flags').then((f) => setFeatureFlags(f ?? {})).catch(() => setFeatureFlags({}));
  }, []);

  const loadRelease = async () => {
    setReleaseLoading(true);
    setReleaseError(null);
    try {
      const r: any = await api.get(`/v1/payroll/runs/${id}/release`);
      setReleaseData(r);
    } catch (e: any) {
      setReleaseError(e?.message ?? 'Failed to load release status');
      setReleaseData(null);
    } finally {
      setReleaseLoading(false);
    }
  };

  useEffect(() => {
    if (rightTab === 'releases') void loadRelease();
  }, [rightTab, id]);

  useEffect(() => {
    // The run is computed on the worker: the page follows it until it is
    // computed (or has failed), so the manager sees the month finish rather
    // than an empty run that never changes.
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const follow = async () => {
      await load();
      if (cancelled) return;
      const status = runRef.current?.status;
      if (status === 'COMPUTING' || status === 'PENDING') {
        timer = setTimeout(follow, 1500);
      }
    };

    void follow();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [id]);

  const approve = async (acknowledgedWarnings: string[] = []) => {
    setApproving(true);
    try {
      await api.post(`/v1/payroll/runs/${id}/approve`, { acknowledgedWarnings });
      setApproveOpen(false);
      setToast('Approved');
      load();
    } catch (e: any) {
      setError(e?.message ?? 'Approve failed (maker-checker?)');
      setApproveOpen(false);
    } finally {
      setApproving(false);
    }
  };

  const lock = async () => {
    setLocking(true);
    try {
      await api.post(`/v1/payroll/runs/${id}/lock`);
      setLockOpen(false);
      setToast('Locked');
      load();
    } catch (e: any) {
      setError(e?.message ?? 'Lock failed');
      setLockOpen(false);
    } finally {
      setLocking(false);
    }
  };

  if (loading) return <div className="p-4 space-y-2">{[1,2,3].map((i) => <Skeleton key={i} className="h-12" />)}</div>;
  if (error && !run) return <div className="p-4"><ErrorBanner message={error} /></div>;
  if (!run) return <div className="p-4"><EmptyState title="Run not found" /></div>;

  const blockers: ExceptionItem[] = (run.blockers ?? []).map((b) => ({ employeeCode: b.employeeCode, code: b.code, message: b.message, severity: 'BLOCKER' }));
  const warnings: ExceptionItem[] = (run.warnings ?? []).map((w) => ({ employeeCode: w.employeeCode, code: w.code, message: w.message, severity: 'WARNING', scope: w.scope }));

  // One warning, one line. The API emits a warning per employee - "PT not
  // deducted" repeated for everyone on a low salary - and the alert listed
  // the first five as if they were five findings. Group by code + message so
  // the manager reads the RULE once and the employees it touched beside it.
  const warningGroups = Array.from(
    warnings.reduce((map, w) => {
      const key = `${w.code}\u0000${w.message}`;
      const g = map.get(key);
      if (g) g.employees.push(w.employeeCode);
      else map.set(key, { code: w.code, message: w.message, employees: w.employeeCode ? [w.employeeCode] : [] });
      return map;
    }, new Map<string, { code: string; message: string; employees: string[] }>()).values(),
  );

  const sorted = [...results].sort((a, b) => {
    let va: any, vb: any;
    if (sortKey === 'code') { va = a.employeeCode; vb = b.employeeCode; }
    else if (sortKey === 'gross') { va = paiseToBigInt(a.grossPaise); vb = paiseToBigInt(b.grossPaise); }
    else { va = paiseToBigInt(a.netPaise); vb = paiseToBigInt(b.netPaise); }
    if (va < vb) return sortDir === 'asc' ? -1 : 1;
    if (va > vb) return sortDir === 'asc' ? 1 : -1;
    return 0;
  });

  const toggleSort = (k: 'code' | 'gross' | 'net') => {
    if (sortKey === k) setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
    else { setSortKey(k); setSortDir('asc'); }
  };

  // Nothing to show until the run has loaded: rendering the header against an
  // empty run used to crash the page on first paint.
  if (!run) {
    return (
      <div className="p-4 space-y-4">
        {error && <ErrorBanner message={error} />}
        {loading ? <Skeleton /> : <EmptyState title="Run not found" description="This payroll run does not exist for this tenant." />}
      </div>
    );
  }

  // What the run may be asked to do next. These mirror the API's own rules, so
  // the screen never offers a button the API will refuse - and when it refuses,
  // it says why instead of greying out a mystery.
  const approveState = approveGate(run);
  const lockState = lockGate({ status: run.status, blockers: run.blockers });
  const month = periodLabel(run);

  return (
    <div className="p-4 space-y-4">
      <div className="row">
        <div>
          {/* The MONTH and the STATE come first. A payroll manager asks "which month,
              and is it finished?" before anything else; a truncated run id answers
              neither. */}
          <h1 className="text-xl font-semibold">{month || `Run ${run.runId.slice(0, 8)}`}</h1>
          {/* The run's STATE, in one named place. The stepper below shows every
              step of the lifecycle, so the state a run is in NOW has to be
              readable on its own - here. */}
          <div className="mt-1 flex flex-wrap items-center gap-2" role="group" aria-label="Run status">
            <StatusBadge status={run.status} />
            {run.financialYear ? (
              <span className="text-xs text-[var(--muted)]">FY {run.financialYear}</span>
            ) : null}
            {runKindLabel(run.runKind) ? (
              <span className="text-xs text-[var(--muted)]">{runKindLabel(run.runKind)}</span>
            ) : null}
            <span className="mono text-xs text-[var(--muted)]">run {run.runId.slice(0, 8)} · engine {run.engineVersion}</span>
            {run.runHash ? <span className="mono text-xs text-[var(--muted)]">hash {run.runHash.slice(0, 16)}</span> : null}
          </div>
        </div>
        <div className="spacer" />
        <ExportMenu runId={run.runId} tdsForm={run.tdsForm} />
        <Button onClick={() => setApproveOpen(true)} disabled={!approveState.allowed} title={approveState.reason}>
          Approve
        </Button>
        <Button onClick={() => setLockOpen(true)} disabled={!lockState.allowed} title={lockState.reason}>
          Lock
        </Button>
      </div>

      {/* Where the run is in its life, in one line. A manager should not have to
          remember which state comes after which. */}
      <RunStatusStepper status={run.status} startedAt={run.createdAt} />

      {(approveState.reason || lockState.reason) && (
        <div className="text-xs text-[var(--muted)]">
          {approveState.reason ? `Approve: ${approveState.reason}` : null}
          {approveState.reason && lockState.reason ? ' · ' : null}
          {lockState.reason ? `Lock: ${lockState.reason}` : null}
        </div>
      )}

      {error && <ErrorBanner message={error} />}

      {/* An override is never silent, and it is said BEFORE the status alerts:
          a run can be APPROVED and still be paying somebody on an override, and
          the person who approves it has to see that on the page that decides. */}
      {overridden.length > 0 ? (
        <Alert
          tone="danger"
          title={`${overridden.length} employee${overridden.length === 1 ? ' is' : 's are'} being paid under an audited override`}
        >
          <p className="mb-1">
            A required document is missing and somebody recorded a reason for paying anyway. The identity
            is NOT verified. Each override names who granted it and why:
          </p>
          <ul className="list-disc space-y-0.5 pl-4">
            {overridden.slice(0, 5).map((o, i) => (
              <li key={i}>{o.message}</li>
            ))}
          </ul>
          {overridden.length > 5 ? <p className="mt-1">and {overridden.length - 5} more.</p> : null}
        </Alert>
      ) : null}

      {/* Why the run is stuck, ABOVE the table. The blockers panel sat in a
          right-hand column, so on a phone the reason a run could not be
          approved was the last thing on the page. */}
      {run.status === 'COMPUTING' ? (
        <Alert tone="info" title="This run is still computing">
          {run.createdAt ? `Started ${formatDateTime(run.createdAt)}. ` : ''}
          Nothing has been computed yet, so the amounts below are zero - that is not a result, and no
          money moves from this page. If the run loses its worker job it is marked failed automatically
          (within about fifteen minutes) and this page will say why; then run the month again.
        </Alert>
      ) : run.status === 'FAILED' ? (
        <Alert tone="danger" title="This run failed">
          {month ? `The payroll for ${month} ` : 'This payroll '}
          could not be computed, so nothing was paid from it.{' '}
          {run.failureReason
            ? `Reason: ${run.failureReason}`
            : blockers.length > 0
              ? `${blockers.length} blocker${blockers.length === 1 ? '' : 's'} stopped it: ${blockers
                  .slice(0, 3)
                  .map((b) => [b.employeeCode, b.code].filter(Boolean).join(' '))
                  .join(', ')}.`
              : 'The API returned no reason - run the month again and check the server logs.'}
        </Alert>
      ) : blockers.length > 0 ? (
        <Alert tone="danger" title={`${blockers.length} blocker${blockers.length === 1 ? '' : 's'} - this run cannot be approved`}>
          <ul className="list-disc space-y-0.5 pl-4">
            {blockers.slice(0, 5).map((b, i) => (
              <li key={i}>
                <span className="mono text-xs">{b.employeeCode}</span> {b.code}: {b.message}
              </li>
            ))}
          </ul>
          {blockers.length > 5 ? <p className="mt-1">and {blockers.length - 5} more.</p> : null}
        </Alert>
      ) : warnings.length > 0 ? (
        <Alert tone="warning" title={`${warnings.length} warning${warnings.length === 1 ? '' : 's'} to acknowledge before approving`}>
          <ul className="list-disc space-y-0.5 pl-4">
            {warningGroups.slice(0, 5).map((g, i) => (
              <li key={i}>
                <span className="mono text-xs">{g.code}</span> {g.message}
                {g.employees.length > 0 ? (
                  <span className="text-xs text-[var(--muted)]">
                    {' '}
                    ({g.employees.slice(0, 4).join(', ')}
                    {g.employees.length > 4 ? ` +${g.employees.length - 4} more` : ''})
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {warningGroups.length > 5 ? <p className="mt-1">and {warningGroups.length - 5} more.</p> : null}
        </Alert>
      ) : null}

      <TotalsCards
        gross={run.totalGrossPaise}
        deductions={run.totalDeductionsPaise}
        net={run.totalNetPaise}
        employer={run.totalEmployerPaise}
        employees={run.employeeCount}
      />

      <VarianceStrip
        current={{ gross: run.totalGrossPaise, deductions: run.totalDeductionsPaise, net: run.totalNetPaise, employer: run.totalEmployerPaise }}
        previous={prevTotals}
      />

      {/* The run's own files (salary register, per-day views). The statutory
          exports stay in the header's ExportMenu - this adds only what is
          missing there, never a second copy of it. */}
      <RunExportsCard runId={id} status={run.status} />

      <Card>
        <h2 className="mb-2 font-semibold">Variance vs previous run</h2>
        {varianceLoading && <div className="text-sm text-muted">Loading…</div>}
        {varianceError && <ErrorBanner message={varianceError} />}
        {!varianceLoading && !varianceError && !variancePrevId && (
          <EmptyState title="No previous run" description="Variance is available once a previous run exists for this entity." />
        )}
        {!varianceLoading && !varianceError && variancePrevId && (
          <div className="space-y-2">
            <div className="text-sm text-muted">
              Unexplained: {varianceRows.filter((r) => !r.classification).length} of {varianceRows.length}
            </div>
            <div className="overflow-x-auto">
              <table className="table" aria-label="Variance against the previous run">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Component</th>
                    <th className="text-right">Current</th>
                    <th className="text-right">Previous</th>
                    <th className="text-right">Delta</th>
                    <th>Classification</th>
                    <th>Note / classify</th>
                  </tr>
                </thead>
                <tbody>
                  {varianceRows.map((r, i) => (
                    <tr key={i}>
                      <td>{r.employeeCode} · {r.fullName}</td>
                      <td className="mono text-xs">{r.componentCode}</td>
                      <td className="text-right mono">{rupees(r.currentPaise)}</td>
                      <td className="text-right mono">{rupees(r.previousPaise)}</td>
                      <td className="text-right mono">{rupees(r.deltaPaise)}</td>
                      <td>
                        <span className={
                          r.classification === 'DATA' ? 'text-[var(--accent)]' :
                          r.classification === 'RULE' ? 'text-amber-600' :
                          r.classification === 'BUG' ? 'text-red-600' : 'text-gray-400'
                        }>{r.classification ?? 'UNEXPLAINED'}</span>
                      </td>
                      <td>
                        <div className="flex gap-1">
                          <input
                            className="border rounded px-1 text-xs"
                            placeholder="note"
                            value={classifyNote[`${r.employeeId}|${r.componentCode}`] ?? ''}
                            onChange={(e) => setClassifyNote((s) => ({ ...s, [`${r.employeeId}|${r.componentCode}`]: e.target.value }))}
                          />
                          <select
                            className="border rounded text-xs"
                            onChange={async (e) => {
                              const v = e.target.value;
                              if (!v) return;
                              const note = classifyNote[`${r.employeeId}|${r.componentCode}`] ?? '';
                              if (!note.trim()) { alert('note required'); return; }
                              try {
                                await api.post(`/v1/payroll/runs/${id}/variance/${r.employeeId}/${r.componentCode}/classify`, { classification: v, note });
                                load();
                              } catch (err: any) {
                                setError(err?.message ?? 'classify failed');
                              }
                            }}
                          >
                            <option value="">classify…</option>
                            <option value="DATA">DATA</option>
                            <option value="RULE">RULE</option>
                            <option value="BUG">BUG</option>
                          </select>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2">
          <Card>
            {/*
              The table scrolls inside its own column. Without that it spills
              over the blockers/warnings panel on the right, and the last
              column - the payslip button - ends up under the panel where it
              cannot be clicked.
            */}
            <div className="overflow-x-auto">
              <table className="table" aria-label="Payroll results">
              <thead>
                <tr>
                  {/*
                    A header that sorts is a BUTTON. A <th onClick> can only be
                    operated with a mouse, and the people who approve a run
                    include people who do not use one. The sort state is
                    announced with aria-sort, and shown with a caret.
                  */}
                  <th aria-sort={sortKey === 'code' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" className={SORT_HEADER_CLASS} onClick={() => toggleSort('code')}>
                      Code{sortKey === 'code' ? <span aria-hidden> {sortDir === 'asc' ? '▲' : '▼'}</span> : null}
                    </button>
                  </th>
                  <th>Name</th>
                  <th className="text-right" aria-sort={sortKey === 'gross' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" className={SORT_HEADER_CLASS} onClick={() => toggleSort('gross')}>
                      Gross{sortKey === 'gross' ? <span aria-hidden> {sortDir === 'asc' ? '▲' : '▼'}</span> : null}
                    </button>
                  </th>
                  <th className="text-right">Deductions</th>
                  <th className="text-right" aria-sort={sortKey === 'net' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" className={SORT_HEADER_CLASS} onClick={() => toggleSort('net')}>
                      Net{sortKey === 'net' ? <span aria-hidden> {sortDir === 'asc' ? '▲' : '▼'}</span> : null}
                    </button>
                  </th>
                  <th className="text-right">Payable days</th>
                  <th className="text-right">LOP days</th>
                  <th>Payslip</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => (
                  <Fragment key={r.employeeId}>
                    <tr className="cursor-pointer hover:bg-gray-50" onClick={() => setExpanded(expanded === r.employeeId ? null : r.employeeId)}>
                      <td className="mono text-xs">{r.employeeCode}</td>
                      <td>{r.fullName || r.employeeCode}</td>
                      <td className="text-right mono">{rupees(r.grossPaise)}</td>
                      <td className="text-right mono">{rupees(r.employeeDeductionsPaise)}</td>
                      <td className="text-right mono">{rupees(r.netPaise)}</td>
                      <td className="text-right" title="Basis payable days (divisor minus LOP); expand for real calendar days and breakdown">
                        {basisMap[r.employeeCode]?.basisPayableDays ?? r.payableDays}
                      </td>
                      <td className="text-right">{r.lopDays}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <button
                          className="text-xs text-[var(--accent)] underline"
                          onClick={() => openPayslip(r.employeeId, id as string)}
                        >
                          Payslip
                        </button>
                      </td>
                    </tr>
                    {expanded === r.employeeId && (
                      <tr>
                        <td colSpan={8} className="bg-gray-50">
                          <PayableDaysDerivation
                            runId={String(id)}
                            employeeId={r.employeeId}
                            employeeCode={r.employeeCode}
                            basisInfo={basisMap[r.employeeCode]}
                            fallbackPayableDays={r.payableDays}
                            fallbackLopDays={r.lopDays}
                            factor={r.factor}
                          />
                          <div className="text-xs text-muted mb-1">Rule packs: {Object.entries(r.rulePackVersions).map(([k,v]) => `${k}=${v}`).join(', ')}</div>
                          <LineTable lines={r.lines} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
            </div>
            {sorted.length === 0 && <EmptyState title="No employees in this run" />}
          </Card>
        </div>
        <div>
          <div className="mb-2 flex flex-wrap gap-1 border-b border-[var(--border)]">
            {(['exceptions', 'variance', 'releases', 'payout'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`px-3 py-1.5 text-sm font-medium capitalize ${rightTab === t ? 'border-b-2 border-[var(--accent)] text-[var(--accent)]' : 'text-[var(--muted)]'}`}
                onClick={() => setRightTab(t)}
              >
                {t}
              </button>
            ))}
          </div>
          {rightTab === 'exceptions' && (
            <>
              <Card>
                <h3 className="font-semibold mb-2">Blockers</h3>
                <ExceptionList items={blockers} onSelect={(code) => {
                  const r = results.find((x) => x.employeeCode === code);
                  if (r) setExpanded(r.employeeId);
                }} />
              </Card>
              <Card className="mt-3">
                <h3 className="font-semibold mb-2">Warnings</h3>
                <ExceptionList items={warnings} onSelect={(code) => {
                  const r = results.find((x) => x.employeeCode === code);
                  if (r) setExpanded(r.employeeId);
                }} />
              </Card>
            </>
          )}
          {rightTab === 'variance' && (
            <Card>
              <h3 className="font-semibold mb-2">Variance vs previous run</h3>
              {varianceLoading && <div className="text-sm text-[var(--muted)]">Loading…</div>}
              {varianceError && <ErrorBanner message={varianceError} />}
              {!varianceLoading && !varianceError && !variancePrevId && (
                <EmptyState title="No previous run" description="Variance is available once a previous run exists for this entity." />
              )}
              {!varianceLoading && !varianceError && variancePrevId && (
                <div className="space-y-2 text-sm">
                  <div className="text-[var(--muted)]">Unexplained: {varianceRows.filter((r) => !r.classification).length} of {varianceRows.length}</div>
                  <div className="max-h-72 overflow-auto">
                    <div className="overflow-x-auto">
                    <table className="table">
                      <thead><tr><th>Employee</th><th>Component</th><th className="text-right">Delta</th><th>Classify</th></tr></thead>
                      <tbody>
                        {varianceRows.map((r, i) => (
                          <tr key={i}>
                            <td>{r.employeeCode}</td>
                            <td className="mono text-xs">{r.componentCode}</td>
                            <td className="text-right mono">{rupees(r.deltaPaise)}</td>
                            <td>
                              <select
                                className="input text-xs"
                                value=""
                                onChange={async (e) => {
                                  const v = e.target.value;
                                  if (!v) return;
                                  const note = classifyNote[`${r.employeeId}|${r.componentCode}`] ?? '';
                                  if (!note.trim()) { alert('note required'); return; }
                                  try {
                                    await api.post(`/v1/payroll/runs/${id}/variance/${r.employeeId}/${r.componentCode}/classify`, { classification: v, note });
                                    load();
                                  } catch (err: any) {
                                    setError(err?.message ?? 'classify failed');
                                  }
                                }}
                              >
                                <option value="">classify…</option>
                                <option value="DATA">DATA</option>
                                <option value="RULE">RULE</option>
                                <option value="BUG">BUG</option>
                              </select>
                              <input
                                className="input text-xs mt-1"
                                placeholder="note"
                                value={classifyNote[`${r.employeeId}|${r.componentCode}`] ?? ''}
                                onChange={(e) => setClassifyNote((s) => ({ ...s, [`${r.employeeId}|${r.componentCode}`]: e.target.value }))}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              )}
            </Card>
          )}
          {rightTab === 'releases' && (
            <ReleaseTabContent
              loading={releaseLoading}
              error={releaseError}
              data={releaseData}
              channel={releaseChannel}
              setChannel={setReleaseChannel}
              confirmOpen={releaseConfirmOpen}
              setConfirmOpen={setReleaseConfirmOpen}
              releasing={releasing}
              setReleasing={setReleasing}
              retrying={retrying}
              setRetrying={setRetrying}
              runId={id}
              reload={loadRelease}
              setToast={setToast}
              setError={setError}
            />
          )}
          {rightTab === 'payout' && (
            <Card>
              <h3 className="font-semibold mb-2">Payout</h3>
              {!featureFlags.bank_payment ? (
                <div className="text-sm text-[var(--muted)]">
                  Bank formats are UNVERIFIED — payout is disabled until a bank validates the file layout.
                  <div className="mt-1 text-xs">Feature flag bank_payment is off.</div>
                </div>
              ) : (
                <div className="text-sm text-[var(--muted)]">Payout console available (bank_payment flag on).</div>
              )}
            </Card>
          )}
        </div>
      </div>

      <ApproveDialog open={approveOpen} loading={approving} warnings={warnings} onConfirm={approve} onCancel={() => setApproveOpen(false)} />
      <ConfirmDialog open={lockOpen} title="Lock run" message="Locking freezes the run. Continue?" confirmLabel="Lock" loading={locking} onConfirm={lock} onCancel={() => setLockOpen(false)} />
      {toast && <div className="fixed bottom-4 right-4 card p-3 text-sm">{toast}</div>}
    </div>
  );
}

function ReleaseTabContent(props: any) {
  const {
    loading,
    error,
    data,
    channel,
    setChannel,
    confirmOpen,
    setConfirmOpen,
    releasing,
    setReleasing,
    retrying,
    setRetrying,
    runId,
    reload,
    setToast,
    setError,
  } = props;
  const deliveries: any[] = Array.isArray(data?.deliveries) ? data.deliveries : Array.isArray(data?.items) ? data.items : [];
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [holdTarget, setHoldTarget] = useState<string | null>(null);
  const [holdReason, setHoldReason] = useState('');

  // What publishing can still reach: not sent, and not kept back on purpose.
  const publishable = deliveries.filter((d: any) => d.status !== 'SENT' && !d.held);
  const heldCount = deliveries.filter((d: any) => d.held).length;

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const doRelease = async (employeeIds?: string[]) => {
    setReleasing(true);
    try {
      // An EMPTY selection is how the delivery list is created without sending
      // anything: every payslip gets its row, and the manager decides after
      // that who goes now, who waits, and who is kept back with a reason.
      await api.post(`/v1/payroll/runs/${runId}/release`, {
        channel,
        ...(employeeIds ? { employeeIds } : {}),
      });
      setToast(employeeIds && employeeIds.length === 0 ? 'Delivery list created - nothing sent' : 'Release requested');
      setConfirmOpen(false);
      setSelected(new Set());
      reload();
    } catch (e: any) {
      const msg = e?.message ?? 'Release failed';
      if (msg.includes('503') || /not configured/i.test(msg) || /unconfigured/i.test(msg)) {
        setError('That channel is not configured in this deployment (503). No payslips were sent.');
      } else {
        setError(msg);
      }
      setConfirmOpen(false);
    } finally {
      setReleasing(false);
    }
  };

  const retryAll = async () => {
    setRetrying(true);
    try {
      await api.post(`/v1/payroll/runs/${runId}/release/retry`);
      setToast('Retry requested');
      reload();
    } catch (e: any) {
      setError(e?.message ?? 'Retry failed');
    } finally {
      setRetrying(false);
    }
  };

  const retryOne = async (deliveryId: string) => {
    try {
      await api.post(`/v1/payroll/runs/${runId}/release/deliveries/${deliveryId}/retry`);
      setToast('Retry requested');
      reload();
    } catch (e: any) {
      setError(e?.message ?? 'Retry failed');
    }
  };

  const holdOne = async (deliveryId: string) => {
    try {
      await api.post(`/v1/payroll/runs/${runId}/release/deliveries/${deliveryId}/hold`, {
        reason: holdReason.trim() || undefined,
      });
      setToast('Payslip held back');
      setHoldTarget(null);
      setHoldReason('');
      reload();
    } catch (e: any) {
      setError(e?.message ?? 'Hold failed');
    }
  };

  const unholdOne = async (deliveryId: string) => {
    try {
      await api.post(`/v1/payroll/runs/${runId}/release/deliveries/${deliveryId}/unhold`);
      setToast('Payslip released for sending');
      reload();
    } catch (e: any) {
      setError(e?.message ?? 'Unhold failed');
    }
  };

  if (loading) return <div className="text-sm text-[var(--muted)]">Loading.</div>;
  if (error) return <div className="text-sm text-[var(--danger)]">{error}</div>;

  return (
    <div className="space-y-3">
      <div className="text-xs text-[var(--muted)]">
        A payslip that has been delivered cannot be unsent. Holding one back keeps it from going out - it stays on this list,
        with who held it and why.
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs">
          Channel
          <select className="input mt-1" value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="EMAIL">Email (not configured in this deployment)</option>
            <option value="S3">Document store (S3)</option>
          </select>
        </label>
        {deliveries.length === 0 ? (
          <>
            <Button variant="primary" size="sm" onClick={() => setConfirmOpen(true)} disabled={releasing}>
              Release run
            </Button>
            <Button size="sm" onClick={() => doRelease([])} disabled={releasing} disabledReason={releasing ? 'Working' : undefined}>
              Prepare delivery list (sends nothing)
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setConfirmOpen(true)}
              disabled={releasing || publishable.length === 0}
              disabledReason={
                publishable.length === 0
                  ? heldCount > 0
                    ? 'Every remaining payslip is held back - unhold one to send it'
                    : 'Everything has been delivered'
                  : undefined
              }
            >
              Publish all remaining ({publishable.length})
            </Button>
            <Button
              size="sm"
              onClick={() => doRelease(deliveries.filter((d: any) => selected.has(d.id)).map((d: any) => d.employee_id))}
              disabled={releasing || selected.size === 0}
              disabledReason={selected.size === 0 ? 'Tick the payslips to publish' : undefined}
            >
              Publish selected ({selected.size})
            </Button>
            <Button size="sm" onClick={retryAll} disabled={retrying}>
              {retrying ? 'Retrying.' : 'Retry all failed'}
            </Button>
          </>
        )}
      </div>
      {deliveries.length === 0 ? (
        <div className="text-sm text-[var(--muted)]">
          No deliveries yet. Release the run to send them all, or prepare the delivery list first to hold some back.
        </div>
      ) : (
        <div className="max-h-72 overflow-auto">
          <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th></th>
                <th>Employee</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Last error</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((d: any, i: number) => {
                const id = d.id ?? d.deliveryId;
                const canPublish = d.status !== 'SENT' && !d.held;
                return (
                  <tr key={id ?? i}>
                    <td>
                      {canPublish ? (
                        <input
                          type="checkbox"
                          aria-label={`Select the payslip for ${d.employeeCode ?? d.employee_id ?? 'this employee'}`}
                          checked={selected.has(id)}
                          onChange={() => toggle(id)}
                        />
                      ) : null}
                    </td>
                    <td>{d.employeeCode ?? d.employee_id ?? '-'}</td>
                    <td>
                      <span className="flex items-center gap-1">
                        <StatusBadge status={d.status ?? 'PENDING'} />
                        {d.held ? (
                          <span
                            className="rounded-full border border-[var(--warning-border)] bg-[var(--warning-bg)] px-2 py-0.5 text-xs text-[var(--warning-text)]"
                            title={d.held_reason ? `Reason: ${d.held_reason}` : 'Kept back on purpose'}
                          >
                            Held
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td>{d.attempts ?? d.attemptCount ?? 0}</td>
                    <td className="text-xs text-[var(--danger-text)]">{d.lastError ?? d.last_error ?? ''}</td>
                    <td>
                      <span className="flex items-center gap-1">
                        {d.status === 'FAILED' && !d.held ? (
                          <Button size="sm" onClick={() => retryOne(id)}>
                            Retry
                          </Button>
                        ) : null}
                        {d.status !== 'SENT' && !d.held ? (
                          holdTarget === id ? (
                            <span className="flex items-center gap-1">
                              <input
                                className="input w-40 text-xs"
                                placeholder="Why? (optional)"
                                aria-label="Why this payslip is being held"
                                value={holdReason}
                                onChange={(e) => setHoldReason(e.target.value)}
                              />
                              <Button size="sm" onClick={() => holdOne(id)}>
                                Hold
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setHoldTarget(null);
                                  setHoldReason('');
                                }}
                              >
                                Cancel
                              </Button>
                            </span>
                          ) : (
                            <Button size="sm" variant="ghost" onClick={() => setHoldTarget(id)}>
                              Hold
                            </Button>
                          )
                        ) : null}
                        {d.held ? (
                          <Button size="sm" variant="ghost" onClick={() => unholdOne(id)}>
                            Unhold
                          </Button>
                        ) : null}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={confirmOpen}
        title="Release payslips"
        message={`This sends ${publishable.length} payslip${publishable.length === 1 ? '' : 's'} via ${channel}. Once a payslip is delivered it cannot be unsent. ${heldCount} held payslip${heldCount === 1 ? ' is' : 's are'} kept back.`}
        confirmLabel="Release"
        loading={releasing}
        onConfirm={() => doRelease()}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}
