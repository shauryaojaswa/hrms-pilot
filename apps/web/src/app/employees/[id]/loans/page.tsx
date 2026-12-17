'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { PageHeader } from '../../_components/ui';

export default function LoansPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const [loans, setLoans] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ principalPaise: '', interestRateBps: '1200', instalmentCount: '12', firstDeductionMonth: '' });

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<any>(`/v1/employees/${id}/loans`);
      setLoans(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load loans');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (id) load(); }, [id]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post(`/v1/employees/${id}/loans`, {
        principalPaise: form.principalPaise,
        interestRateBps: Number(form.interestRateBps),
        instalmentCount: Number(form.instalmentCount),
        firstDeductionMonth: form.firstDeductionMonth,
      });
      setForm({ principalPaise: '', interestRateBps: '1200', instalmentCount: '12', firstDeductionMonth: '' });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Create failed');
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Loans & advances" subtitle="Employee loans" backHref={`/employees/${id}`} backLabel="Employee" />
      {loading && <p>Loading…</p>}
      {error && <p className="text-red-600">{error}</p>}
      {!loading && (
        <>
          <form onSubmit={submit} className="card space-y-2 p-4">
            <input placeholder="principal paise" value={form.principalPaise} onChange={(e) => setForm({ ...form, principalPaise: e.target.value })} />
            <input placeholder="rate bps" value={form.interestRateBps} onChange={(e) => setForm({ ...form, interestRateBps: e.target.value })} />
            <input placeholder="instalments" value={form.instalmentCount} onChange={(e) => setForm({ ...form, instalmentCount: e.target.value })} />
            <input placeholder="first month YYYY-MM" value={form.firstDeductionMonth} onChange={(e) => setForm({ ...form, firstDeductionMonth: e.target.value })} />
            <button type="submit">Take loan</button>
          </form>
          <pre className="text-xs">{JSON.stringify(loans, null, 2)}</pre>
        </>
      )}
    </div>
  );
}