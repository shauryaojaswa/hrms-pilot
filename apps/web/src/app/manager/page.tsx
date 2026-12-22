'use client';

/**
 * The manager's team and the inbox of decisions.
 *
 * The inbox is grouped by the kind of request, every item can be selected,
 * and a batch is decided with ONE confirmation - and a SECOND one when the
 * decision changes what people are paid. A rejection always asks why.
 *
 * Every state on this page comes from the API: what is waiting, whether it
 * touches money, whether this manager may decide it, what happened to it and
 * why a request was refused. The page never invents a state and never shows
 * a raw enum or an id.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { usePeriod } from '@/components/layout/PeriodContext';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { statusLabel } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type Report = {
  employee: { id: string; employeeCode: string; fullName: string };
  attendanceSummary: Record<string, number>;
  pendingItems: number;
};

type InboxItem = {
  kind: 'leave' | 'regularization';
  /** The group heading, in words: "Leave requests". */
  kindLabel: string;
  /** The name of ONE request, in words: "leave request". */
  kindName: string;
  id: string;
  employeeId: string;
  employeeName: string | null;
  employeeCode: string | null;
  title: string | null;
  startDate: string | null;
  endDate: string | null;
  date: string | null;
  days: number | null;
  requestedStatus: string | null;
  reason: string | null;
  requestedAt: string | null;
  affectsPay: boolean;
  affectsPayReason: string;
  canDecide: boolean;
  cannotDecideReason: string | null;
};

type DecidedItem = {
  kind: 'leave' | 'regularization';
  kindLabel: string;
  id: string;
  employeeName: string | null;
  employeeCode: string | null;
  decision: 'APPROVE' | 'REJECT';
  note: string | null;
  decidedAt: string | null;
};

type DecisionRefusal = { kindLabel: string; id: string; employeeName: string | null; reason: string };

type DecisionResult = {
  decided: { kind: string; kindLabel: string; id: string; decision: string; employeeName: string | null }[];
  refused: DecisionRefusal[];
  summary: { approved: number; rejected: number; refused: number };
};

type Preference = {
  category: string;
  label: string;
  description: string;
  enabled: boolean;
  channel: string;
  channelLabel: string;
  when: string;
  whenLabel: string;
};

/** The reasons a manager reaches for most. A suggestion, never a default. */
const SUGGESTED_REASONS = [
  'The balance is too short for these days',
  'These dates clash with the release week',
  'A colleague has already been away',
];

/** What the person being asked for is called, in one line. */
function requestSummary(item: InboxItem): string {
  if (item.kind === 'leave') {
    const name = item.title ?? 'Leave';
    const days = item.days ? `${item.days} day${item.days === 1 ? '' : 's'}` : '';
    const from = item.startDate ? formatDate(item.startDate) : '';
    const to = item.endDate && item.endDate !== item.startDate ? ` to ${formatDate(item.endDate)}` : '';
    return [name, days, `${from}${to}`].filter(Boolean).join(' · ');
  }
  const status = item.requestedStatus ? statusLabel(item.requestedStatus) : 'a correction';
  return `Mark as ${status.toLowerCase()} · ${item.date ? formatDate(item.date) : 'a day'}`;
}

/** The person, by name and by code. */
function who(item: { employeeName: string | null; employeeCode: string | null }): string {
  return item.employeeName ?? item.employeeCode ?? 'An employee';
}

