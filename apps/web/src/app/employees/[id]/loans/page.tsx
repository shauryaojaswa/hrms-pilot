'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { api, ApiError } from '@/lib/api';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { PageHeader } from '../../_components/ui';

type LoanRow = Record<string, unknown>;

export default function LoansPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const [loans, setLoans] = useState<LoanRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    principalPaise: '',
    interestRateBps: '1200',
    instalmentCount: '12',
    firstDeductionMonth: '',
  });

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<any>(`/v1/employees/${id}/loans`);
      const items = Array.isArray(data) ? data : (data?.items ?? data?.loans ?? []);
      setLoans(Array.isArray(items) ? items : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load loans');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (id) void load(); }, [id]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await api.post(`/v1/employees/${id}/loans`, {
        principalPaise: form.principalPaise,
        interestRateBps: Number(form.interestRateBps),
        instalmentCount: Number(form.instalmentCount),
        firstDeductionMonth: form.firstDeductionMonth,
      });
      setForm({ principalPaise: '', interestRateBps: '1200', instalmentCount: '12', firstDeductionMonth: '' });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the loan.');
    } finally {
      setSaving(false);
    }
  };

  const rows = loans ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Loans & advances"
        subtitle="Loans recorded for this employee"
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: 'Employee', href: `/employees/${id}` },
          { label: 'Loans' },
        ]}
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <Card title="Record a loan" subtitle="Principal is stored in paise (the smallest rupee unit).">
        <form onSubmit={submit} className="grid gap-3 md:grid-cols-2">
          <Field
            label="Principal (paise)"
            value={form.principalPaise}
            onChange={(e) => setForm({ ...form, principalPaise: e.target.value })}
            hint="Example: 1000000 paise = ₹10,000.00"
            placeholder="1000000"
          />
          <Field
            label="Interest rate (basis points)"
            value={form.interestRateBps}
            onChange={(e) => setForm({ ...form, interestRateBps: e.target.value })}
            hint="1200 bps = 12% per year."
            placeholder="1200"
          />
          <Field
            label="Instalments"
            value={form.instalmentCount}
            onChange={(e) => setForm({ ...form, instalmentCount: e.target.value })}
            placeholder="12"
          />
          <Field
            label="First deduction month"
            type="month"
            value={form.firstDeductionMonth}
            onChange={(e) => setForm({ ...form, firstDeductionMonth: e.target.value })}
            hint="YYYY-MM"
          />
          <div className="md:col-span-2">
            <Button type="submit" loading={saving}>Record loan</Button>
          </div>
        </form>
      </Card>

      <Card title="Loans" subtitle="Existing loan records">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : rows.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">No loans recorded for this employee.</p>
        ) : (
          <Table>
            <THead>
              <TR>
                <TH>ID</TH>
                <TH>Principal (paise)</TH>
                <TH>Rate (bps)</TH>
                <TH>Instalments</TH>
                <TH>First deduction</TH>
                <TH>Status</TH>
              </TR>
            </THead>
            <TBody>
              {rows.map((loan, index) => {
                const r = loan as Record<string, unknown>;
                return (
                  <TR key={String(r.id ?? index)}>
                    <TD className="mono text-xs">{String(r.id ?? '—').slice(0, 8)}{r.id ? '…' : ''}</TD>
                    <TD className="mono text-xs">{String(r.principalPaise ?? r.principal_paise ?? '—')}</TD>
                    <TD className="mono text-xs">{String(r.interestRateBps ?? r.interest_rate_bps ?? '—')}</TD>
                    <TD className="mono text-xs">{String(r.instalmentCount ?? r.instalment_count ?? '—')}</TD>
                    <TD className="text-xs">{String(r.firstDeductionMonth ?? r.first_deduction_month ?? '—')}</TD>
                    <TD className="text-xs">{String(r.status ?? '—')}</TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        )}
      </Card>
    </div>
  );
}
