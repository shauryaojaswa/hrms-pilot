'use client';

/**
 * Attendance register report (O8/O11): day marks from `attendance_days` plus
 * coverage (marked vs in-service vs unmarked days). A day with no row on the
 * sheet is never shown as present. XLSX/CSV downloads come from the server
 * (`@hrms/tabular-export`), never rebuilt in the browser.
 */
import { useState } from 'react';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';

interface RegisterRow {
  employeeCode: string;
  fullName: string;
  present: number;
  lop: number;
  markedDays: number;
  expectedDays: number;
  unmarkedDays: number;
  [key: string]: unknown;
}

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

export default function AttendanceRegisterReportPage() {
  const [period, setPeriod] = useState(currentMonth());
  const [rows, setRows] = useState<RegisterRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const query = `?period=${encodeURIComponent(period)}`;

  async function loadPreview() {
    setBusy('preview');
    setError(null);
    try {
      const res = await api.get<{ rows: RegisterRow[] }>(`/v1/attendance/register${query}&format=json`);
      setRows(res.rows ?? []);
    } catch (e: any) {
      setRows(null);
      setError(e?.message ?? 'Could not load the attendance register');
    } finally {
      setBusy(null);
    }
  }

  async function download(format: 'xlsx' | 'csv') {
    setBusy(format);
    setError(null);
    try {
      const file = await api.download(`/v1/attendance/register${query}&format=${format}`);
      const url = URL.createObjectURL(file.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.filename || `attendance-register-${period}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNote(`Last downloaded: ${a.download}`);
    } catch (e: any) {
      setError(e?.message ?? 'Download failed (the download role is payroll.export)');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Attendance register"
        subtitle="One row per employee with marks from the day sheet and coverage counts. Blank day marks are unmarked days — never defaulted to present."
      />
      <Card title="Month and downloads" subtitle="XLSX has every day's mark (1–31) plus the coverage columns.">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Period (YYYY-MM)</span>
            <input
              type="month"
              aria-label="Period (YYYY-MM)"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <Button variant="secondary" onClick={() => void loadPreview()} loading={busy === 'preview'}>
            Preview coverage
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void download('xlsx')} loading={busy === 'xlsx'}>
            Download attendance register (Excel)
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void download('csv')} loading={busy === 'csv'}>
            Download attendance register (CSV)
          </Button>
        </div>
        {error ? (
          <div className="mt-3">
            <ErrorBanner message={error} />
          </div>
        ) : null}
        {note ? (
          <p role="status" className="mt-2 text-sm text-[var(--success-text)]">
            {note}
          </p>
        ) : null}
      </Card>

      {rows ? (
        <Card title={`Coverage for ${period}`} subtitle={`${rows.length} non-exited employee(s)`}>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  <th className="py-2 pr-3">Employee code</th>
                  <th className="py-2 pr-3">Employee name</th>
                  <th className="py-2 pr-3">Present</th>
                  <th className="py-2 pr-3">Absent</th>
                  <th className="py-2 pr-3">Marked</th>
                  <th className="py-2 pr-3">In service</th>
                  <th className="py-2">Unmarked</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.employeeCode} className="border-t border-[var(--border)]">
                    <td className="mono py-2 pr-3">{r.employeeCode}</td>
                    <td className="py-2 pr-3">{r.fullName}</td>
                    <td className="py-2 pr-3">{r.present}</td>
                    <td className="py-2 pr-3">{r.lop}</td>
                    <td className="py-2 pr-3">{r.markedDays}</td>
                    <td className="py-2 pr-3">{r.expectedDays}</td>
                    <td className="py-2">{r.unmarkedDays}</td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-3 text-[var(--muted)]">
                      No non-exited employees in this company.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