export default function ManagerPage() {
  const { period } = usePeriod();
  const [team, setTeam] = useState<{ isManager: boolean; reports: Report[] } | null>(null);
  const [items, setItems] = useState<InboxItem[]>([]);
  const [recentlyDecided, setRecentlyDecided] = useState<DecidedItem[]>([]);
  const [preferences, setPreferences] = useState<Preference[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  /** The items a confirmation is about. */
  const [approving, setApproving] = useState<InboxItem[] | null>(null);
  /** Whether the FIRST confirmation is on the screen. */
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** Whether the SECOND confirmation (the money one) is on the screen. */
  const [moneyConfirm, setMoneyConfirm] = useState(false);
  const [rejecting, setRejecting] = useState<InboxItem[] | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectBusy, setRejectBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; failures: DecisionRefusal[] } | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [preferenceBusy, setPreferenceBusy] = useState<string | null>(null);

  /**
   * Load the team and the inbox.
   *
   * A SILENT load does not blank the page: after a decision the list is
   * refreshed in place, so the result line stays on the screen and keeps
   * the focus it was given.
   */
  const load = useCallback(async (options?: { silent?: boolean }) => {
    if (!options?.silent) setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const [teamResponse, inboxResponse] = await Promise.all([
        api.get<any>(`/v1/manager/team?period=${period}`),
        api.get<any>('/v1/manager/approvals'),
      ]);
      setTeam(teamResponse);
      setItems((inboxResponse?.items ?? []) as InboxItem[]);
      setRecentlyDecided((inboxResponse?.recentlyDecided ?? []) as DecidedItem[]);
      setSelected({});
    } catch (reason: unknown) {
      const message = reason instanceof Error ? reason.message : 'The inbox could not be loaded.';
      if (/forbidden|403/i.test(message)) setForbidden(true);
      else setError(message);
    } finally {
      if (!options?.silent) setLoading(false);
    }
  }, [period]);

  useEffect(() => { void load(); }, [load]);

  // The person's own notification preferences. A failure here must not stop
  // the inbox from working, so it is reported on its own.
  const loadPreferences = useCallback(async () => {
    try {
      const response = await api.get<any>('/v1/notifications/preferences');
      setPreferences((response?.items ?? []) as Preference[]);
    } catch {
      setPreferences([]);
    }
  }, []);
  useEffect(() => { void loadPreferences(); }, [loadPreferences]);

  const grouped = useMemo(() => {
    const map = new Map<string, InboxItem[]>();
    for (const item of items) {
      const key = item.kind;
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return Array.from(map.entries());
  }, [items]);

  const selectedItems = useMemo(
    () => items.filter((item) => selected[item.id] && item.canDecide),
    [items, selected],
  );
  /** The items a confirmation is about - one, or the whole selection. */
  const approvingItems = approving ?? [];
  const approvingMoney = useMemo(
    () => approvingItems.filter((item) => item.affectsPay),
    [approvingItems],
  );

  const toggle = (id: string, checked: boolean) => {
    setSelected((previous) => ({ ...previous, [id]: checked }));
  };

  const toggleGroup = (group: InboxItem[], checked: boolean) => {
    setSelected((previous) => {
      const next = { ...previous };
      for (const item of group) next[item.id] = checked;
      return next;
    });
  };

  /** The result of a batch, in one line a person can read. */
  const summarise = (outcome: DecisionResult): { text: string; failures: DecisionRefusal[] } => {
    const parts: string[] = [];
    if (outcome.summary.approved > 0) parts.push(`${outcome.summary.approved} approved`);
    if (outcome.summary.rejected > 0) parts.push(`${outcome.summary.rejected} rejected`);
    if (outcome.summary.refused > 0) parts.push(`${outcome.summary.refused} could not be decided`);
    return { text: parts.length > 0 ? parts.join(' · ') : 'Nothing was decided', failures: outcome.refused ?? [] };
  };

  const announce = (summary: { text: string; failures: DecisionRefusal[] }) => {
    setResult(summary);
    // The result line is read out and focused: a person must not have to go
    // looking for what happened.
    window.setTimeout(() => resultRef.current?.focus(), 0);
  };

  /**
   * The Idempotency-Key of the decision the person is being asked to confirm.
   *
   * It is minted when the confirmation OPENS, not when it is sent, so a retry
   * of the same attempt replays the API's original answer instead of deciding
   * twice - and a NEW attempt gets a new key, so deciding the same rows again
   * later (after a refusal, say) is not mistaken for a replay of the first.
   *
   * A key derived from the payload would be wrong: reject then approve the same
   * request produces the same payload and would replay the rejection.
   */
  const attemptKey = useRef('');
  const mintAttemptKey = () => {
    attemptKey.current =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `mgr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  };

  const runDecisions = async (decisions: { kind: string; id: string; decision: string; reason?: string }[]) => {
    setBulkBusy(true);
    setError(null);
    try {
      const outcome = await api.post<DecisionResult>(
        '/v1/manager/decisions',
        { decisions },
        { 'Idempotency-Key': attemptKey.current },
      );
      // The list is refreshed FIRST, so the result line is on the screen
      // when the focus is given to it.
      await load({ silent: true });
      announce(summarise(outcome));
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The decision could not be made.');
    } finally {
      setBulkBusy(false);
      setApproving(null);
      setConfirmOpen(false);
      setMoneyConfirm(false);
    }
  };

  /**
   * The first confirmation.
   *
   * ONE confirmation decides the batch - and when the batch changes what
   * people are paid, there is a SECOND one before anything is applied.
   *
   * The first dialog CLOSES before the second opens: two dialogs at once
   * means two focus traps, and the keyboard would be in the wrong one.
   */
  const confirmApprove = () => {
    if (approvingMoney.length > 0) {
      setConfirmOpen(false);
      setMoneyConfirm(true);
      return;
    }
    void runDecisions(approvingItems.map((item) => ({ kind: item.kind, id: item.id, decision: 'APPROVE' })));
  };

  /** Ask for the confirmation of one item or of the whole selection. */
  const askApprove = (targets: InboxItem[]) => {
    mintAttemptKey();
    setApproving(targets);
    setConfirmOpen(true);
  };

  const reject = async () => {
    if (!rejecting || rejecting.length === 0) return;
    const reason = rejectReason.trim();
    if (reason.length === 0) return;
    setRejectBusy(true);
    setError(null);
    try {
      const outcome = await api.post<DecisionResult>(
        '/v1/manager/decisions',
        {
          decisions: rejecting.map((item) => ({ kind: item.kind, id: item.id, decision: 'REJECT', reason })),
        },
        { 'Idempotency-Key': attemptKey.current },
      );
      setRejecting(null);
      setRejectReason('');
      await load({ silent: true });
      announce(summarise(outcome));
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : 'The request could not be rejected.');
    } finally {
      setRejectBusy(false);
    }
  };

  const savePreference = async (category: string, change: { enabled?: boolean; channel?: string; when?: string }) => {
    setPreferenceBusy(category);
    setError(null);
    try {
      const response = await api.patch<any>('/v1/notifications/preferences', {
        preferences: [{ category, ...change }],
      });
      setPreferences((response?.items ?? []) as Preference[]);
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : 'The preference could not be saved.');
    } finally {
      setPreferenceBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-semibold">My team</h1>
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (forbidden) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-semibold">My team</h1>
        <ErrorBanner message="You do not have permission to view this page." />
      </div>
    );
  }

  if (error && items.length === 0) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-semibold">My team</h1>
        <ErrorBanner message={error} onRetry={() => void load()} />
      </div>
    );
  }

  if (!team?.isManager) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-semibold">My team</h1>
        <EmptyState
          title="You are not a manager"
          description="No direct reports are assigned to you. A manager sees their team here when an administrator assigns direct reports."
          action={<Link className="btn btn-secondary" href="/admin">Go to admin</Link>}
        />
        <p className="text-xs text-[var(--muted)]">If you should be a manager, ask an administrator to assign your direct reports.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">My team</h1>
        <p className="text-sm text-[var(--muted)]">Your direct reports and the requests waiting for your decision.</p>
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}

      <Card title={`Team (${team.reports.length})`} subtitle="Direct reports assigned to you">
        {team.reports.length === 0 ? (
          <EmptyState
            title="No direct reports"
            description="No direct reports are assigned to you. An administrator assigns direct reports."
            action={<Link className="btn btn-secondary" href="/admin">Go to admin</Link>}
          />
        ) : (
          <Table density="compact" label="Your direct reports">
            <THead>
              <TR>
                <TH>Code</TH>
                <TH>Name</TH>
                <TH>Attendance this month</TH>
                <TH align="right">Waiting on you</TH>
              </TR>
            </THead>
            <TBody>
              {team.reports.map((report) => (
                <TR key={report.employee.id}>
                  <TD className="mono text-xs">{report.employee.employeeCode}</TD>
                  <TD>{report.employee.fullName}</TD>
                  <TD className="text-xs">
                    {Object.entries(report.attendanceSummary).length === 0
                      ? '—'
                      : Object.entries(report.attendanceSummary)
                          .map(([status, count]) => `${statusLabel(status)}: ${count}`)
                          .join(', ')}
                  </TD>
                  <TD align="right" className="tabular-nums">{report.pendingItems}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Card>

      <Card
        title={`Waiting on you (${items.length})`}
        subtitle="Grouped by the kind of request. A decision that changes what people are paid asks once more."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={selectedItems.length === 0}
              disabledReason={selectedItems.length === 0 ? 'Select at least one request to approve it.' : undefined}
              onClick={() => askApprove(selectedItems)}
            >
              Approve selected ({selectedItems.length})
            </Button>
            <Button
              variant="secondary"
              disabled={selectedItems.length === 0}
              disabledReason={selectedItems.length === 0 ? 'Select at least one request to reject it.' : undefined}
              onClick={() => { mintAttemptKey(); setRejectReason(''); setRejecting(selectedItems); }}
            >
              Reject selected ({selectedItems.length})
            </Button>
          </div>
        }
      >
        {/*
          The result line lives OUTSIDE the list, so it is still there when
          the list empties: the last decision of the morning must still say
          what it did.
        */}
        {result ? (
          <div
            ref={resultRef}
            role="status"
            tabIndex={-1}
            className="mb-4 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm"
          >
            <span className="font-medium">{result.text}</span>
            {result.failures.length > 0 ? (
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-[var(--muted)]">
                {result.failures.map((failure) => (
                  <li key={`${failure.kindLabel}-${failure.id}`}>
                    {failure.employeeName ?? 'A request'} — {failure.reason}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {items.length === 0 ? (
          <EmptyState title="Nothing pending" description="There are no requests waiting for your approval." />
        ) : (
          <div className="space-y-4">
            {grouped.map(([kind, group]) => {
              const groupSelected = group.filter((item) => selected[item.id]).length;
              const groupMoney = group.some((item) => item.affectsPay);
              return (
                <section key={kind} className="rounded-lg border border-[var(--border)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--background)] px-3 py-2">
                    <div className="flex items-center gap-2">
                      <SelectAll
                        label={group[0]?.kindLabel ?? kind}
                        group={group}
                        selected={selected}
                        onToggle={toggleGroup}
                      />
                      <span className="text-sm font-medium">{group[0]?.kindLabel ?? kind}</span>
                      {groupMoney ? <Badge tone="warning">Money</Badge> : null}
                    </div>
                    <span className="text-xs text-[var(--muted)]">
                      {group.length} pending{groupSelected > 0 ? ` · ${groupSelected} selected` : ''}
                    </span>
                  </div>
                  <Table density="compact" label={`${group[0]?.kindLabel ?? kind} waiting on you`}>
                    <THead>
                      <TR>
                        <TH><span className="sr-only">Select</span></TH>
                        <TH>Employee</TH>
                        <TH>Request</TH>
                        <TH>Reason</TH>
                        <TH>Raised</TH>
                        <TH><span className="sr-only">Actions</span></TH>
                      </TR>
                    </THead>
                    <TBody>
                      {group.map((item) => (
                        <TR key={item.id}>
                          <TD>
                            <input
                              type="checkbox"
                              aria-label={`Select ${who(item)}'s ${item.kindName}`}
                              checked={Boolean(selected[item.id])}
                              disabled={!item.canDecide}
                              onChange={(event) => toggle(item.id, event.target.checked)}
                            />
                          </TD>
                          <TD>
                            <span className="text-sm">{who(item)}</span>
                            {item.employeeCode ? (
                              <span className="mono block text-xs text-[var(--muted)]">{item.employeeCode}</span>
                            ) : null}
                          </TD>
                          <TD className="text-sm">
                            <span>{requestSummary(item)}</span>
                            {item.affectsPay ? (
                              <Badge tone="warning" className="ml-2">Money</Badge>
                            ) : null}
                            {item.cannotDecideReason ? (
                              <span className="block text-xs text-[var(--muted)]">{item.cannotDecideReason}</span>
                            ) : null}
                          </TD>
                          <TD className="text-xs text-[var(--muted)]">{item.reason ?? '—'}</TD>
                          <TD className="text-xs whitespace-nowrap">
                            {item.requestedAt ? formatDateTime(item.requestedAt) : '—'}
                          </TD>
                          <TD>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                size="sm"
                                disabled={!item.canDecide}
                                disabledReason={item.cannotDecideReason ?? undefined}
                                onClick={() => askApprove([item])}
                              >
                                Approve
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={!item.canDecide}
                                disabledReason={item.cannotDecideReason ?? undefined}
                                onClick={() => { mintAttemptKey(); setRejectReason(''); setRejecting([item]); }}
                              >
                                Reject
                              </Button>
                            </div>
                          </TD>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                </section>
              );
            })}
          </div>
        )}
      </Card>

      {recentlyDecided.length > 0 ? (
        <Card title="Your recent decisions" subtitle="What you decided in the last seven days, and why">
          <Table density="compact" label="Your recent decisions">
            <THead>
              <TR>
                <TH>Employee</TH>
                <TH>Request</TH>
                <TH>Decision</TH>
                <TH>Reason given</TH>
                <TH>When</TH>
              </TR>
            </THead>
            <TBody>
              {recentlyDecided.map((item) => (
                <TR key={`${item.kind}-${item.id}`}>
                  <TD className="text-sm">{who(item)}</TD>
                  <TD className="text-sm">{item.kindLabel}</TD>
                  <TD>
                    <Badge tone={item.decision === 'APPROVE' ? 'success' : 'danger'}>
                      {item.decision === 'APPROVE' ? 'Approved' : 'Rejected'}
                    </Badge>
                  </TD>
                  <TD className="text-xs text-[var(--muted)]">{item.note ?? '—'}</TD>
                  <TD className="text-xs whitespace-nowrap">
                    {item.decidedAt ? formatDateTime(item.decidedAt) : '—'}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      ) : null}

      {preferences.length > 0 ? (
        <Card
          title="What you are told"
          subtitle="Each kind of message can be switched off, sent on another channel, or held for the daily slot."
        >
          <Table density="compact" label="Your notification preferences">
            <THead>
              <TR>
                <TH><span className="sr-only">Tell me</span></TH>
                <TH>Message</TH>
                <TH>Channel</TH>
                <TH>When</TH>
              </TR>
            </THead>
            <TBody>
              {preferences.map((preference) => (
                <TR key={preference.category}>
                  <TD>
                    <input
                      type="checkbox"
                      aria-label={`Tell me about ${preference.label.toLowerCase()}`}
                      checked={preference.enabled}
                      disabled={preferenceBusy === preference.category}
                      onChange={(event) =>
                        void savePreference(preference.category, { enabled: event.target.checked })
                      }
                    />
                  </TD>
                  <TD>
                    <span className="text-sm">{preference.label}</span>
                    <span className="block text-xs text-[var(--muted)]">{preference.description}</span>
                  </TD>
                  <TD>
                    <Select
                      aria-label={`Channel for ${preference.label}`}
                      className="min-w-[9rem]"
                      value={preference.channel}
                      disabled={!preference.enabled || preferenceBusy === preference.category}
                      onChange={(event) =>
                        void savePreference(preference.category, { channel: event.target.value })
                      }
                      options={[
                        { value: 'EMAIL', label: 'Email' },
                        { value: 'WHATSAPP', label: 'WhatsApp' },
                        { value: 'SMS', label: 'SMS' },
                      ]}
                    />
                  </TD>
                  <TD>
                    <Select
                      aria-label={`When for ${preference.label}`}
                      className="min-w-[11rem]"
                      value={preference.when}
                      disabled={!preference.enabled || preferenceBusy === preference.category}
                      onChange={(event) =>
                        void savePreference(preference.category, { when: event.target.value })
                      }
                      options={[
                        { value: 'IMMEDIATELY', label: 'As soon as it happens' },
                        { value: 'DAILY', label: 'Once a day (9:00 am IST)' },
                      ]}
                    />
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      ) : null}

      <Modal
        open={rejecting !== null}
        title={rejecting && rejecting.length > 1 ? `Reject ${rejecting.length} requests` : 'Reject request'}
        onClose={() => { setRejecting(null); setRejectReason(''); }}
        footer={
          <>
            <Button variant="secondary" onClick={() => { setRejecting(null); setRejectReason(''); }}>Cancel</Button>
            <Button variant="danger" loading={rejectBusy} disabled={!rejectReason.trim()} onClick={() => void reject()}>
              Reject {rejecting && rejecting.length > 1 ? `${rejecting.length} requests` : 'request'}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-[var(--muted)]">
          A reason is required. The person who raised the request will see it, and it is kept with the decision.
        </p>
        <Field
          label="Reason for rejection"
          required
          value={rejectReason}
          maxLength={200}
          onChange={(event) => setRejectReason(event.target.value)}
          placeholder="Explain why this request is rejected"
        />
        <div className="flex flex-wrap gap-2">
          {SUGGESTED_REASONS.map((suggestion) => (
            <Button
              key={suggestion}
              size="sm"
              variant="ghost"
              onClick={() => setRejectReason(suggestion)}
            >
              {suggestion}
            </Button>
          ))}
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmOpen}
        title={`Approve ${approvingItems.length} request${approvingItems.length === 1 ? '' : 's'}?`}
        message={
          approvingMoney.length > 0
            ? `${approvingMoney.length} of them change what people are paid. You will be asked once more before anything is decided.`
            : 'Each request is decided on its own. Anything that cannot be decided is reported back with the reason.'
        }
        confirmLabel="Approve"
        loading={bulkBusy}
        onConfirm={confirmApprove}
        onCancel={() => { setApproving(null); setConfirmOpen(false); }}
      />

      <ConfirmDialog
        open={moneyConfirm}
        title="This changes what people are paid"
        message={`${approvingMoney.length} of the ${approvingItems.length} requests change what the payroll reads. The days are marked as paid, or an attendance day is corrected, and the payroll of that month uses it.`}
        confirmLabel="Approve and apply"
        confirmWord="APPROVE"
        loading={bulkBusy}
        onConfirm={() => {
          setMoneyConfirm(false);
          void runDecisions(approvingItems.map((item) => ({ kind: item.kind, id: item.id, decision: 'APPROVE' })));
        }}
        onCancel={() => { setMoneyConfirm(false); setApproving(null); }}
      />
    </div>
  );
}

/**
 * The select-all of one group.
 *
 * It shows the INDETERMINATE state when only some of the group is selected:
 * a checkbox that is neither on nor off, with no explanation, is a puzzle.
 */
function SelectAll({
  label,
  group,
  selected,
  onToggle,
}: {
  label: string;
  group: InboxItem[];
  selected: Record<string, boolean>;
  onToggle: (group: InboxItem[], checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const selectedCount = group.filter((item) => selected[item.id]).length;
  const all = group.length > 0 && selectedCount === group.length;
  const some = selectedCount > 0 && !all;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = some;
  }, [some]);
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label={`Select all ${label.toLowerCase()}`}
      checked={all}
      onChange={(event) => onToggle(group, event.target.checked)}
    />
  );
}
