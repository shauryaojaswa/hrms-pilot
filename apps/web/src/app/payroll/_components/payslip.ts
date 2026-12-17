/**
 * Open a payslip in the browser, ready to print or save as PDF.
 *
 * The payslip endpoint returns a self-contained HTML document, but it needs the
 * Authorization header — so this fetches it and opens a blob URL rather than a
 * plain link. Printing to PDF from the browser is the download: the document is
 * already print-ready A4 with inline styles.
 */
import { API_BASE, getToken } from '@/lib/api';

export async function openPayslip(
  employeeId: string,
  runId: string,
  format: 'html' | 'text' | 'json' = 'html',
): Promise<void> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers['authorization'] = `Bearer ${token}`;
  const dev = typeof window !== 'undefined' ? window.localStorage.getItem('hrms.dev') : null;
  if (!token && dev) {
    try {
      const ctx = JSON.parse(dev) as { tenantId?: string; userId?: string; roles?: string[] };
      if (ctx.tenantId) headers['x-tenant-id'] = ctx.tenantId;
      if (ctx.userId) headers['x-user-id'] = ctx.userId;
      if (ctx.roles) headers['x-roles'] = ctx.roles.join(',');
    } catch {
      /* ignore a malformed dev context */
    }
  }

  const response = await fetch(
    `${API_BASE}/v1/payroll/payslips/${employeeId}?runId=${encodeURIComponent(runId)}&format=${format}`,
    { headers },
  );
  if (!response.ok) {
    throw new Error(`payslip could not be generated (${response.status})`);
  }
  const body = await response.text();
  const type = format === 'text' ? 'text/plain;charset=utf-8' : 'text/html;charset=utf-8';
  const url = URL.createObjectURL(new Blob([body], { type }));
  window.open(url, '_blank', 'noopener');
  // Revoke after the tab has had time to load the blob.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
