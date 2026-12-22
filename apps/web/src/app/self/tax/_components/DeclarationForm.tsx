'use client';

/**
 * THE EMPLOYEE'S OWN DECLARATION FORM.
 *
 * The employee declares their own figures: the regime, the rent they pay, the
 * investments they want to claim, what a previous employer already deducted.
 * Nobody else can file this for them - the API's self route takes no employee
 * id, and the employee is whoever the session resolves to.
 *
 * THE REGIME IS EXPLAINED IN PLAIN WORDS
 *
 * "NEW" and "OLD" are not words. The two radio-style choices say what each
 * regime actually DOES, because the choice is worth more than a label and the
 * wrong one costs the employee money.
 *
 * IT IS EFFECTIVE-DATED
 *
 * The form asks for the day the figures start to apply. It defaults to today
 * and it can be backdated inside the financial year - a rent that started in
 * April is a claim for April, not for the day the employee got round to
 * typing it.
 *
 * IT IS IDEMPOTENT
 *
 * A browser that retries after a flaky connection must not file two
 * declarations. The key is kept with the body it belongs to: a retry of the
 * SAME body replays the original answer, and a CHANGE of body gets a new key.
 */
import { useMemo, useRef, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { MoneyField } from '@/components/ui/MoneyField';
import { Select } from '@/components/ui/Select';
import { paiseToRupeeInput, rupeesToPaise } from '@/lib/money';
import { newIdempotencyKey, postJSON } from '../../_components/self-request';

/** The declaration as the employee filled it in - rupees in, paise out. */
interface Values {
  financialYear: string;
  validFrom: string;
  regime: 'NEW' | 'OLD';
  hraMonthlyRent: string;
  hraCity: string;
  childrenCount: string;
  lta: string;
  gift: string;
  medicalReimbursement: string;
  section80C: string;
  section80D: string;
  section80CCD1B: string;
  section80G: string;
  section80TTA: string;
  section80E: string;
  section80GG: string;
  previousEmployerIncome: string;
  previousEmployerTds: string;
  annualEmployerNps: string;
}

export interface SelfDeclaration {
  id: string;
  employeeId?: string;
  regime: 'NEW' | 'OLD';
  financialYear: string;
  hraMonthlyRentPaise?: string | null;
  hraCity?: string | null;
  childrenCount?: number;
  annualClaims?: Record<string, string>;
  deductions?: Record<string, string>;
  previousEmployerIncomePaise?: string;
  previousEmployerTdsPaise?: string;
  annualEmployerNpsPaise?: string;
  validFrom: string;
  recordedAt?: string;
}

export interface DeclarationFormProps {
  /** The declaration payroll is using right now, if there is one. */
  current: SelfDeclaration | null;
  /** The financial years the employee may file for: this one and the last. */
  financialYears: string[];
  /** The day the form starts on. */
  today: string;
  onSaved: (declaration: SelfDeclaration) => void;
}

function fromDeclaration(declaration: SelfDeclaration | null): Values {
  return {
    financialYear: declaration?.financialYear ?? '',
    validFrom: declaration?.validFrom ?? '',
    regime: declaration?.regime ?? 'NEW',
    hraMonthlyRent: paiseToRupeeInput(declaration?.hraMonthlyRentPaise),
    hraCity: declaration?.hraCity ?? '',
    childrenCount: String(declaration?.childrenCount ?? 0),
    lta: paiseToRupeeInput(declaration?.annualClaims?.['LTA']),
    gift: paiseToRupeeInput(declaration?.annualClaims?.['GIFT']),
    medicalReimbursement: paiseToRupeeInput(declaration?.annualClaims?.['MEDICAL_REIMBURSEMENT']),
    section80C: paiseToRupeeInput(declaration?.deductions?.['80C']),
    section80D: paiseToRupeeInput(declaration?.deductions?.['80D']),
    section80CCD1B: paiseToRupeeInput(declaration?.deductions?.['80CCD1B']),
    section80G: paiseToRupeeInput(declaration?.deductions?.['80G']),
    section80TTA: paiseToRupeeInput(declaration?.deductions?.['80TTA']),
    section80E: paiseToRupeeInput(declaration?.deductions?.['80E']),
    section80GG: paiseToRupeeInput(declaration?.deductions?.['80GG']),
    previousEmployerIncome: paiseToRupeeInput(declaration?.previousEmployerIncomePaise),
    previousEmployerTds: paiseToRupeeInput(declaration?.previousEmployerTdsPaise),
    annualEmployerNps: paiseToRupeeInput(declaration?.annualEmployerNpsPaise),
  };
}

function optionalPaise(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return rupeesToPaise(trimmed) ?? undefined;
}

/** The API body: every rupee becomes integer paise, and nothing else is sent. */
function buildBody(values: Values): Record<string, unknown> {
  const annualClaims: Record<string, string> = {};
  const lta = optionalPaise(values.lta);
  if (lta !== undefined) annualClaims.LTA = lta;
  const gift = optionalPaise(values.gift);
  if (gift !== undefined) annualClaims.GIFT = gift;
  const medical = optionalPaise(values.medicalReimbursement);
  if (medical !== undefined) annualClaims.MEDICAL_REIMBURSEMENT = medical;

  const body: Record<string, unknown> = {
    regime: values.regime,
    financialYear: values.financialYear,
    validFrom: values.validFrom,
    childrenCount: Number(values.childrenCount || '0'),
    annualClaims,
  };
  const money: [keyof Values, string][] = [
    ['hraMonthlyRent', 'hraMonthlyRentPaise'],
    ['section80C', 'section80CPaise'],
    ['section80D', 'section80DPaise'],
    ['section80CCD1B', 'section80CCD1BPaise'],
    ['section80G', 'section80GPaise'],
    ['section80TTA', 'section80TTAPaise'],
    ['section80E', 'section80EPaise'],
    ['section80GG', 'section80GGPaise'],
    ['previousEmployerIncome', 'previousEmployerIncomePaise'],
    ['previousEmployerTds', 'previousEmployerTdsPaise'],
    ['annualEmployerNps', 'annualEmployerNpsPaise'],
  ];
  for (const [formKey, apiKey] of money) {
    const paise = optionalPaise(String(values[formKey]));
    if (paise !== undefined) body[apiKey] = paise;
  }
  if (values.hraCity.trim()) body.hraCity = values.hraCity.trim();
  return body;
}

export function DeclarationForm({
  current,
  financialYears,
  today,
  onSaved,
}: DeclarationFormProps) {
  const initial = useMemo(
    () => fromDeclaration(current),
    // The form is seeded once per declaration; a save replaces the whole form.
    [current],
  );
  const [values, setValues] = useState<Values>(() => ({
    ...initial,
    financialYear: initial.financialYear || financialYears[0] || '',
    validFrom: initial.validFrom || today,
  }));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // The idempotency key belongs to the BODY it was issued for.
  const issued = useRef<{ key: string; body: string } | null>(null);

  const update = <K extends keyof Values>(key: K, value: Values[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const validate = (): Record<string, string> => {
    const next: Record<string, string> = {};
    const moneyFields: [keyof Values, string][] = [
      ['hraMonthlyRent', 'Rent'],
      ['lta', 'Leave travel allowance'],
      ['gift', 'Gift exemption'],
      ['medicalReimbursement', 'Medical reimbursement'],
      ['section80C', 'Section 80C'],
      ['section80D', 'Section 80D'],
      ['section80CCD1B', 'Section 80CCD(1B)'],
      ['section80G', 'Section 80G'],
      ['section80TTA', 'Section 80TTA'],
      ['section80E', 'Section 80E'],
      ['section80GG', 'Section 80GG'],
      ['previousEmployerIncome', 'Previous employer income'],
      ['previousEmployerTds', 'Previous employer TDS'],
      ['annualEmployerNps', 'Employer NPS'],
    ];
    for (const [key, label] of moneyFields) {
      const raw = String(values[key] ?? '').trim();
      if (!raw) continue;
      const paise = rupeesToPaise(raw);
      if (paise === null) next[key] = `Enter ${label.toLowerCase()} in rupees, like 24000 or 24000.50.`;
      else if (paise.startsWith('-')) next[key] = `${label} cannot be negative.`;
    }
    const children = values.childrenCount.trim();
    if (children && (!/^\d+$/.test(children) || Number(children) > 100)) {
      next.childrenCount = 'Enter a whole number between 0 and 100.';
    }
    if (values.hraMonthlyRent.trim() && !values.hraCity.trim()) {
      next.hraCity = 'Name the city, so the 50% or 40% rent limit can be applied.';
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.validFrom)) {
      next.validFrom = 'Choose the day these figures start to apply.';
    }
    return next;
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setServerError(null);
    setSaved(null);
    const nextErrors = validate();
    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      document.getElementById(firstError)?.focus();
      return;
    }

    const body = buildBody(values);
    const fingerprint = JSON.stringify(body);
    if (!issued.current || issued.current.body !== fingerprint) {
      issued.current = { key: newIdempotencyKey(), body: fingerprint };
    }

    setSaving(true);
    try {
      const declaration = await postJSON<SelfDeclaration>(
        '/v1/self/tds-declarations',
        body,
        issued.current.key,
      );
      setSaved(
        `Saved. These figures apply from ${declaration.validFrom} and payroll will use them from then on.`,
      );
      onSaved(declaration);
    } catch (error: any) {
      setServerError(error?.message ?? 'The declaration could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {serverError && <ErrorBanner message={serverError} />}
      {saved && (
        <Alert tone="success" role="status">
          {saved}
        </Alert>
      )}

      <Card
        title="Which tax regime?"
        subtitle="This changes how much tax is deducted every month. It is the biggest number on this form."
      >
        <div className="space-y-3">
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[var(--border)] p-3">
            <input
              id="regime-new"
              type="radio"
              name="regime"
              className="mt-1 h-4 w-4 accent-[var(--accent)]"
              checked={values.regime === 'NEW'}
              onChange={() => update('regime', 'NEW')}
            />
            <span className="text-sm">
              <span className="font-medium">The new regime</span>
              <span className="block text-xs text-[var(--muted)]">
                A lower standard deduction and no Chapter VI-A claims - 80C, 80D, 80E and the rest are
                not allowed. It suits most people who do not invest heavily. This is the default.
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[var(--border)] p-3">
            <input
              id="regime-old"
              type="radio"
              name="regime"
              className="mt-1 h-4 w-4 accent-[var(--accent)]"
              checked={values.regime === 'OLD'}
              onChange={() => update('regime', 'OLD')}
            />
            <span className="text-sm">
              <span className="font-medium">The old regime</span>
              <span className="block text-xs text-[var(--muted)]">
                A higher standard deduction, and you can claim Chapter VI-A deductions - 80C, 80D,
                80CCD(1B), 80E and the rest. It usually pays if you invest a lot, and you pay more tax
                if you do not.
              </span>
            </span>
          </label>
          {values.regime === 'OLD' && (
            <Alert tone="info">
              Under the old regime the Chapter VI-A claims below reduce your taxable income. Under the
              new regime they are kept on file but not used, so you can switch later without typing
              them again.
            </Alert>
          )}
        </div>
      </Card>

      <Card title="Which year, and from when" subtitle="A declaration applies from a day, not from whenever you typed it">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          <Select
            id="financialYear"
            label="Financial year"
            value={values.financialYear}
            onChange={(event) => update('financialYear', event.target.value)}
            options={financialYears.map((year) => ({ value: year, label: `${year} (April to March)` }))}
          />
          <Field
            id="validFrom"
            label="Applies from"
            type="date"
            value={values.validFrom}
            max={today}
            onChange={(event) => update('validFrom', event.target.value)}
            error={errors.validFrom}
            hint="Today, or an earlier day in this financial year. It cannot be in the future."
          />
        </div>
      </Card>

      <Card title="House rent" subtitle="Only matters if you receive a house rent allowance">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          <MoneyField
            id="hraMonthlyRent"
            label="Rent you pay a month"
            value={values.hraMonthlyRent}
            onChange={(value) => update('hraMonthlyRent', value)}
            error={errors.hraMonthlyRent}
            hint="The rent you actually pay. Keep the receipts."
          />
          <Field
            id="hraCity"
            label="City"
            value={values.hraCity}
            onChange={(event) => update('hraCity', event.target.value)}
            error={errors.hraCity}
            placeholder="Pune"
            hint="Delhi, Mumbai, Kolkata and Chennai get the 50% limit; every other city gets 40%."
          />
        </div>
      </Card>

      <Card title="Exempt allowances" subtitle="Reimbursements and other allowances that are not taxed">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
          <MoneyField
            id="lta"
            label="Leave travel allowance"
            value={values.lta}
            onChange={(value) => update('lta', value)}
            error={errors.lta}
            hint="Leave travel your employer reimbursed."
          />
          <MoneyField
            id="gift"
            label="Gift exemption"
            value={values.gift}
            onChange={(value) => update('gift', value)}
            error={errors.gift}
            hint="The exempt part of a gift. Gifts above ₹5,000 a year are taxed."
          />
          <MoneyField
            id="medicalReimbursement"
            label="Medical reimbursement"
            value={values.medicalReimbursement}
            onChange={(value) => update('medicalReimbursement', value)}
            error={errors.medicalReimbursement}
            hint="Bills your employer reimbursed."
          />
        </div>
      </Card>

      <Card
        title="Chapter VI-A claims"
        subtitle="Old regime only, except the employer NPS contribution, which counts in both"
      >
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
          <MoneyField
            id="section80C"
            label="80C - EPF, ELSS, insurance"
            value={values.section80C}
            onChange={(value) => update('section80C', value)}
            error={errors.section80C}
            hint="Capped at ₹1,50,000 a year."
          />
          <MoneyField
            id="section80D"
            label="80D - health insurance"
            value={values.section80D}
            onChange={(value) => update('section80D', value)}
            error={errors.section80D}
            hint="Your premium, and any check-up, within the limit for your age."
          />
          <MoneyField
            id="section80CCD1B"
            label="80CCD(1B) - your own NPS"
            value={values.section80CCD1B}
            onChange={(value) => update('section80CCD1B', value)}
            error={errors.section80CCD1B}
            hint="Capped at ₹50,000 a year. Old regime only."
          />
          <MoneyField
            id="section80G"
            label="80G - donations"
            value={values.section80G}
            onChange={(value) => update('section80G', value)}
            error={errors.section80G}
            hint="Only to approved funds, and only the eligible amount."
          />
          <MoneyField
            id="section80TTA"
            label="80TTA - savings interest"
            value={values.section80TTA}
            onChange={(value) => update('section80TTA', value)}
            error={errors.section80TTA}
            hint="Interest on your savings account. Capped at ₹10,000."
          />
          <MoneyField
            id="section80E"
            label="80E - education loan interest"
            value={values.section80E}
            onChange={(value) => update('section80E', value)}
            error={errors.section80E}
            hint="No cap, for eight years."
          />
          <MoneyField
            id="section80GG"
            label="80GG - rent without HRA"
            value={values.section80GG}
            onChange={(value) => update('section80GG', value)}
            error={errors.section80GG}
            hint="Only if you pay rent and receive no house rent allowance."
          />
          <MoneyField
            id="annualEmployerNps"
            label="Employer NPS contribution"
            value={values.annualEmployerNps}
            onChange={(value) => update('annualEmployerNps', value)}
            error={errors.annualEmployerNps}
            hint="What your employer puts into NPS for you. Allowed in both regimes."
          />
        </div>
      </Card>

      <Card title="A previous employer" subtitle="Only if you joined us part-way through the year">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
          <MoneyField
            id="previousEmployerIncome"
            label="Their salary for the year"
            value={values.previousEmployerIncome}
            onChange={(value) => update('previousEmployerIncome', value)}
            error={errors.previousEmployerIncome}
            hint="What they paid you before you joined."
          />
          <MoneyField
            id="previousEmployerTds"
            label="Tax they already took"
            value={values.previousEmployerTds}
            onChange={(value) => update('previousEmployerTds', value)}
            error={errors.previousEmployerTds}
            hint="The tax they deducted. It is set against your tax for the year."
          />
          <Field
            id="childrenCount"
            label="Number of children"
            inputMode="numeric"
            value={values.childrenCount}
            onChange={(event) => update('childrenCount', event.target.value.replace(/\D/g, ''))}
            error={errors.childrenCount}
            hint="Used for the education and hostel exemption. Two is the usual limit."
          />
        </div>
      </Card>

      <Button type="submit" loading={saving}>
        Send my declaration
      </Button>
    </form>
  );
}
