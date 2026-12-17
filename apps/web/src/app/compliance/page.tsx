'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Modal } from '@/components/ui/Modal';
import { Field } from '@/components/ui/Field';
import { usePeriod } from '@/components/layout/PeriodContext';

type Item = {
  id: string;
  obligationType: string;
  stateCode: string | null;
  dueDate: string;
  amountDuePaise: string;
  status: string;
  differencePaise: string | null;
  lastFiling: { amountFiledPaise: string; reference: string | null; filingDate: string } | null;
};

function rupees(paise: string): string {
  const v = BigInt(paise);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const ru = a / 100n;
  const pa = a % 100n;
  return `${neg ? '-' : ''}${ru}.${pa.toString().padStart(2, '0')}`;
}

export default function CompliancePage() {
  const period = usePeriod();
  const [periodStr, setPeriodStr] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Item | null>(null);
  const [filingDate, setFilingDate] = useState('');
  const [reference, setReference] = useState('');
  const [amountFiled, setAmountFiled] = useState('');

  useEffect(() => {
    setPeriodStr(`${period.year}-${String(period.month).padStart(2, '0')}`);
  }, [period.year, period.month]);

  const load = async () => {
    if (!periodStr) return;
    setLoading(true); setError(null);
    try {
      const res: any = await api.get(`/v1/compliance/calendar?period=${periodStr}`);
      setItems(res?.items ?? []);
    } catch (e: any) { setError(e?.message ?? 'Failed'); }
    finally { setLoading(false); }
  };

  useEffect(() => { load(); }, [periodStr]);

  const submitFiling = async () => {
    if (!selected) return;
    try {
      await api.post(`/v1/compliance/items/${selected.id}/filings`, {
        filingDate,
        reference,
        amountFiledPaise: amountFiled,
      });
      setSelected(null);
      load();
    } catch (e: any) { setError(e?.message ?? 'Filing failed'); }
  };

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">Compliance calendar</h1>
      <p className="text-sm text-gray-500">File formats are unverified against the portals; this records what the operator declares.</p>
      {error && <ErrorBanner message={error} />}
      {loading ? <Skeleton className="h-12" /> : items.length === 0 ? (
        <EmptyState title="No obligations due" description="Run payroll for the period first." />
      ) : (
        <Card>
          <table className="table">
            <thead><tr><th>Obligation</th><th>State</th><th>Due</th><th>Due (₹)</th><th>Filed (₹)</th><th>Status</th><th>Diff (₹)</th><th></th></tr></thead>
            <tbody>
              {items.map((it) => (
                <tr key={it.id}>
                  <td>{it.obligationType}</td>
                  <td>{it.stateCode ?? '-'}</td>
                  <td>{it.dueDate}</td>
                  <td>{rupees(it.amountDuePaise)}</td>
                  <td>{it.lastFiling ? rupees(it.lastFiling.amountFiledPaise) : '-'}</td>
                  <td><Badge>{it.status}</Badge></td>
                  <td>{it.differencePaise ? rupees(it.differencePaise) : '-'}</td>
                  <td><Button onClick={() => { setSelected(it); setAmountFiled(it.amountDuePaise); setFilingDate(new Date().toISOString().slice(0,10)); setReference(''); }}>Record filing</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <Modal open={!!selected} title="Record filing" onClose={() => setSelected(null)}>
        <div className="space-y-3">
          <Field label="Filing date"><input className="w-full border rounded p-2" value={filingDate} onChange={(e) => setFilingDate(e.target.value)} /></Field>
          <Field label="Reference"><input className="w-full border rounded p-2" value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
          <Field label="Amount filed (paise)"><input className="w-full border rounded p-2" value={amountFiled} onChange={(e) => setAmountFiled(e.target.value)} /></Field>
          <div className="row justify-end">
            <Button onClick={() => setSelected(null)}>Cancel</Button>
            <Button variant="primary" onClick={submitFiling}>Save</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
