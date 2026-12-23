'use client';

/**
 * THE EMPLOYER'S COPY OF THE TAX CERTIFICATE.
 *
 * The same document the employee downloads, from the employer's side: the
 * employer may download it for its own records, and may ISSUE it - which
 * records who signed it.
 *
 * IT IS LABELLED UNVERIFIED
 *
 * The layout of a statutory certificate has never been validated against the
 * Income Tax Department portal, and no FVU validation has been run over this
 * statutory family. The card says so where the operator decides whether to
 * hand it over.
 *
 * THE SIGNATURE IS A PLACEHOLDER
 *
 * Issuing records the issuer's name and a tamper-evident digest. It is NOT a
 * digital signature, and the certificate says so where the signature would be.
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
import { downloadFile } from '../../../../self/_components/download';

interface Certificate {
  formLabel: string;
  statute: string;
  section: string;
  financialYear: string;
  totals: { salaryPaise: string; tdsPaise: string };
  ledger: { source: string; periods: number; note: string };
  signature: {
    status: string;
    label: string;
    signerName: string | null;
    signerRole: string | null;
    signedAt: string | null;
  };
  verification: { status: string; note: string };
}

export interface EmployerForm16CardProps {
  employeeId: string;
  financialYears: string[];
}

export function EmployerForm16Card({ employeeId, financialYears }: EmployerForm16CardProps) {
  const [year, setYear] = useState(financialYears[0] ?? '');
  const [certificate, setCertificate] = useState<Certificate | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<'html' | 'pdf' | null>(null);
  const [issuing, setIssuing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!employeeId || !year) return;
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<Certificate>(
        `/v1/employees/${employeeId}/tds-form16?financialYear=${year}`,
      );
      setCertificate(data);
    } catch (e: any) {
      setError(e?.message ?? 'The certificate could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [employeeId, year]);

  useEffect(() => {
    void load();
  }, [load]);

  const download = async (format: 'html' | 'pdf') => {
    setDownloading(format);
    setError(null);
    try {
      await downloadFile(
        `/v1/employees/${employeeId}/tds-form16/download?financialYear=${year}&format=${format}`,
      );
    } catch (e: any) {
      setError(e?.message ?? 'The certificate could not be downloaded.');
    } finally {
      setDownloading(null);
    }
  };

  const issue = async () => {
    setIssuing(true);
    setError(null);
    setNotice(null);
    try {
      await api.post(`/v1/employees/${employeeId}/tds-form16?financialYear=${year}`);
      setNotice(
        'The certificate is issued. Your name is recorded on it as the person who prepared it - it is not a digital signature.',
      );
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'The certificate could not be issued.');
    } finally {
      setIssuing(false);
    }
  };

  return (
    <Card
      title="Tax certificate"
      subtitle="Form 16, or Form 130 from the financial year 2026-27"
      actions={
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => void issue()} loading={issuing}>
            Issue it
          </Button>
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
            id="employer-certificate-year"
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
        {notice && (
          <Alert tone="info" role="status">
            {notice}
          </Alert>
        )}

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
                <dt className="text-[var(--muted)]">Tax deducted at source</dt>
                <dd className="num">{rupees(certificate.totals.tdsPaise)}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <dt className="text-[var(--muted)]">Issued by</dt>
                <dd>
                  {certificate.signature.signerName
                    ? `${certificate.signature.signerName}${
                        certificate.signature.signedAt
                          ? ` on ${certificate.signature.signedAt.slice(0, 10)}`
                          : ''
                      }`
                    : 'Not issued yet'}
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
