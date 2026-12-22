import { api } from '@/lib/api';

/**
 * Download an API file through the session, then hand it to the browser.
 *
 * A payslip or a letter is not addressed by a plain `<a href>`: the session
 * cookie is HttpOnly and the API origin is not the page's origin, so a bare
 * link would either lose the session or put the employee's id in the address
 * bar. The bytes are fetched by the API client (which carries the session),
 * and a short-lived object URL does the save. The URL is revoked afterwards.
 */
export async function downloadFile(path: string): Promise<string> {
  const file = await api.download(path);
  const url = URL.createObjectURL(file.blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return file.filename;
}
