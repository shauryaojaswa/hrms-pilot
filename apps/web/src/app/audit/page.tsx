'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';

type Entry = {
  id: string;
  action: string;
  actor: string | null;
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

function summary(e: Entry): string {
  const before = e.before as Record<string, unknown> | null;
  const after = e.after as Record<string, unknown> | null;
  if (before && after) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const changes: string[] = [];
    for (const k of keys) {
      const b = before[k];
      const a = after[k];
      if (JSON.stringify(b) !== JSON.stringify(a)) {
        changes.push(`${k}: ${JSON.stringify(b)} → ${JSON.stringify(a)}`);
      }
    }
    if (changes.length > 0) return changes.join('; ');
  }
  if (after && !before) return `created: ${JSON.stringify(after)}`;
  if (before && !after) return `removed: ${JSON.stringify(before)}`;
  return '-';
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

  const load = async (reset = true, cursor?: string | null) => {
    if (reset) { setLoading(true); setError(null); setItems([]); setNextCursor(null); }
    else setLoadingMore(true);
    try {
      const res: any = await api.get(buildQuery(cursor));
      const newItems = (res?.items ?? []) as Entry[];
      if (reset) setItems(newItems); else setItems((prev) => [...prev, ...newItems]);
      setNextCursor(res?.nextCursor ?? null);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load audit entries');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  useEffect(() => { load(true); /* initial */ }, []);

  const applyFilters = () => load(true);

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

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Audit trail</h1>
        <Button onClick={runVerify} disabled={verifying}>
          {verifying ? 'Verifying…' : 'Verify chain'}
        </Button>
      </div>

      {verify && (
        <Card>
          {verify.ok ? (
            <p className="text-sm text-green-700">Chain valid — {verify.checked} entries checked.</p>
          ) : (
            <div className="text-sm text-red-700">
              <p>Chain broken at entry {verify.firstBreak?.id} ({verify.firstBreak?.reason}).</p>
              <p className="font-mono text-xs mt-1">expected: {verify.firstBreak?.expectedEntryHash}</p>
              <p className="font-mono text-xs">actual: {verify.firstBreak?.actualEntryHash}</p>
            </div>
          )}
        </Card>
      )}

      {error && <ErrorBanner message={error} />}

      <Card>
        <div className="grid grid-cols-2 md:grid-cols-6 gap-2 p-2">
          <Field label="Entity"><input className="w-full border rounded p-2" value={entity} onChange={(e) => setEntity(e.target.value)} placeholder="e.g. employee" /></Field>
          <Field label="Entity id"><input className="w-full border rounded p-2" value={entityId} onChange={(e) => setEntityId(e.target.value)} /></Field>
          <Field label="Actor id"><input className="w-full border rounded p-2" value={actor} onChange={(e) => setActor(e.target.value)} /></Field>
          <Field label="Action"><input className="w-full border rounded p-2" value={action} onChange={(e) => setAction(e.target.value)} /></Field>
          <Field label="From"><input type="date" className="w-full border rounded p-2" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><input type="date" className="w-full border rounded p-2" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        </div>
        <div className="p-2">
          <Button variant="primary" onClick={applyFilters}>Apply filters</Button>
        </div>
      </Card>

      {loading ? <Skeleton className="h-12" /> : items.length === 0 ? (
        <EmptyState title="No audit entries" description="No entries match the current filters." />
      ) : (
        <Card>
          <table className="table">
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Entity</th><th>Summary</th></tr></thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id}>
                  <td className="text-xs">{new Date(e.recordedAt).toLocaleString()}</td>
                  <td className="text-xs font-mono" title={e.actor ?? ''}>{shortId(e.actor)}</td>
                  <td><Badge>{e.action}</Badge></td>
                  <td className="text-xs">{e.entity}{e.entityId ? `:${shortId(e.entityId)}` : ''}</td>
                  <td className="text-xs">{summary(e)}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
