'use client';

/**
 * Per-company automatic employee-code rule.
 *
 * A company may let the system mint employee codes from a pattern such as
 * `EMP-{SEQ:4}` -> `EMP-0001`. The rule is off by default, explicit codes
 * are never overwritten, and the pattern is validated on the server.
 */
import { useCallback, useEffect, useState } from 'react';
import { api, API_BASE, AUTH_MODE, authHeaders } from '@/lib/api';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';

interface PolicyView {
  enabled: boolean;
  pattern: string;
  nextSequence: number;
  applyToManualCreate: boolean;
  applyToImport: boolean;
  validFrom: string | null;
  previewExample: string;
}

const PATTERN_RE = /^([A-Za-z0-9._/-]*)\{SEQ:([1-9]\d?)\}([A-Za-z0-9._/-]*)$/;

function clientPreview(pattern: string, seq: number): string {
  const match = PATTERN_RE.exec(pattern);
  if (!match) return '—';
  const width = Number(match[2]);
  if (!Number.isInteger(width) || width < 1 || width > 10) return '—';
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return '—';
  return `${match[1]}${String(seq).padStart(width, '0')}${match[3]}`;
}

export default function EmployeeCodePolicySetupPage() {
  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [pattern, setPattern] = useState('EMP-{SEQ:4}');
  const [nextSequence, setNextSequence] = useState(1);
  const [applyToManualCreate, setApplyToManualCreate] = useState(true);
  const [applyToImport, setApplyToImport] = useState(false);
  const [previewExample, setPreviewExample] = useState('EMP-0001');
  const [validFrom, setValidFrom] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await api.get<PolicyView>('/v1/employee-code-policy');
      setEnabled(res.enabled);
      setPattern(res.pattern);
      setNextSequence(res.nextSequence);
      setApplyToManualCreate(res.applyToManualCreate);
      setApplyToImport(res.applyToImport);
      setPreviewExample(res.previewExample);
      setValidFrom(res.validFrom);
      setSaved(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load employee code policy');
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    setLoaded(false);
    void load();
  }, [load]);

  const markEdited = () => setSaved(false);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const headers = new Headers({ 'content-type': 'application/json' });
      authHeaders(headers);
      const res = await fetch(`${API_BASE}/v1/employee-code-policy`, {
        method: 'PUT',
        headers,
        credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
        body: JSON.stringify({
          enabled,
          pattern,
          nextSequence,
          applyToManualCreate,
          applyToImport,
        }),
      });
      const text = await res.text();
      const body = text.length > 0 ? (JSON.parse(text) as PolicyView | { message?: string }) : null;
      if (!res.ok) {
        const msg = (body as { message?: string } | null)?.message ?? `request failed (${res.status})`;
        throw new Error(msg);
      }
      const view = body as PolicyView;
      setEnabled(view.enabled);
      setPattern(view.pattern);
      setNextSequence(view.nextSequence);
      setApplyToManualCreate(view.applyToManualCreate);
      setApplyToImport(view.applyToImport);
      setPreviewExample(view.previewExample);
      setValidFrom(view.validFrom);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save employee code policy');
    } finally {
      setBusy(false);
    }
  }

  const shownPreview = clientPreview(pattern, nextSequence);
  const previewText = shownPreview === '—' ? previewExample : shownPreview;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employee code rule"
        subtitle="Codes are generated per company only when enabled. Explicit employee codes are never changed. Pattern uses {SEQ:n} (for example EMP-{SEQ:4} -> EMP-0001)."
      />
      {error ? <ErrorBanner message={error} /> : null}
      {saved ? <p role="status" className="text-sm text-[var(--success-text)]">Employee code policy saved</p> : null}

      <Card title="Employee code policy">
        {!loaded ? (
          <div className="space-y-2" aria-label="Loading employee code policy">
            <Skeleton className="h-5 w-56" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : (
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                aria-label="Enable automatic employee codes"
                checked={enabled}
                onChange={(e) => {
                  setEnabled(e.target.checked);
                  markEdited();
                }}
              />
              <span>Enable automatic employee codes</span>
            </label>

            <Field
              label="Code pattern"
              value={pattern}
              onChange={(e) => {
                setPattern(e.target.value);
                markEdited();
              }}
              aria-label="Code pattern"
            />

            <p aria-label="Code preview example" className="text-sm text-[var(--muted)]">
              Example next code: {previewText}
            </p>

            <Field
              label="Starting next sequence"
              type="number"
              min={1}
              value={nextSequence}
              onChange={(e) => {
                const n = Number(e.target.value);
                setNextSequence(Number.isFinite(n) && n >= 1 ? n : nextSequence);
                markEdited();
              }}
              aria-label="Starting next sequence"
            />

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                aria-label="Apply to manual employee form"
                checked={applyToManualCreate}
                onChange={(e) => {
                  setApplyToManualCreate(e.target.checked);
                  markEdited();
                }}
              />
              <span>Apply to manual employee form</span>
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                aria-label="Apply to Excel employee import"
                checked={applyToImport}
                onChange={(e) => {
                  setApplyToImport(e.target.checked);
                  markEdited();
                }}
              />
              <span>Apply to Excel employee import</span>
            </label>

            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" loading={busy} onClick={() => void save()}>
                Save employee code policy
              </Button>
              <Button variant="secondary" onClick={() => void load()} disabled={busy}>
                Reload policy
              </Button>
            </div>

            <p className="text-xs text-[var(--muted)]">
              Defaults are off: until enabled, employee codes must be supplied explicitly and are never
              overwritten. Enabling the rule only mints codes for new records that arrive without one.
            </p>
          </div>
        )}
      </Card>
    </div>
  );
}
