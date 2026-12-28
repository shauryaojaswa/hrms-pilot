'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { TDS_EXPORT_NOTE, tdsExportLabel, type TdsFormSummary } from './tds-label';

const EXPORTS = [
  { key: 'ecr', label: 'ECR' },
  { key: 'esi', label: 'ESI' },
  { key: 'esi.xlsx', label: 'ESI (Excel)' },
  { key: 'pt', label: 'PT' },
  { key: 'lwf', label: 'LWF' },
  { key: '24q', label: 'TDS statement' },
  { key: 'employee-register', label: 'Employee register' },
];

export function ExportMenu({
  runId,
  tdsForm,
}: {
  runId: string;
  /** Which TDS form and section apply to THIS run's tax year. */
  tdsForm?: TdsFormSummary | null;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const download = async (key: string) => {
    setBusy(key);
    try {
      // The workbook is a FILE, not a JSON answer: it comes back as bytes.
      if (key.endsWith('.xlsx')) {
        const file = await api.download(`/v1/exports/${key}?runId=${runId}`);
        const url = URL.createObjectURL(file.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = file.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
      const res: any = await api.get(`/v1/exports/${key}?runId=${runId}`);
      const filename = res?.filename ?? `${key}.txt`;
      const contentType = res?.contentType ?? 'text/plain';
      let content = res?.content ?? '';
      if (typeof content === 'string' && !contentType.startsWith('text') && !contentType.includes('csv') && !contentType.includes('json') && /^[A-Za-z0-9+/]+=*$/.test(content) && content.length % 4 === 0) {
        content = atob(content);
      }
      const blob = new Blob([content], { type: contentType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e: any) {
      alert(e?.message ?? 'Export failed');
    } finally {
      setBusy(null);
      setOpen(false);
    }
  };

  return (
    <div className="relative">
      <Button onClick={() => setOpen(!open)}>Exports ▾</Button>
      {open && (
        <div className="absolute right-0 mt-1 card p-2 z-10 min-w-[200px]">
          {EXPORTS.map((x) => (
            <div key={x.key} className="mb-1">
              <button className="btn btn-secondary w-full text-left text-sm" disabled={busy !== null} onClick={() => download(x.key)}>
                {busy === x.key
                  ? 'Downloading…'
                  : x.key === '24q'
                    ? tdsExportLabel(tdsForm)
                    : x.label}
              </button>
              {x.key === '24q' && (
                <div className="px-1 pt-0.5 text-[10px] text-muted">{TDS_EXPORT_NOTE}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
