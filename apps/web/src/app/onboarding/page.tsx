'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { api, ApiError } from '@/lib/api';

interface Template { id: string; name: string; }

interface Counts {
  created: Record<string, number>;
  skipped: Record<string, number>;
  refused: number;
  errors: Array<{ item: string; message: string; hint: string }>;
}

const SECTIONS: Array<[string, string]> = [
  ['legalEntities', 'Legal entities'],
  ['workLocations', 'Work locations'],
  ['departments', 'Departments'],
  ['designations', 'Designations'],
  ['salaryStructures', 'Salary structures'],
  ['leaveTypes', 'Leave types'],
  ['shifts', 'Shifts'],
  ['holidays', 'Holidays'],
  ['statutoryRegistrations', 'Statutory registrations'],
  ['users', 'Users'],
];

function countItems(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/**
 * How an item in a template reads to a person.
 *
 * The preview used to fall back to JSON.stringify for anything without a
 * name - so a statutory registration read as
 * {"type":"PF","number":"PF123","entityName":"Missing Entity"}. That is the
 * payload, not the thing: an administrator reviewing a template before it
 * touches the tenant needs to see WHICH entity and WHICH registration, and
 * the raw JSON is what the master prompt calls a human-facing raw payload.
 */
function itemLabel(section: string, item: any): string {
  if (item === null || typeof item !== 'object') return String(item);
  if (section === 'statutoryRegistrations') {
    const who = item.entityName ?? 'an unknown legal entity';
    const kind = item.type ? ` ${item.type}` : '';
    const number = item.number ? ` (${item.number})` : '';
    return `${who}${kind}${number}`;
  }
  if (section === 'workLocations') {
    const entity = item.entityName ? `, ${item.entityName}` : '';
    const state = item.stateCode ? `, ${item.stateCode}` : '';
    return `${item.name ?? 'Unnamed location'}${entity}${state}`;
  }
  if (section === 'leaveTypes') {
    const code = item.code ? ` (${item.code})` : '';
    const quota = item.annualQuota !== undefined ? `, ${item.annualQuota} days a year` : '';
    return `${item.name ?? 'Unnamed leave type'}${code}${quota}`;
  }
  if (section === 'users') {
    return `${item.fullName ?? item.email ?? item.userId ?? 'Unnamed user'}`;
  }
  if (section === 'legalEntities') {
    return `${item.name ?? 'Unnamed legal entity'}`;
  }
  return item.name ?? item.code ?? item.userId ?? 'Item';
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
    setResult(null);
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
  const previewErrors: Array<{ item?: string; message?: string; hint?: string; row?: unknown }> =
    Array.isArray(detail?.errors) ? detail.errors : Array.isArray(detail?.rowErrors) ? detail.rowErrors : [];
  const totalItems = SECTIONS.reduce((n, [key]) => n + countItems(t[key]), 0) + (t.featureFlags && typeof t.featureFlags === 'object' ? Object.keys(t.featureFlags).length : 0);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Onboarding</h1>
        <p className="text-sm text-[var(--muted)]">Apply a saved template to set up this tenant. Review the preview before applying.</p>
      </div>

      {templates.length === 0 ? (
        <EmptyState title="No templates" description="No onboarding templates saved for this tenant." />
      ) : (
        <>
          <Card title="Choose a template" subtitle="Select a template, review what it contains, then apply it.">
            <div className="flex flex-wrap items-end gap-2">
              <label className="block">
                <span className="label">Template</span>
                <select value={selected ?? ''} onChange={(e) => setSelected(e.target.value)} className="input">
                  {templates.map((tpl) => <option key={tpl.id} value={tpl.id}>{tpl.name}</option>)}
                </select>
              </label>
              <Button onClick={apply} disabled={applying || !selected} loading={applying}>
                Apply template
              </Button>
            </div>
            <p className="mt-2 text-xs text-[var(--muted)]">Applying creates missing records and skips existing ones. Nothing is applied until you click “Apply template”.</p>
          </Card>

          {detail && (
            <Card title="Preview before apply" subtitle={`Template: ${detail.name ?? 'Selected template'}. The counts below are items in the template (not a prediction of created records).`}>
              <div className="mb-3 grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg border border-[var(--border)] p-3">
                  <div className="text-xs text-[var(--muted)]">Template items</div>
                  <div className="text-lg font-semibold tabular-nums">{totalItems}</div>
                </div>
                <div className="rounded-lg border border-[var(--border)] p-3">
                  <div className="text-xs text-[var(--muted)]">Sections with items</div>
                  <div className="text-lg font-semibold tabular-nums">{SECTIONS.filter(([key]) => countItems(t[key]) > 0).length + (t.featureFlags && typeof t.featureFlags === 'object' && Object.keys(t.featureFlags).length > 0 ? 1 : 0)}</div>
                </div>
                <div className="rounded-lg border border-[var(--border)] p-3">
                  <div className="text-xs text-[var(--muted)]">Row errors from API</div>
                  <div className="text-lg font-semibold tabular-nums">{previewErrors.length}</div>
                </div>
              </div>

              <Table>
                <THead>
                  <TR>
                    <TH>Section</TH>
                    <TH className="text-right">Items in template</TH>
                    <TH>What will be attempted</TH>
                  </TR>
                </THead>
                <TBody>
                  {SECTIONS.map(([key, label]) => {
                    const count = countItems(t[key]);
                    return (
                      <TR key={key}>
                        <TD className="font-medium">{label}</TD>
                        <TD className="text-right tabular-nums">{count}</TD>
                        <TD className="text-xs text-[var(--muted)]">{count === 0 ? 'No items in this template section.' : `Apply will attempt ${count} item(s); existing records may be skipped.`}</TD>
                      </TR>
                    );
                  })}
                  <TR>
                    <TD className="font-medium">Feature flags</TD>
                    <TD className="text-right tabular-nums">{t.featureFlags && typeof t.featureFlags === 'object' ? Object.keys(t.featureFlags).length : 0}</TD>
                    <TD className="text-xs text-[var(--muted)]">{t.featureFlags && typeof t.featureFlags === 'object' && Object.keys(t.featureFlags).length > 0 ? 'Flags will be applied as provided by the template.' : 'No feature flags in this template.'}</TD>
                  </TR>
                </TBody>
              </Table>

              <div className="mt-4 space-y-2">
                {SECTIONS.map(([key, label]) => {
                  const arr = t[key];
                  if (!Array.isArray(arr) || arr.length === 0) return null;
                  return (
                    // OPEN by default: the preview is the point of this screen,
                    // and a list a person has to click open one section at a
                    // time is not a review.
                    <details key={key} open className="rounded-lg border border-[var(--border)] p-3">
                      <summary className="cursor-pointer text-sm font-medium">{label} ({arr.length})</summary>
                      <ul className="mt-2 list-disc pl-5 text-xs text-[var(--muted)]">
                        {arr.map((it: any, i: number) => (
                          <li key={i}>{itemLabel(key, it)}</li>
                        ))}
                      </ul>
                    </details>
                  );
                })}
                {t.featureFlags && typeof t.featureFlags === 'object' && Object.keys(t.featureFlags).length > 0 ? (
                  <details className="rounded-lg border border-[var(--border)] p-3">
                    <summary className="cursor-pointer text-sm font-medium">Feature flags ({Object.keys(t.featureFlags).length})</summary>
                    <ul className="mt-2 list-disc pl-5 text-xs text-[var(--muted)]">
                      {Object.entries(t.featureFlags).map(([k, v]) => <li key={k}>{k}: {String(v)}</li>)}
                    </ul>
                  </details>
                ) : null}
              </div>

              {previewErrors.length > 0 ? (
                <div className="mt-4 rounded-lg border border-[var(--danger)] bg-[var(--surface)] p-3">
                  <div className="font-medium text-[var(--danger)]">Row errors from API</div>
                  <ul className="mt-2 list-disc pl-5 text-sm">
                    {previewErrors.map((e: any, i: number) => (
                      <li key={i}>{e.item ?? `Row ${i + 1}`}: {e.message ?? 'Error'}{e.hint ? ` — ${e.hint}` : ''}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </Card>
          )}

          {result && (
            <Card title="Apply result" subtitle="Actual outcome reported by the API after applying the template.">
              <div className="mb-3 text-sm">Refused: <span className="tabular-nums font-medium">{result.refused}</span></div>
              <Table>
                <THead><TR><TH>Entity</TH><TH className="text-right">Created</TH><TH className="text-right">Skipped</TH></TR></THead>
                <TBody>
                  {Object.keys(result.created ?? {}).map((k) => (
                    <TR key={k}><TD>{k}</TD><TD className="text-right tabular-nums">{result.created[k]}</TD><TD className="text-right tabular-nums">{result.skipped?.[k] ?? 0}</TD></TR>
                  ))}
                </TBody>
              </Table>
              {result.errors?.length > 0 && (
                <div className="mt-4">
                  <div className="font-medium text-[var(--danger)]">Row-level errors</div>
                  <ul className="mt-2 list-disc pl-5 text-sm">
                    {result.errors.map((e, i) => <li key={i}>{e.item}: {e.message} — {e.hint}</li>)}
                  </ul>
                </div>
              )}
            </Card>
          )}
        </>
      )}
    </div>
  );
}
