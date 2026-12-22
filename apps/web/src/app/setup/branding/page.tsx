'use client';

/**
 * The tenant's logo.
 *
 * The logo the administrator uploads here is the logo the employee sees on
 * their own payslip: there is one logo per tenant and one place that draws
 * it. Uploading it is a tenant-wide setting, so the API refuses anyone who
 * is not a tenant administrator - this screen says so rather than letting a
 * person upload a file that will be refused.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/useToast';

interface BrandingLogo {
  contentType: string;
  sha256: string;
  sizeBytes: number;
  width: number;
  height: number;
  fileName: string;
}

interface Branding {
  tenantName: string;
  logo: BrandingLogo | null;
}

const MAX_BYTES = 200 * 1024;

export default function BrandingPage() {
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);

  const [branding, setBranding] = useState<Branding | null>(null);
  const [logoSrc, setLogoSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [preview, setPreview] = useState<{ url: string; name: string; size: number } | null>(null);

  const reload = useCallback(async () => {
    let objectUrl: string | null = null;
    try {
      const response = await api.get<Branding>('/v1/branding');
      setBranding(response);
      setError(null);
      if (response?.logo) {
        // The bytes come from the API as a blob: the request carries the
        // session (or the dev headers) the same way every other request does.
        const { blob } = await api.download('/v1/branding/logo');
        objectUrl = URL.createObjectURL(blob);
        setLogoSrc(objectUrl);
      } else {
        setLogoSrc(null);
      }
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The branding could not be read.');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The chosen file is checked here too, so a person learns the file is
  // wrong before they send it. The API checks it again - the browser is not
  // the authority.
  const choose = useCallback((file: File | null | undefined) => {
    setError(null);
    setPreview(null);
    if (!file) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      setError(`${file.name} is a ${file.type || 'file of an unknown type'}. A logo must be a PNG or a JPEG.`);
      return;
    }
    if (file.size > MAX_BYTES) {
      setError(`${file.name} is ${Math.round(file.size / 1024)} KB. A logo may be at most ${Math.round(MAX_BYTES / 1024)} KB.`);
      return;
    }
    setPreview({ url: URL.createObjectURL(file), name: file.name, size: file.size });
  }, []);

  const upload = useCallback(async () => {
    const file = inputRef.current?.files?.[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      await api.upload<Branding>('/v1/branding/logo', form);
      toast.push('The logo was uploaded.', 'success');
      setPreview(null);
      if (inputRef.current) inputRef.current.value = '';
      await reload();
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The logo was refused.');
    } finally {
      setUploading(false);
    }
  }, [reload, toast]);

  const remove = useCallback(async () => {
    setRemoving(true);
    setError(null);
    try {
      await api.del<Branding>('/v1/branding/logo');
      toast.push('The logo was removed.', 'success');
      await reload();
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The logo could not be removed.');
    } finally {
      setRemoving(false);
    }
  }, [reload, toast]);

  const logo = branding?.logo ?? null;

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight">Company logo</h1>
        <p className="text-sm text-[var(--muted)]">
          The logo every screen of this tenant carries - the administrator&apos;s screens and the
          employee&apos;s own payslip.
        </p>
      </div>

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={() => void reload()} /></div> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="The logo in place" subtitle={branding ? branding.tenantName : 'Loading…'}>
          {logo ? (
            <div className="flex items-center gap-4">
              {logoSrc ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={logoSrc}
                  alt="The tenant logo"
                  className="h-16 max-h-16 w-auto max-w-[220px] rounded border border-[var(--border)] bg-white object-contain p-1"
                />
              ) : null}
              <div className="text-xs text-[var(--muted)]">
                <div className="font-medium text-[var(--text)]">{logo.fileName}</div>
                <div>{logo.contentType} &middot; {logo.width}&times;{logo.height} px</div>
                <div>{Math.round(logo.sizeBytes / 1024)} KB</div>
                <div className="mono break-all">sha256 {logo.sha256.slice(0, 16)}…</div>
              </div>
            </div>
          ) : (
            <p className="text-sm text-[var(--muted)]">
              No logo yet. The tenant&apos;s name is shown instead.
            </p>
          )}
          {logo ? (
            <div className="mt-4">
              <Button variant="secondary" size="sm" onClick={() => void remove()} loading={removing}>
                Remove the logo
              </Button>
            </div>
          ) : null}
        </Card>

        <Card title="Upload a logo" subtitle="PNG or JPEG, at most 200 KB">
          <div className="space-y-3">
            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/jpeg"
              aria-label="Company logo file"
              className="block w-full text-sm"
              onChange={(event) => choose(event.target.files?.[0])}
            />
            {preview ? (
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={preview.url}
                    alt="The chosen logo"
                    className="h-12 max-h-12 w-auto max-w-[160px] rounded border border-[var(--border)] bg-white object-contain p-1"
                  />
                  <span className="text-xs text-[var(--muted)]">
                    {preview.name} &middot; {Math.round(preview.size / 1024)} KB
                  </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3">
                    <div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-[var(--muted)]">Shell preview</div>
                    <div className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-white px-3 py-2">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={preview.url} alt="" aria-hidden="true" className="h-6 w-auto max-w-[120px] object-contain" />
                      <span className="text-sm font-medium text-[var(--text)]">{branding?.tenantName ?? 'Your company'}</span>
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3">
                    <div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-[var(--muted)]">Payslip preview</div>
                    <div className="rounded-md border border-[var(--border)] bg-white p-3">
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={preview.url} alt="" aria-hidden="true" className="h-8 w-auto max-w-[120px] object-contain" />
                        <div className="text-right text-[10px] text-[var(--muted)]">
                          <div className="font-medium text-[var(--text)]">{branding?.tenantName ?? 'Your company'}</div>
                          <div>Payslip (sample)</div>
                        </div>
                      </div>
                      <div className="mt-2 text-[10px] text-[var(--muted)]">Employee name · Month · Net pay</div>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
            <div className="flex items-center gap-2">
              <Button onClick={() => void upload()} loading={uploading} disabled={!preview}>
                Upload the logo
              </Button>
              <Badge tone="warning">PNG or JPEG</Badge>
            </div>
            <p className="text-xs text-[var(--muted)]">
              A file that is not an image, or that is larger than 200 KB, is refused and nothing is
              stored. An SVG is refused: it can carry script.
            </p>
          </div>
        </Card>
      </div>
    </div>
  );
}
