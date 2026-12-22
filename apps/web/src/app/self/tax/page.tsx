'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate, formatDateTime, rupees } from '@/lib/format';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { PageHeader } from '@/components/ui/PageHeader';
import { regimeLabel } from '../_components/labels';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';
import { DeclarationForm, type SelfDeclaration } from './_components/DeclarationForm';
import { Form16Card } from './_components/Form16Card';

/**
 * THE EMPLOYEE'S TAX PAGE.
 *
 * Three things, kept apart:
 *
 *   * what is ON FILE - the declarations the employee has filed, with the one
 *     payroll is using now drawn first and marked, so "what I last typed" is
 *     never mistaken for "what is being used";
 *   * the DECLARATION FORM - the employee declares their own figures, with
 *     the regime explained in words rather than in a code;
 *   * the CERTIFICATE - Form 16, or Form 130 from the financial year 2026-27.
 *
 * The declaration carries two free-form objects (`annualClaims` by exemption
 * kind, `deductions` by Chapter VI-A section). They are rendered as NAMED
 * rows with rupee amounts - never as `[object Object]`, and never with a
 * section key left unexplained.
 *
 * The form is the employee's own: the API's self route takes no employee id,
 * so nobody - not even a mistake in the browser - can file on somebody else's
 * behalf.
 */

type TdsDeclaration = {
  id: string;
  regime: 'NEW' | 'OLD';
  financialYear: string;
  hraMonthlyRentPaisa: string | null;
  hraCity: string | null;
  childrenCount: number;
  annualClaims: Record<string, string>;
  deductions: Record<string, string>;
  previousEmployerIncomePaisa: string;
  previousEmployerTdsPaisa: string;
  annualEmployerNpsPaisa: string;
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  current: boolean;
};

const CLAIM_LABELS: Record<string, string> = {
  HRA: 'House rent allowance',
  LTA: 'Leave travel allowance',
  CHILDREN_EDUCATION: 'Children education',
  HOSTEL: 'Hostel',
  TRANSPORT_DISABLED: 'Transport (disabled)',
  UNIFORM: 'Uniform',
  FOOD: 'Food',
  GIFT: 'Gift',
  MEDICAL_REIMBURSEMENT: 'Medical reimbursement',
};

const SECTION_LABELS: Record<string, string> = {
  '80C': 'Section 80C',
  '80D': 'Section 80D',
  '80CCD1B': 'Section 80CCD(1B)',
  '80G': 'Section 80G',
  '80TTA': 'Section 80TTA',
  '80E': 'Section 80E',
  '80GG': 'Section 80GG',
};

function fallbackLabel(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A paise string as rupees, or null when it is not a number. */
function money(value: string | null | undefined): string | null {
  if (value === null || value === undefined || !/^\d+$/.test(String(value))) return null;
  return rupees(value);
}

/** One named money row; nothing is shown for a zero or a missing value. */
function MoneyRow({ label, paise }: { label: string; paise: string | null | undefined }) {
  const text = money(paise);
  if (!text || text === '₹0.00') return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
      <dt className="min-w-0 text-[var(--muted)]">{label}</dt>
      <dd className="num">{text}</dd>
    </div>
  );
}

