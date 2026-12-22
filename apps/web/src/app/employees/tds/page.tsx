'use client';

/**
 * THE TDS DESK - the employer's side of the declaration window.
 *
 *   * the WINDOW: open it, close it, and see what it is holding;
 *   * the PENDING LIST: who has not declared, whose declaration is waiting
 *     for a decision, and whose was rejected - BY NAME, because a count
 *     tells an officer nothing they can act on;
 *   * the REVIEW: approve or reject a declaration, with a remark. A
 *     rejection without a reason is refused by the API, and the dialog asks
 *     for one.
 *
 * The screen says what it is: the certificate and the export formats of this
 * product have never been validated against the Income Tax Department portal,
 * and nothing here pretends otherwise.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { PageHeader } from '@/components/ui/PageHeader';
import { Select } from '@/components/ui/Select';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type WindowState = 'NOT_OPENED' | 'OPEN' | 'CLOSED';

interface Window {
  financialYear: string;
  status: WindowState;
  openedAt: string | null;
  openedByName: string | null;
  closedAt: string | null;
  closedByName: string | null;
  note: string | null;
}

interface PendingRow {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  state: 'NOT_DECLARED' | 'AWAITING_REVIEW' | 'REJECTED';
  declarationId: string | null;
  validFrom: string | null;
  regime: string | null;
  review: { decision: string; remarks: string | null; decidedByName: string | null; decidedAt: string | null } | null;
}

interface WindowAnswer {
  window: Window;
  pendingCount: number;
  notDeclaredCount: number;
  awaitingReviewCount: number;
  rejectedCount: number;
}

/** The window's own words - never the raw enum. */
function windowLabel(status: WindowState): string {
  if (status === 'OPEN') return 'Open - declarations are being accepted';
  if (status === 'CLOSED') return 'Closed - no more declarations for this year';
  return 'Not opened yet';
}

function windowTone(status: WindowState): 'info' | 'warning' | 'neutral' {
  if (status === 'OPEN') return 'info';
  if (status === 'CLOSED') return 'warning';
  return 'neutral';
}

/** What is outstanding for one employee, in words. */
function pendingLabel(state: PendingRow['state']): string {
  if (state === 'NOT_DECLARED') return 'Nothing declared';
  if (state === 'REJECTED') return 'Rejected - waiting for a new declaration';
  return 'Waiting for your decision';
}

function pendingTone(state: PendingRow['state']): 'warning' | 'danger' | 'neutral' {
  if (state === 'NOT_DECLARED') return 'neutral';
  if (state === 'REJECTED') return 'danger';
  return 'warning';
}

