'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { dateRange, daysLabel, leaveStatusLabel } from '../_components/labels';
import { newIdempotencyKey, postJSON } from '../_components/self-request';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';

/**
 * THE EMPLOYEE'S LEAVE.
 *
 * Three answers, and they are kept apart:
 *
 *   * the BALANCE - the ledger's sum, the same rows payroll reads;
 *   * the PENDING days - requests still waiting for a manager, shown BESIDE
 *     the balance and never subtracted from it, because a pending request is
 *     not a deduction yet;
 *   * the REQUESTS - what was asked for, when, and what a manager decided.
 *
 * Applying is the employee's act and approving is the manager's: a request
 * sent from here lands PENDING, and the page says so before and after it is
 * sent. The API's own rules (days must fit the dates, no overlap with a live
 * request) are not re-stated as friendlier ones here - a refusal is shown in
 * the API's own words.
 */

type Profile = { id: string; fullName: string };

type Balance = {
  leaveTypeId: string;
  leaveType: string;
  balanceDays: string;
  pendingDays: string;
};

type LeaveRequest = {
  id: string;
  leaveType: string | null;
  startDate: string;
  endDate: string;
  days: string;
  status: string;
  reason: string | null;
  createdAt: string;
};

type CreatedRequest = {
  id: string;
  startDate: string;
  endDate: string;
  days: string;
  status: string;
  reason: string | null;
};

