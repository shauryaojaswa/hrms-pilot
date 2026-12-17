/**
 * Open a payslip in the browser, ready to print or save as PDF.
 *
 * The payslip endpoint returns a self-contained HTML document, but it needs the
 * Authorization header — so this fetches it and opens a blob URL rather than a
 * plain link. Printing to PDF from the browser is the download: the document is
 * already print-ready A4 with inline styles.
 */
import { API_BASE, getDevContext, getToken } from '@/lib/api';

export async function openPayslip(
  employeeId: string,
  runId: string,
  format: 'html' | 'text' | 'json' = 'html',
): Promise<void> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (!token) {
    // Dev mode: the same headers the API client sends.
    const dev = getDevContext();
    if (dev?.tenantId) headers['x-tenant-id'] = dev.tenantId;
    if (dev?.userId) headers['x-user-id'] = dev.userId;
    if (dev?.roles) headers['x-roles'] = dev.roles.join(',');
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
