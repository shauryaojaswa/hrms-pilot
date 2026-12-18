'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/hooks/useToast';
import { api, ApiError } from '@/lib/api';

interface Template { id: string; name: string; }

interface Counts {
  created: Record<string, number>;
  skipped: Record<string, number>;
  refused: number;
  errors: Array<{ item: string; message: string; hint: string }>;
}

export default function OnboardingPage() {
  const toast = useToast();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<Counts | null>(null);

  const load = async () => {
    setLoading(true); setError(null); setForbidden(false);
    try {
      const t = await api.get<Template[]>('/v1/onboarding/templates');
      setTemplates(t);
      if (t.length && !selected) setSelected(t[0].id);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 403) setForbidden(true);
      else setError(reason instanceof Error ? reason.message : 'Failed to load');
    } finally { setLoading(false); }
  };

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    void (async () => {
      try {
        const d = await api.get<any>(`/v1/onboarding/templates/${selected}`);
        setDetail(d);
      } catch (e) {
        setDetail(null);
      }
    })();
  }, [selected]);

  const apply = async () => {
    if (!selected) return;
    setApplying(true); setResult(null);
    try {
      const r = await api.post<Counts>('/v1/onboarding/apply', { templateId: selected });
      setResult(r);
      toast.push('Template applied.', 'success');
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Apply failed', 'error');
    } finally { setApplying(false); }
  };

  if (loading) return <Skeleton className="h-40 w-full" />;
  if (forbidden) return <EmptyState title="Forbidden" description="You do not have access to onboarding." />;
  if (error) return <ErrorBanner message={error} />;

  const t = detail?.template ?? {};

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Onboarding</h1>
      {templates.length === 0 ? (
        <EmptyState title="No templates" description="No onboarding templates saved for this tenant." />
      ) : (
        <>
          <div className="flex gap-2 items-center">
            <select value={selected ?? ''} onChange={(e) => setSelected(e.target.value)} className="border rounded px-2 py-1">
              {templates.map((tpl) => <option key={tpl.id} value={tpl.id}>{tpl.name}</option>)}
            </select>
            <Button onClick={apply} disabled={applying || !selected}>{applying ? 'Applying...' : 'Apply template'}</Button>
          </div>

          {detail && (
            <div className="border rounded p-3 space-y-2">
              <div className="font-medium">{detail.name}</div>
              <StructuredTemplate template={t} />
            </div>
          )}

          {result && (
            <div className="border rounded p-3 space-y-2">
              <div className="font-medium">Reconciliation</div>
              <div className="text-sm">Refused: {result.refused}</div>
              <table className="text-sm w-full">
                <thead><tr><th>Entity</th><th>Created</th><th>Skipped</th></tr></thead>
                <tbody>
                  {Object.keys(result.created).map((k) => (
                    <tr key={k}><td>{k}</td><td>{result.created[k]}</td><td>{result.skipped[k]}</td></tr>
                  ))}
                </tbody>
              </table>
              {result.errors.length > 0 && (
                <div>
                  <div className="font-medium text-red-600">Row-level errors</div>
                  <ul className="text-sm list-disc pl-5">
                    {result.errors.map((e, i) => <li key={i}>{e.item}: {e.message} — {e.hint}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function StructuredTemplate({ template }: { template: any }) {
  const sections: Array<[string, any[]]> = [
    ['Legal entities', template.legalEntities],
    ['Work locations', template.workLocations],
    ['Departments', template.departments],
    ['Designations', template.designations],
    ['Salary structures', template.salaryStructures],
    ['Leave types', template.leaveTypes],
    ['Shifts', template.shifts],
    ['Holidays', template.holidays],
    ['Statutory registrations', template.statutoryRegistrations],
    ['Users', template.users],
  ];
  return (
    <div className="space-y-2 text-sm">
      {sections.map(([label, arr]) => (
        <div key={label}>
          <div className="font-medium">{label} ({Array.isArray(arr) ? arr.length : 0})</div>
          {Array.isArray(arr) && arr.length > 0 && (
            <ul className="pl-4 list-disc">
              {arr.map((it, i) => <li key={i}>{typeof it === 'object' ? (it.name ?? it.code ?? it.userId ?? JSON.stringify(it)) : String(it)}</li>)}
            </ul>
          )}
        </div>
      ))}
      {template.featureFlags && (
        <div>
          <div className="font-medium">Feature flags</div>
          <ul className="pl-4 list-disc">
            {Object.entries(template.featureFlags).map(([k, v]) => <li key={k}>{k}: {String(v)}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}