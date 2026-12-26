'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { FilterBar } from '@/components/ui/FilterBar';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { actionLabel } from '@/lib/audit-format';

type Entry = {
  id: string;
  action: string;
  actor: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  entity: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  recordedAt: string;
  prevHash: string | null;
  entryHash: string | null;
};

type VerifyResult = {
  ok: boolean;
  checked: number;
  firstBreak?: {
    id: string;
    reason: string;
    expectedPrevHash: string | null;
    actualPrevHash: string | null;
    expectedEntryHash: string;
    actualEntryHash: string | null;
  };
};

function shortId(value: string | null): string {
  if (!value) return '-';
  if (value.length <= 12) return value;
  return `${value.slice(0, 8)}…`;
}

function display(value: unknown): string {
  if (value === undefined) return '—';
  if (value === null) return 'null';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

interface Change { key: string; before: string; after: string; }

function changes(e: Entry): Change[] {
  const before = (e.before ?? {}) as Record<string, unknown>;
  const after = (e.after ?? {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out: Change[] = [];
  for (const key of keys) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    out.push({ key, before: display(before[key]), after: display(after[key]) });
  }
  return out;
}

/**
 * The one-line summary of an entry.
 *
 * A created or removed row used to print its whole payload as JSON - the
 * raw record, not what a human needs. It now reads as fields.
 */
function fields(value: unknown): string {
  if (value === null || value === undefined) return 'nothing';
  if (typeof value !== 'object') return String(value);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return 'nothing';
  return entries
    .map(([key, item]) => `${key}: ${item === null ? 'null' : item === undefined ? 'nothing' : typeof item === 'object' ? JSON.stringify(item) : String(item)}`)
    .join(', ');
}

function summary(e: Entry): string {
  const list = changes(e);
  if (list.length > 0) {
    return list.map((c) => `${c.key}: ${c.before} → ${c.after}`).join('; ');
  }
  if (e.after && !e.before) return `created: ${fields(e.after)}`;
  if (e.before && !e.after) return `removed: ${fields(e.before)}`;
  return '—';
}

export default function AuditPage() {
  const [entity, setEntity] = useState('');
  const [entityId, setEntityId] = useState('');
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const [items, setItems] = useState<Entry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verify, setVerify] = useState<VerifyResult | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // The API stores the actor's id. A name is only available to a caller who can
  // read the tenant's user list - so this is best-effort, and the id is the
  // fallback (never a reason to fail the page).
  const [actorNames, setActorNames] = useState<Record<string, string>>({});

  const buildQuery = (cursor?: string | null) => {
    const params = new URLSearchParams();
    if (entity.trim()) params.set('entity', entity.trim());
    if (entityId.trim()) params.set('entityId', entityId.trim());
    if (actor.trim()) params.set('actorId', actor.trim());
    if (action.trim()) params.set('action', action.trim());
    if (from.trim()) params.set('from', from.trim());
    if (to.trim()) params.set('to', to.trim());
    if (cursor) params.set('cursor', cursor);
    params.set('limit', '50');
    return `/v1/audit?${params.toString()}`;
  };

  // Out-of-order guard: an older slow /v1/audit response must NEVER overwrite
  // the result of a newer filter, clear, or page request. Every list fetch
  // increments the sequence; only the latest sequence may write state.
  const loadSeqRef = useRef(0);

  const fetchList = async (query: string, reset: boolean, cursor?: string | null) => {
    const seq = ++loadSeqRef.current;
    if (reset) { setLoading(true); setError(null); setItems([]); setNextCursor(null); }
    else setLoadingMore(true);
    try {
      const res: any = await api.get(query);
      if (seq !== loadSeqRef.current) return;
      const newItems = (res?.items ?? []) as Entry[];
      if (reset) setItems(newItems); else setItems((prev) => [...prev, ...newItems]);
      setNextCursor(res?.nextCursor ?? null);
    } catch (e: any) {
      if (seq !== loadSeqRef.current) return;
      setError(e?.message ?? 'Failed to load audit entries');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  const load = async (reset = true, cursor?: string | null) =>
    fetchList(buildQuery(cursor), reset, cursor);

  useEffect(() => {
    void load(true);
    api
      .get<{ userId: string; fullName: string }[]>('/v1/admin/users')
      .then((users) => setActorNames(Object.fromEntries(users.map((u) => [u.userId, u.fullName]))))
      .catch(() => {
        /* no user list: the short id is shown instead */
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyFilters = () => load(true);

  const clearFilters = () => {
    setEntity(''); setEntityId(''); setActor(''); setAction(''); setFrom(''); setTo('');
    // The state is still the old filters in this closure, so ask for the
    // unfiltered list directly instead of reading them back (through the same
    // sequence guard so an in-flight filtered request cannot overwrite it).
    void fetchList('/v1/audit?limit=50', true);
  };

  const runVerify = async () => {
    setVerifying(true);
    setError(null);
    try {
      const res: any = await api.get('/v1/audit/verify');
      setVerify(res as VerifyResult);
    } catch (e: any) {
      setError(e?.message ?? 'Verification failed');
    } finally {
      setVerifying(false);
    }
  };

  const toggleRow = (id: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const hasFilters = Boolean(entity || entityId || actor || action || from || to);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Audit trail</h1>
          <p className="text-sm text-[var(--muted)]">Every recorded change, in order, with a hash chain you can verify.</p>
        </div>
        <Button onClick={runVerify} loading={verifying}>Verify chain</Button>
      </div>

      {verify && (
        <Card>
          {verify.ok ? (
            <p className="text-sm text-[var(--success)]">Chain valid — {verify.checked} entries checked.</p>
          ) : (
            <div className="text-sm text-[var(--danger)]">
              <p>Chain broken at entry {verify.firstBreak?.id} ({verify.firstBreak?.reason}).</p>
              <p className="font-mono text-xs mt-1">expected: {verify.firstBreak?.expectedEntryHash}</p>
              <p className="font-mono text-xs">actual: {verify.firstBreak?.actualEntryHash}</p>
            </div>
          )}
        </Card>
      )}

      {error && <ErrorBanner message={error} onRetry={() => void load(true)} />}

      <Card>
        <FilterBar columns={3} actions={
          <>
            <Button variant="primary" onClick={applyFilters}>Apply filters</Button>
            <Button variant="secondary" onClick={clearFilters} disabled={!hasFilters}>Clear</Button>
          </>
        }>
          <Field label="Entity" value={entity} onChange={(e) => setEntity(e.target.value)} placeholder="e.g. employee" />
          <Field label="Entity id" value={entityId} onChange={(e) => setEntityId(e.target.value)} placeholder="uuid" />
          <Field label="Actor id" value={actor} onChange={(e) => setActor(e.target.value)} placeholder="user uuid" hint="The id shown in the Who column." />
          <Field label="Action" value={action} onChange={(e) => setAction(e.target.value)} placeholder="e.g. salary.updated" />
          <Field label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <Field label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </FilterBar>
      </Card>

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No audit entries"
          description={hasFilters
            ? 'No entries match the current filters. Widen them, or clear them to see everything.'
            : 'Nothing has been recorded yet. Changes to employees, payroll and settings appear here as they happen.'}
          action={hasFilters ? <Button variant="secondary" size="sm" onClick={clearFilters}>Clear filters</Button> : undefined}
        />
      ) : (
        <Card flush>
          <Table>
            <THead>
              <TR>
                <TH>When</TH>
                <TH>Who</TH>
                <TH>Action</TH>
                <TH>Entity</TH>
                <TH>Summary</TH>
                <TH><span className="sr-only">Changes</span></TH>
              </TR>
            </THead>
            <TBody>
              {items.map((e) => {
                const open = expanded.has(e.id);
                const list = changes(e);
                return (
                  <FragmentRow
                    key={e.id}
                    entry={e}
                    open={open}
                    changes={list}
                    actorName={e.actor ? actorNames[e.actor] : undefined}
                    onToggle={() => toggleRow(e.id)}
                  />
                );
              })}
            </TBody>
          </Table>
          {nextCursor && (
            <div className="p-2">
              <Button onClick={() => load(false, nextCursor)} disabled={loadingMore}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

function FragmentRow({ entry, open, changes: list, actorName, onToggle }: {
  entry: Entry;
  open: boolean;
  changes: Change[];
  actorName?: string;
  onToggle: () => void;
}) {
  return (
    <>
      <TR>
        <TD className="whitespace-nowrap text-xs">{formatDateTime(entry.recordedAt)}</TD>
        <TD className="text-xs" title={entry.actor ?? ''}>
          {entry.actorName ?? actorName ?? entry.actorEmail ?? shortId(entry.actor)}
          {(entry.actorName ?? actorName) ? (
            <span className="block text-[var(--muted)]">{entry.actorEmail ?? shortId(entry.actor)}</span>
          ) : null}
        </TD>
        <TD>
          <span title={entry.action}>
            <Badge>{actionLabel(entry.action)}</Badge>
          </span>
        </TD>
        <TD className="text-xs">{entry.entity}{entry.entityId ? `:${shortId(entry.entityId)}` : ''}</TD>
        <TD className="max-w-md truncate text-xs" title={summary(entry)}>{summary(entry)}</TD>
        <TD>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} the changes for ${entry.action}`}
            onClick={onToggle}
          >
            {open ? 'Hide' : 'Show'}
          </Button>
        </TD>
      </TR>
      {open ? (
        <tr>
          <td colSpan={6} className="bg-[var(--background)]">
            {list.length === 0 ? (
              <p className="text-xs text-[var(--muted)]">No field-level difference was recorded for this entry.</p>
            ) : (
              <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr><th>Field</th><th>Before</th><th>After</th></tr>
                </thead>
                <tbody>
                  {list.map((change) => (
                    <tr key={change.key}>
                      <td className="mono text-xs">{change.key}</td>
                      <td className="text-xs text-[var(--muted)]">{change.before}</td>
                      <td className="text-xs">{change.after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
            <p className="mt-2 text-xs text-[var(--muted)]">
              Entry hash {shortId(entry.entryHash)} · previous {shortId(entry.prevHash)}
            </p>
          </td>
        </tr>
      ) : null}
    </>
  );
}