function DeclarationCard({ declaration }: { declaration: TdsDeclaration }) {
  const exemptionRows = Object.entries(declaration.annualClaims ?? {}).filter(
    ([, value]) => money(value) !== null && money(value) !== '₹0.00',
  );
  const sectionRows = Object.entries(declaration.deductions ?? {}).filter(
    ([, value]) => money(value) !== null && money(value) !== '₹0.00',
  );

  return (
    <Card
      className={
        declaration.current
          ? 'border-l-4 border-l-[var(--accent)]'
          : undefined
      }
      title={`${regimeLabel(declaration.regime)} · FY ${declaration.financialYear}`}
      actions={
        declaration.current ? (
          <Badge tone="info">Current - payroll uses this</Badge>
        ) : (
          <Badge tone="neutral">History</Badge>
        )
      }
      subtitle={
        declaration.validTo
          ? `Effective ${formatDate(declaration.validFrom)} to ${formatDate(declaration.validTo)}`
          : `Effective from ${formatDate(declaration.validFrom)}`
      }
    >
      <dl className="space-y-1.5">
        {money(declaration.hraMonthlyRentPaisa) !== null &&
          money(declaration.hraMonthlyRentPaisa) !== '₹0.00' && (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
              <dt className="min-w-0 text-[var(--muted)]">
                House rent {declaration.hraCity ? `(${declaration.hraCity})` : ''}
              </dt>
              <dd className="num">
                {rupees(declaration.hraMonthlyRentPaisa)}{' '}
                <span className="text-[var(--muted)]">a month</span>
              </dd>
            </div>
          )}
        {declaration.childrenCount > 0 && (
          <div className="flex items-center justify-between gap-3 text-sm">
            <dt className="text-[var(--muted)]">Children</dt>
            <dd className="num">{declaration.childrenCount}</dd>
          </div>
        )}
        {exemptionRows.map(([key, value]) => (
          <MoneyRow key={`claim-${key}`} label={CLAIM_LABELS[key] ?? fallbackLabel(key)} paise={value} />
        ))}
        {sectionRows.map(([key, value]) => (
          <MoneyRow key={`section-${key}`} label={SECTION_LABELS[key] ?? fallbackLabel(key)} paise={value} />
        ))}
        <MoneyRow label="Previous employer income" paise={declaration.previousEmployerIncomePaisa} />
        <MoneyRow label="Previous employer TDS" paise={declaration.previousEmployerTdsPaisa} />
        <MoneyRow label="Employer NPS contribution" paise={declaration.annualEmployerNpsPaisa} />
      </dl>
      <p className="mt-3 border-t border-[var(--border)] pt-2 text-xs text-[var(--muted)]">
        Recorded {formatDateTime(declaration.recordedAt)}
      </p>
    </Card>
  );
}

export default function SelfTaxPage() {
  const [declarations, setDeclarations] = useState<TdsDeclaration[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);
  const [certificateError, setCertificateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      try {
        await api.get('/v1/self/profile');
      } catch (e: any) {
        if (e?.status === 403) {
          setUnbound(true);
          return;
        }
        throw e;
      }
      const response = await api.get<{ items: TdsDeclaration[] }>('/v1/self/tds-declarations');
      setDeclarations(response?.items ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your tax declarations');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Both are computed BEFORE the early returns below: a hook that runs only
  // on some renders is a hook that breaks.
  const financialYears = useMemo(() => financialYearOptions(), []);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Tax" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Tax" />
        <ErrorBanner message={error} onRetry={load} />
      </div>
    );
  }

  const current = declarations.find((declaration) => declaration.current) ?? null;
  const history = declarations.filter((declaration) => !declaration.current);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Tax"
        subtitle="What you have declared, what payroll is using now, and your certificate."
      />

      <Form16Card financialYears={financialYears} onError={setCertificateError} />
      {certificateError && <ErrorBanner message={certificateError} />}

      <section aria-labelledby="current-declaration" className="space-y-3">
        <h2 id="current-declaration" className="text-base font-semibold">
          In use now
        </h2>
        {current ? (
          <DeclarationCard declaration={current} />
        ) : (
          <EmptyState
            title="No declaration is open for payroll right now"
            description="Declare your figures below and payroll will use them from the day you choose."
          />
        )}
      </section>

      {history.length > 0 && (
        <section aria-labelledby="declaration-history" className="space-y-3">
          <h2 id="declaration-history" className="text-base font-semibold">
            Earlier declarations
          </h2>
          {history.map((declaration) => (
            <DeclarationCard key={declaration.id} declaration={declaration} />
          ))}
        </section>
      )}

      <section aria-labelledby="declare-heading" className="space-y-3">
        <h2 id="declare-heading" className="text-base font-semibold">
          Declare or change your figures
        </h2>
        <p className="text-sm text-[var(--muted)]">
          Sending a declaration replaces the one before it from the day you choose. Nothing is
          deleted: the earlier version stays on file.
        </p>
        <DeclarationForm
          current={current as SelfDeclaration}
          financialYears={financialYears}
          today={today}
          onSaved={(saved) => {
            setDeclarations((prev) => [
              {
                ...(saved as unknown as TdsDeclaration),
                current: true,
              },
              ...prev.map((row) => ({ ...row, current: false })),
            ]);
          }}
        />
      </section>
    </div>
  );
}

/**
 * The financial years the employee may act on: this one and the last.
 *
 * The Indian financial year runs from 1 April, so a year is chosen by its
 * April, never by its January.
 */
function financialYearOptions(): string[] {
  const now = new Date();
  const year = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  const label = (start: number) => `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
  return [label(year), label(year - 1)];
}
