'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { rupees, paiseToBigInt, monthLabel } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Table } from '@/components/ui/Table';

type RunOption = { runId: string; status: string; periodYear?: number; periodMonth?: number };

type Diff = {
  id: string;
  employeeCode: string;
  componentCode: string;
  ourPaise: string;
  theirPaise: string;
  differencePaise: string;
  classification: string | null;
  resolutionNote: string | null;
};

export default function ReconciliationPage() {
  const [runId, setRunId] = useState('');
  const [runs, setRuns] = useState<RunOption[]>([]);
  const [fileName, setFileName] = useState('incumbent.csv');
  const [csv, setCsv] = useState('');
  const [importId, setImportId] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Diff[]>([]);
  // Whether a compare has actually been run for the current import. Before
  // it has, an empty table is "nothing asked yet", NOT "no differences" -
  // claiming agreement before comparing is the one thing a reconciliation
  // screen must never do.
  const [compared, setCompared] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The open classify form: which difference, and what the manager is typing.
  const [classifying, setClassifying] = useState<string | null>(null);
  const [classification, setClassification] = useState('');
  const [note, setNote] = useState('');

  // Pick a run by month and status - not by pasting a raw UUID.
  useEffect(() => {
    let alive = true;
    api
      .get('/v1/payroll/runs')
      .then((res: any) => {
        if (!alive) return;
        const items: RunOption[] = res?.items ?? res ?? [];
        setRuns(items);
        if (items.length > 0) setRunId((cur) => cur || items[0]!.runId);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const doImport = async () => {
    setBusy(true); setError(null);
    try {
      const res: any = await api.post('/v1/reconciliation/imports', { runId, fileName, csv });
      setImportId(res.id);
      setDiffs([]);
      setCompared(false);
    } catch (e: any) { setError(e?.message ?? 'Import failed'); }
    finally { setBusy(false); }
  };

  const doCompare = async () => {
    if (!importId) return;
    setBusy(true); setError(null);
    try {
      await api.post(`/v1/reconciliation/imports/${importId}/compare`, {});
      const report: any = await api.get(`/v1/reconciliation/imports/${importId}/report`);
      setDiffs(report.differences ?? []);
      setCompared(true);
    } catch (e: any) { setError(e?.message ?? 'Compare failed'); }
    finally { setBusy(false); }
  };

  const doClassify = async (id: string, classification: string, note: string) => {
    setBusy(true); setError(null);
    try {
      await api.post(`/v1/reconciliation/differences/${id}/classify`, { classification, note });
      if (importId) {
        const report: any = await api.get(`/v1/reconciliation/imports/${importId}/report`);
        setDiffs(report.differences ?? []);
      }
    } catch (e: any) { setError(e?.message ?? 'Classify failed'); }
    finally { setBusy(false); }
  };

  const downloadReport = async () => {
    if (!importId) return;
    const report: any = await api.get(`/v1/reconciliation/imports/${importId}/report`);
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `reconciliation-${importId}.json`; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">Reconciliation</h1>
      {error && <ErrorBanner message={error} />}
      <Card>
        {/* Choose the payroll run by month - a raw UUID is a support tool,
            not a payroll manager's idea of "which run". */}
        <Select
          label="Payroll run"
          value={runId}
          onChange={(e) => setRunId(e.target.value)}
          options={
            runs.length === 0
              ? [{ value: '', label: 'No payroll runs yet' }]
              : runs.map((r) => ({
                  value: r.runId,
                  label: `${r.periodYear && r.periodMonth ? monthLabel(r.periodYear, r.periodMonth) : `Run ${r.runId.slice(0, 8)}`} - ${r.status}`,
                }))
          }
        />
        <Field label="File name"><input className="w-full border rounded p-2" value={fileName} onChange={(e) => setFileName(e.target.value)} /></Field>
        <Field label="Incumbent CSV"><textarea className="w-full border rounded p-2 font-mono text-sm" rows={8} value={csv} onChange={(e) => setCsv(e.target.value)} /></Field>
        <div className="flex gap-2 mt-2">
          <Button onClick={doImport} disabled={busy}>Import</Button>
          <Button onClick={doCompare} disabled={busy || !importId}>Compare</Button>
          <Button onClick={downloadReport} disabled={!importId}>Download report</Button>
        </div>
      </Card>
      <Card>
        <Table>
          <thead><tr><th>Employee</th><th>Component</th><th>Ours</th><th>Theirs</th><th>Diff</th><th>Class</th><th><span className="sr-only">Classify</span></th></tr></thead>
          <tbody>
            {diffs.map((d) => (
              <tr key={d.id}>
                <td>{d.employeeCode}</td>
                <td>{d.componentCode}</td>
                <td>{rupees(d.ourPaise)}</td>
                <td>{rupees(d.theirPaise)}</td>
                <td>{rupees(d.differencePaise)}</td>
                <td>{d.classification ?? '-'}</td>
                <td>
                  {classifying === d.id ? (
                    <div className="space-y-1">
                      {/* A mandatory note in a native prompt() is not a form: no
                          validation, no visible history, and nothing to submit
                          with a keyboard. The classification is DATA, RULE or
                          BUG and the note says why. */}
                      <select
                        className="border rounded text-xs w-full"
                        aria-label="Classification"
                        value={classification}
                        onChange={(e) => setClassification(e.target.value)}
                      >
                        <option value="">Choose?</option>
                        <option value="DATA">DATA</option>
                        <option value="RULE">RULE</option>
                        <option value="BUG">BUG</option>
                      </select>
                      <input
                        className="border rounded text-xs w-full"
                        aria-label="Note"
                        placeholder="Why does it differ?"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                      />
                      <div className="flex gap-1">
                        <Button
                          variant="primary"
                          disabled={busy || !classification || note.trim().length === 0}
                          onClick={async () => {
                            await doClassify(d.id, classification, note.trim());
                            setClassifying(null);
                            setClassification('');
                            setNote('');
                          }}
                        >
                          Save
                        </Button>
                        <Button
                          onClick={() => {
                            setClassifying(null);
                            setClassification('');
                            setNote('');
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      onClick={() => {
                        setClassifying(d.id);
                        setClassification(d.classification ?? '');
                        setNote('');
                      }}
                    >
                      {d.classification ? 'Reclassify' : 'Classify'}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
        {!compared && importId && (
          <p className="text-sm text-[var(--muted)] mt-2">
            Imported. Press Compare to check this file against the run.
          </p>
        )}
        {!importId && <p className="text-sm text-[var(--muted)] mt-2">Choose a run and import a file to start.</p>}
        {compared && diffs.length === 0 && (
          <p className="text-sm text-[var(--muted)] mt-2">
            No differences - the imported file matches this run.
          </p>
        )}
      </Card>
    </div>
  );
}