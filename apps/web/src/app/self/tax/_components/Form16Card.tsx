'use client';

/**
 * THE EMPLOYEE'S TAX CERTIFICATE.
 *
 * Form 16 before 1 April 2026 and Form 130 after it - the certificate the
 * employer must give an employee for the financial year. Which one this is
 * comes from the API, which asks the one place in the codebase that knows the
 * answer (the same rule the TDS statement uses).
 *
 * THE FILE IS LABELLED UNVERIFIED, AND THE CARD SAYS SO
 *
 * The layout of a statutory certificate has never been validated against the
 * Income Tax Department portal, and no FVU validation has been run over this
 * statutory family. The file says so at the top; this card says so too, in
 * the place where the employee decides whether to trust it.
 *
 * THE SIGNATURE IS A PLACEHOLDER
 *
 * The certificate carries the employer's recorded signer and a printed block
 * that says in words that it is not a digital signature.
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { api } from '@/lib/api';
import { rupees } from '@/lib/format';
import { downloadFile } from '../../_components/download';

interface Certificate {
  formLabel: string;
  statute: string;
  section: string;
  financialYear: string;
  totals: { salaryPaise: string; tdsPaise: string };
  ledger: { source: string; periods: number; note: string };
  signature: { status: string; label: string; signerName: string | null; signedAt: string | null };
  verification: { status: string; note: string };
}

export interface Form16CardProps {
  /** The financial years the employee may download: this one and the last. */
  financialYears: string[];
  onError: (message: string | null) => void;
}

export function Form16Card({ financialYears, onError }: Form16CardProps) {
  const [year, setYear] = useState(financialYears[0] ?? '');
  const [certificate, setCertificate] = useState<Certificate | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<'html' | 'pdf' | null>(null);

  const load = useCallback(async () => {
    if (!year) return;
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<Certificate>(`/v1/self/tds-form16?financialYear=${year}`);
      setCertificate(data);
    } catch (e: any) {
      setError(e?.message ?? 'Your certificate could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [year]);

  useEffect(() => {
    void load();
  }, [load]);

  const download = async (format: 'html' | 'pdf') => {
    setDownloading(format);
    onError(null);
    try {
      await downloadFile(
        `/v1/self/tds-form16/download?financialYear=${year}&format=${format}`,
      );
    } catch (e: any) {
      const message = e?.message ?? 'The certificate could not be downloaded.';
      setError(message);
      onError(message);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <Card
      title="Your tax certificate"
      subtitle="Form 16, or Form 130 from the financial year 2026-27"
      actions={
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void download('html')}
            loading={downloading === 'html'}
            disabled={!year || downloading !== null}
          >
            HTML
          </Button>
          <Button
            size="sm"
            onClick={() => void download('pdf')}
            loading={downloading === 'pdf'}
            disabled={!year || downloading !== null}
          >
            Download PDF
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="max-w-xs">
          <Select
            id="certificate-year"
            label="Financial year"
            value={year}
            onChange={(event) => setYear(event.target.value)}
            options={financialYears.map((value) => ({ value, label: `${value} (April to March)` }))}
          />
        </div>

        {loading && (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        )}

        {error && <ErrorBanner message={error} onRetry={load} />}

        {!loading && !error && certificate && (
          <>
            <dl className="space-y-1.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <dt className="text-[var(--muted)]">Certificate</dt>
                <dd>
                  {certificate.formLabel} - section {certificate.section}, {certificate.statute}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <dt className="text-[var(--muted)]">Salary paid in the year</dt>
                <dd className="num">{rupees(certificate.totals.salaryPaise)}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <dt className="text-[var(--muted)]">Tax deducted at source</dt>
                <dd className="num">{rupees(certificate.totals.tdsPaise)}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <dt className="text-[var(--muted)]">Signed by</dt>
                <dd>
                  {certificate.signature.signerName
                    ? `${certificate.signature.signerName} (recorded, not a digital signature)`
                    : 'Not issued by your employer yet'}
                </dd>
              </div>
            </dl>

            <Alert tone="warning" title={`${certificate.verification.status} - not a validated statutory document`}>
              {certificate.verification.note}
            </Alert>

            <p className="text-xs text-[var(--muted)]">{certificate.ledger.note}</p>
          </>
        )}
      </div>
    </Card>
  );
}
