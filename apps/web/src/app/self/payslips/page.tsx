'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { rupees } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { PageHeader } from '@/components/ui/PageHeader';
import { downloadFile } from '../_components/download';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';

/**
 * THE EMPLOYEE'S PAYSLIPS.
 *
 * Two things a person needs here, and the second is the one that was missing:
 * the payslip itself, and THE PASSWORD THAT OPENS IT. A payslip PDF is
 * protected because it carries a salary, a name and an account number; a
 * protected document the employee cannot open is worse than an unprotected
 * one. So the password is shown next to the download, in the employee's own
 * words, and never in a URL, a log or the file name.
 *
 * The list is the self surface: no employee id in the route.
 */

type Profile = {
  id: string;
  fullName: string;
  employeeCode: string;
};

type Payslip = {
  runId: string;
  year: number;
  month: number;
  label: string;
  grossPaisa: string;
  deductionsPaisa: string;
  netPaisa: string;
};

export default function SelfPayslipsPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [password, setPassword] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);
  const [busyRun, setBusyRun] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      let me: Profile;
      try {
        me = await api.get<Profile>('/v1/self/profile');
      } catch (e: any) {
        if (e?.status === 403) {
          setProfile(null);
          setUnbound(true);
          return;
        }
        throw e;
      }
      setProfile(me);
      const [list, secret] = await Promise.allSettled([
        api.get<{ items: Payslip[] }>('/v1/self/payslips'),
        api.get<{ password: string }>('/v1/payroll/payslip-password'),
      ]);
      if (list.status === 'fulfilled') setPayslips(list.value?.items ?? []);
      if (secret.status === 'fulfilled') setPassword(secret.value?.password ?? null);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your payslips');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const download = async (payslip: Payslip) => {
    if (!profile) return;
    setBusyRun(payslip.runId);
    setNotice(null);
    try {
      const filename = await downloadFile(
        `/v1/payroll/payslips/${encodeURIComponent(profile.id)}/pdf?runId=${encodeURIComponent(payslip.runId)}`,
      );
      setNotice(
        `Saved ${filename}. Open it and type your payslip password when your PDF reader asks for it.`,
      );
    } catch (e: any) {
      setNotice(e?.message ?? 'The download failed. Try again in a moment.');
    } finally {
      setBusyRun(null);
    }
  };

  const copyPassword = async () => {
    if (!password) return;
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused; the password is on screen anyway.
      setCopied(false);
    }
  };

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Payslips" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Payslips" />
        <ErrorBanner message={error} onRetry={load} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payslips"
        subtitle="Every payslip your employer has run for you, newest first."
      />

      <Card title="The password for your payslip PDF" subtitle="You need it every time you open a payslip PDF">
        {password ? (
          <>
            <p className="text-sm">
              Your payslip PDFs are locked. When you open one, your PDF reader asks for a password -
              this is it:
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <code className="mono max-w-full break-all rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-base tracking-wider">
                {password}
              </code>
              <Button variant="secondary" className="min-h-[44px]" onClick={copyPassword}>
                {copied ? 'Copied' : 'Copy password'}
              </Button>
            </div>
            <p className="mt-3 text-xs text-[var(--muted)]">
              It opens your payslips only. Keep it somewhere safe and do not share it.
            </p>
          </>
        ) : (
          <p className="text-sm text-[var(--muted)]">
            The password could not be loaded right now. Ask your payroll manager for the password
            that opens your payslip PDF, then try again.
          </p>
        )}
      </Card>

      <section aria-labelledby="payslip-list" className="space-y-3">
        <h2 id="payslip-list" className="text-base font-semibold">
          Your payslips
        </h2>

        {notice && (
          <p role="status" className="rounded-lg border border-[var(--info-border)] bg-[var(--info-bg)] px-4 py-3 text-sm text-[var(--info-text)]">
            {notice}
          </p>
        )}

        {payslips.length === 0 ? (
          <EmptyState
            title="No payslips yet"
            description="Your payslips appear here after your employer runs payroll."
          />
        ) : (
          <div className="space-y-3">
            {payslips.map((payslip) => (
              <Card key={payslip.runId}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold">{payslip.label}</h3>
                    <p className="mt-1 text-xs text-[var(--muted)]">Net pay</p>
                    <p className="num text-2xl font-semibold">{rupees(payslip.netPaisa)}</p>
                  </div>
                  <Button
                    className="min-h-[44px]"
                    aria-label={`Download the ${payslip.label} payslip PDF`}
                    onClick={() => download(payslip)}
                    loading={busyRun === payslip.runId}
                    disabled={busyRun !== null && busyRun !== payslip.runId}
                    disabledReason={
                      busyRun !== null && busyRun !== payslip.runId
                        ? 'Another payslip is downloading.'
                        : undefined
                    }
                  >
                    Download PDF
                  </Button>
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-2 border-t border-[var(--border)] pt-3 text-sm">
                  <div>
                    <dt className="text-xs text-[var(--muted)]">Gross pay</dt>
                    <dd className="num">{rupees(payslip.grossPaisa)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[var(--muted)]">Deductions</dt>
                    <dd className="num">{rupees(payslip.deductionsPaisa)}</dd>
                  </div>
                </dl>
              </Card>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