export default function SelfLeavePage() {
  const [requests, setRequests] = useState<LeaveRequest[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [balancesFailed, setBalancesFailed] = useState(false);
  const [requestsFailed, setRequestsFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);

  const [leaveTypeId, setLeaveTypeId] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [days, setDays] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formMessage, setFormMessage] = useState<string | null>(null);

  const loadLists = useCallback(async () => {
    const [requestsResult, balancesResult] = await Promise.allSettled([
      api.get<{ items: LeaveRequest[] }>('/v1/self/leave-requests'),
      api.get<{ items: Balance[] }>('/v1/self/leave-balances'),
    ]);
    if (requestsResult.status === 'fulfilled') {
      setRequests(requestsResult.value?.items ?? []);
      setRequestsFailed(false);
    } else {
      setRequestsFailed(true);
    }
    if (balancesResult.status === 'fulfilled') {
      const items = balancesResult.value?.items ?? [];
      setBalances(Array.isArray(items) ? items : []);
      setBalancesFailed(false);
      setLeaveTypeId((current) => current || items[0]?.leaveTypeId || '');
    } else {
      setBalances([]);
      setBalancesFailed(true);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      try {
        await api.get<Profile>('/v1/self/profile');
      } catch (e: any) {
        if (e?.status === 403) {
          setUnbound(true);
          return;
        }
        throw e;
      }
      await loadLists();
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your leave');
    } finally {
      setLoading(false);
    }
  }, [loadLists]);

  useEffect(() => {
    void load();
  }, [load]);

  const apply = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setFormMessage(null);
    setSubmitting(true);
    try {
      const created = await postJSON<CreatedRequest>(
        '/v1/self/leave-requests',
        {
          leaveTypeId,
          startDate,
          endDate,
          ...(days.trim() ? { days } : {}),
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
        newIdempotencyKey(),
      );
      setFormMessage(
        `Sent: ${dateRange(created.startDate, created.endDate)} (${daysLabel(created.days)}). ` +
          'It is PENDING until a manager approves it.',
      );
      setStartDate('');
      setEndDate('');
      setDays('');
      setReason('');
      await loadLists();
    } catch (e: any) {
      // The API's own words - a 400 (dates, overlap) and a 404 (leave type)
      // are the product's rules, and this screen does not paraphrase them.
      setFormError(e?.message ?? 'The request could not be sent.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Leave" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Leave" />
        <ErrorBanner message={error} onRetry={load} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Leave" subtitle="Your balances and the leave you have asked for." />

      <Card title="Your balances" subtitle="Days left, by leave type">
        {balances.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">
            {balancesFailed
              ? 'Your balances could not be loaded right now.'
              : 'No leave types are set up yet.'}
          </p>
        ) : (
          <ul className="space-y-1 text-sm">
            {balances.map((balance) => (
              <li
                key={balance.leaveTypeId}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[var(--border)] py-1.5 last:border-b-0"
              >
                <span>{balance.leaveType}</span>
                <span className="text-[var(--muted)]">
                  <span className="num font-medium text-[var(--text)]">
                    {daysLabel(balance.balanceDays)}
                  </span>{' '}
                  available
                  {Number(balance.pendingDays) > 0 ? (
                    <> · {daysLabel(balance.pendingDays)} waiting for approval</>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-[var(--muted)]">
          The balance is what payroll reads. Days waiting for approval are not taken off it yet.
        </p>
      </Card>

      <Card title="Ask for leave" subtitle="Your request is sent to your manager">
        <form onSubmit={apply}>
          <Field label="Leave type">
            <select
              className="input min-h-[44px]"
              value={leaveTypeId}
              onChange={(event) => setLeaveTypeId(event.target.value)}
              disabled={balances.length === 0}
            >
              {balances.length === 0 ? <option value="">No leave types available</option> : null}
              {balances.map((balance) => (
                <option key={balance.leaveTypeId} value={balance.leaveTypeId}>
                  {balance.leaveType}
                </option>
              ))}
            </select>
          </Field>

          <div className="grid gap-2 sm:grid-cols-2">
            <Field
              label="First day"
              type="date"
              value={startDate}
              onChange={(event) => setStartDate(event.target.value)}
              className="min-h-[44px]"
            />
            <Field
              label="Last day"
              type="date"
              value={endDate}
              onChange={(event) => setEndDate(event.target.value)}
              className="min-h-[44px]"
            />
            <Field
              label="Days (optional)"
              type="number"
              inputMode="decimal"
              min="0"
              step="0.5"
              value={days}
              onChange={(event) => setDays(event.target.value)}
              hint="Leave it blank and every day between the dates is counted."
              className="min-h-[44px]"
            />
            <Field
              label="Reason (optional)"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={500}
              className="min-h-[44px]"
            />
          </div>

          {formError && (
            <div className="mb-3">
              <Alert tone="danger" role="alert">
                {formError}
              </Alert>
            </div>
          )}
          {formMessage && (
            <p role="status" className="mb-3 text-sm text-[var(--muted)]">
              {formMessage}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              className="min-h-[44px]"
              loading={submitting}
              disabled={
                submitting || !leaveTypeId || !startDate || !endDate
              }
              disabledReason={
                !leaveTypeId
                  ? 'No leave type is available.'
                  : !startDate || !endDate
                    ? 'Choose the first and the last day.'
                    : undefined
              }
            >
              Send the request
            </Button>
            <p className="text-xs text-[var(--muted)]">
              It is PENDING until a manager approves it.
            </p>
          </div>
        </form>
      </Card>

      <section aria-labelledby="leave-requests" className="space-y-3">
        <h2 id="leave-requests" className="text-base font-semibold">
          Leave you asked for
        </h2>
        {requests.length === 0 ? (
          <EmptyState
            title={requestsFailed ? 'Your leave requests could not be loaded' : 'No leave requests yet'}
            description={
              requestsFailed
                ? 'Try again, or reload the page.'
                : 'When you send a request, it appears here with its state.'
            }
          />
        ) : (
          <div className="space-y-3">
            {requests.map((request) => {
              const view = leaveStatusLabel(request.status);
              return (
                <Card key={request.id}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold">{request.leaveType ?? 'Leave'}</h3>
                      <p className="mt-0.5 text-xs text-[var(--muted)]">
                        {dateRange(request.startDate, request.endDate)} · {daysLabel(request.days)}
                      </p>
                    </div>
                    <Badge tone={view.tone}>{view.label}</Badge>
                  </div>
                  {request.reason && <p className="mt-2 text-sm">{request.reason}</p>}
                  <p className="mt-2 text-xs text-[var(--muted)]">
                    Recorded {formatDateTime(request.createdAt)}
                  </p>
                </Card>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