/** The financial years this desk can act on: this one and the last. */
function financialYearOptions(): string[] {
  const now = new Date();
  const year = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  const label = (start: number) => `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
  return [label(year), label(year - 1)];
}

export default function TdsDeskPage() {
  const years = useMemo(() => financialYearOptions(), []);
  const [year, setYear] = useState(years[0] ?? '');
  const [answer, setAnswer] = useState<WindowAnswer | null>(null);
  const [pending, setPending] = useState<PendingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [review, setReview] = useState<{ row: PendingRow; decision: 'APPROVED' | 'REJECTED' } | null>(
    null,
  );
  const [remarks, setRemarks] = useState('');
  const [remarkError, setRemarkError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!year) return;
    setLoading(true);
    setError(null);
    try {
      const [windowAnswer, pendingAnswer] = await Promise.all([
        api.get<WindowAnswer>(`/v1/tds/declaration-window?financialYear=${year}`),
        api.get<{ items: PendingRow[] }>(`/v1/tds/declaration-window/pending?financialYear=${year}`),
      ]);
      setAnswer(windowAnswer);
      setPending(pendingAnswer?.items ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'The declaration window could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [year]);

  useEffect(() => {
    void load();
  }, [load]);

  const moveWindow = async (action: 'open' | 'close') => {
    setBusy(true);
    setActionError(null);
    try {
      await api.post(`/v1/tds/declaration-window/${action}`, { financialYear: year });
      await load();
    } catch (e: any) {
      setActionError(e?.message ?? 'The window could not be changed.');
    } finally {
      setBusy(false);
    }
  };

  const openReview = (row: PendingRow, decision: 'APPROVED' | 'REJECTED') => {
    setReview({ row, decision });
    setRemarks('');
    setRemarkError(null);
  };

  const submitReview = async () => {
    if (!review) return;
    if (review.decision === 'REJECTED' && !remarks.trim()) {
      setRemarkError('Say why it is rejected - the employee has to be able to act on it.');
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      await api.post(`/v1/tds/declarations/${review.row.declarationId}/review`, {
        decision: review.decision,
        remarks: remarks.trim() || undefined,
      });
      setReview(null);
      await load();
    } catch (e: any) {
      setActionError(
        e instanceof ApiError ? e.message : 'The decision could not be recorded.',
      );
    } finally {
      setBusy(false);
    }
  };

  const windowState = answer?.window.status ?? 'NOT_OPENED';

  return (
    <div className="space-y-4">
      <PageHeader
        title="TDS desk"
        subtitle="The declaration window, and everybody it is still waiting for."
        breadcrumbs={[{ label: 'Employees', href: '/employees' }, { label: 'TDS desk' }]}
      />

      {error && <ErrorBanner message={error} onRetry={load} />}
      {actionError && <ErrorBanner message={actionError} />}

      <div className="max-w-xs">
        <Select
          id="tds-year"
          label="Financial year"
          value={year}
          onChange={(event) => setYear(event.target.value)}
          options={years.map((value) => ({ value, label: `${value} (April to March)` }))}
        />
      </div>

      <Card
        title="Declaration window"
        subtitle="When the window is closed, no declaration for that year is accepted."
        actions={
          <Badge tone={windowTone(windowState)}>{windowLabel(windowState)}</Badge>
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Stat
              label="Nothing declared"
              value={answer?.notDeclaredCount ?? 0}
              hint="Employees with no declaration on file"
              empty={(answer?.notDeclaredCount ?? 0) === 0}
            />
            <Stat
              label="Waiting for a decision"
              value={answer?.awaitingReviewCount ?? 0}
              hint="A declaration is on file and you have not decided yet"
              empty={(answer?.awaitingReviewCount ?? 0) === 0}
            />
            <Stat
              label="Rejected"
              value={answer?.rejectedCount ?? 0}
              hint="Rejected, and no new declaration has replaced it"
              empty={(answer?.rejectedCount ?? 0) === 0}
            />
          </div>

          {answer?.window.openedAt && (
            <p className="text-xs text-[var(--muted)]">
              Opened {formatDateTime(answer.window.openedAt)}
              {answer.window.openedByName ? ` by ${answer.window.openedByName}` : ''}.{' '}
              {answer.window.closedAt
                ? `Closed ${formatDateTime(answer.window.closedAt)}${
                    answer.window.closedByName ? ` by ${answer.window.closedByName}` : ''
                  }.`
                : 'Still open.'}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {windowState === 'OPEN' ? (
              <Button
                variant="secondary"
                loading={busy}
                onClick={() => void moveWindow('close')}
                disabled={loading}
              >
                Close the window
              </Button>
            ) : (
              <Button
                loading={busy}
                onClick={() => void moveWindow('open')}
                disabled={loading}
              >
                {windowState === 'CLOSED' ? 'Open it again' : 'Open the window'}
              </Button>
            )}
            <p className="text-xs text-[var(--muted)]">
              Closing it refuses later declarations for this year. It does not stop you deciding on
              what was filed before.
            </p>
          </div>

          {windowState === 'CLOSED' && (
            <Alert tone="warning" title="The window is closed">
              A declaration filed for {year} is refused now, and the refusal names the day it
              closed. What was filed before can still be approved or rejected.
            </Alert>
          )}
        </div>
      </Card>

      <Card
        title="Still outstanding"
        subtitle="Who has not declared, and whose declaration is waiting for you"
      >
        {loading ? (
          <p className="text-sm text-[var(--muted)]">Loading...</p>
        ) : pending.length === 0 ? (
          <EmptyState
            title="Nobody is outstanding"
            description="Every employee has a declaration that has been decided."
          />
        ) : (
          <Table density="compact" label="Employees with an outstanding declaration">
            <THead>
              <TR>
                <TH>Employee</TH>
                <TH>What is outstanding</TH>
                <TH>Declared</TH>
                <TH align="right">Decision</TH>
              </TR>
            </THead>
            <TBody>
              {pending.map((row) => (
                <TR key={row.employeeId}>
                  <TD>
                    <Link
                      href={`/employees/${row.employeeId}/tds`}
                      className="font-medium hover:underline"
                    >
                      {row.employeeName}
                    </Link>
                    <span className="block text-xs text-[var(--muted)]">{row.employeeCode}</span>
                  </TD>
                  <TD>
                    <Badge tone={pendingTone(row.state)}>{pendingLabel(row.state)}</Badge>
                    {row.review?.remarks && (
                      <span className="block text-xs text-[var(--muted)]">
                        {row.review.remarks}
                      </span>
                    )}
                  </TD>
                  <TD>
                    {row.validFrom ? formatDate(row.validFrom) : '-'}
                    {row.regime ? (
                      <span className="block text-xs text-[var(--muted)]">
                        {row.regime === 'OLD' ? 'Old regime' : 'New regime'}
                      </span>
                    ) : null}
                  </TD>
                  <TD align="right">
                    {row.declarationId ? (
                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => openReview(row, 'APPROVED')}
                        >
                          Approve
                        </Button>
                        <Button size="sm" variant="danger" onClick={() => openReview(row, 'REJECTED')}>
                          Reject
                        </Button>
                      </div>
                    ) : (
                      <span className="text-xs text-[var(--muted)]">Nothing to decide</span>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Card>

      <Modal
        open={review !== null}
        onClose={() => setReview(null)}
        title={
          review?.decision === 'APPROVED'
            ? `Approve ${review.row.employeeName}'s declaration`
            : `Reject ${review?.row.employeeName ?? ''}'s declaration`
        }
        role={review?.decision === 'REJECTED' ? 'alertdialog' : 'dialog'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setReview(null)} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant={review?.decision === 'REJECTED' ? 'danger' : 'primary'}
              loading={busy}
              onClick={() => void submitReview()}
            >
              {review?.decision === 'APPROVED' ? 'Approve it' : 'Reject it'}
            </Button>
          </>
        }
      >
        <p className="text-sm text-[var(--muted)]">
          {review?.decision === 'APPROVED'
            ? 'The declaration is accepted and payroll uses it. A remark is optional and the employee sees it.'
            : 'The employee is told why, so the rejection has to say why. They can file a new declaration.'}
        </p>
        <div className="mt-3">
          <Field
            id="review-remarks"
            label={review?.decision === 'APPROVED' ? 'Remark (optional)' : 'Why is it rejected?'}
            value={remarks}
            onChange={(event) => {
              setRemarks(event.target.value);
              setRemarkError(null);
            }}
            error={remarkError ?? undefined}
            maxLength={500}
            required={review?.decision === 'REJECTED'}
            hint="The employee reads this."
          />
        </div>
      </Modal>
    </div>
  );
}
