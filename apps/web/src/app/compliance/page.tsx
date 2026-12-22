'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { formatDate, rupees, monthLabel } from '@/lib/format';
import { paiseToRupeeInput, rupeesToPaise } from '@/lib/money';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { MoneyField } from '@/components/ui/MoneyField';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { usePeriod } from '@/components/layout/PeriodContext';
import { Alert } from '@/components/ui/Alert';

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

const SETTLED = ['FILED', 'FILED_WITH_DIFFERENCE', 'PAID'];

/** Whole days from today to a date (negative is overdue), in UTC. */
function daysUntil(date: string): number {
  const today = new Date();
  const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const target = new Date(`${date.slice(0, 10)}T00:00:00Z`).getTime();
  if (Number.isNaN(target)) return 0;
  return Math.round((target - todayUtc) / 86_400_000);
}

function dueText(date: string, status: string): string | null {
  if (SETTLED.includes(status)) return null;
  const days = daysUntil(date);
  if (days < 0) return `Overdue by ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'}`;
  if (days === 0) return 'Due today';
  if (days <= 7) return `Due in ${days} day${days === 1 ? '' : 's'}`;
  return null;
}

export default function CompliancePage() {
  const period = usePeriod();
  const periodStr = `${period.year}-${String(period.month).padStart(2, '0')}`;
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Item | null>(null);
  const [filingDate, setFilingDate] = useState('');
  const [reference, setReference] = useState('');
  const [amountFiled, setAmountFiled] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res: any = await api.get(`/v1/compliance/calendar?period=${periodStr}`);
      setItems(res?.items ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodStr]);

  // Overdue first, then whatever is due soonest: the calendar is a to-do
  // list, not a register.
  const sorted = useMemo(() => {
    const rank = (item: Item) =>
      SETTLED.includes(item.status) ? 2 : daysUntil(item.dueDate) < 0 ? 0 : 1;
    return [...items].sort((a, b) => rank(a) - rank(b) || a.dueDate.localeCompare(b.dueDate));
  }, [items]);

  const openFiling = (item: Item) => {
    setSelected(item);
    setAmountFiled(paiseToRupeeInput(item.amountDuePaise));
    setFilingDate(new Date().toISOString().slice(0, 10));
    setReference('');
    setFormError(null);
  };

  const submitFiling = async () => {
    if (!selected) return;
    const paise = rupeesToPaise(amountFiled);
    if (paise === null) {
      setFormError('Enter the amount in rupees, like 89000 or 89000.50.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      await api.post(`/v1/compliance/items/${selected.id}/filings`, {
        filingDate,
        reference,
        amountFiledPaise: paise,
      });
      setSelected(null);
      await load();
    } catch (e: any) {
      setFormError(e?.message ?? 'Filing failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Compliance calendar</h1>
        <p className="text-sm text-[var(--muted)]">
          {monthLabel(period.year, period.month)} · {period.financialYear}
        </p>
      </div>
      <Alert tone="info" title="File formats are unverified against the portals">
        This records what the operator declares. Validate each format before filing.
      </Alert>
      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}
      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 5 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No obligations due"
          description="The calendar is derived from a computed payroll run. Run payroll for this period first, then come back."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Link href="/payroll" className="btn btn-primary">Run payroll</Link>
              <Link href="/validation" className="btn btn-secondary">Pre-flight check</Link>
            </div>
          }
        />
      ) : (
        <Card flush>
          <Table>
            <THead>
              <TR>
                <TH>Obligation</TH>
                <TH>State</TH>
                <TH>Due</TH>
                <TH>Due (₹)</TH>
                <TH>Filed (₹)</TH>
                <TH>Reference</TH>
                <TH>Status</TH>
                <TH>Diff (₹)</TH>
                <TH><span className="sr-only">Actions</span></TH>
              </TR>
            </THead>
            <TBody>
              {sorted.map((it) => {
                const overdue = !SETTLED.includes(it.status) && daysUntil(it.dueDate) < 0;
                const relative = dueText(it.dueDate, it.status);
                return (
                  <TR key={it.id}>
                    <TD className="font-medium">{it.obligationType}</TD>
                    <TD>{it.stateCode ?? '—'}</TD>
                    <TD className="whitespace-nowrap">
                      {formatDate(it.dueDate)}
                      {relative ? (
                        <span className={`block text-xs ${overdue ? 'font-semibold text-[var(--danger)]' : 'text-[var(--warning)]'}`}>
                          {relative}
                        </span>
                      ) : null}
                    </TD>
                    <TD className="mono">{rupees(it.amountDuePaise)}</TD>
                    <TD className="mono">{it.lastFiling ? rupees(it.lastFiling.amountFiledPaise) : '—'}</TD>
                    <TD className="mono text-xs">{it.lastFiling?.reference ?? '—'}</TD>
                    <TD><StatusBadge status={overdue ? 'OVERDUE' : it.status} /></TD>
                    <TD className="mono">{it.differencePaise ? rupees(it.differencePaise) : '—'}</TD>
                    <TD><Button size="sm" onClick={() => openFiling(it)}>Record filing</Button></TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </Card>
      )}

      <Modal open={!!selected} title="Record filing" onClose={() => setSelected(null)}>
        <div className="space-y-3">
          {selected ? (
            <p className="text-sm text-[var(--muted)]">
              {selected.obligationType} for {formatDate(selected.dueDate)} · due {rupees(selected.amountDuePaise)}
            </p>
          ) : null}
          <Field label="Filing date" type="date" value={filingDate} onChange={(e) => setFilingDate(e.target.value)} />
          <Field label="Reference" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Challan / acknowledgement number" />
          <MoneyField
            id="amount-filed"
            label="Amount filed"
            value={amountFiled}
            onChange={setAmountFiled}
            hint="Rupees. The exact paise value is echoed below the field."
          />
          {formError ? <ErrorBanner message={formError} /> : null}
          <div className="row justify-end">
            <Button variant="secondary" onClick={() => setSelected(null)}>Cancel</Button>
            <Button loading={saving} onClick={() => void submitFiling()}>Save</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
