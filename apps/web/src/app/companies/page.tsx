'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Select } from '@/components/ui/Select';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { formatDateTime } from '@/lib/format';
import {
  applyDevIdentity,
  createCompany,
  fetchPlatformTenants,
  fetchTenants,
  switchTenant,
  type CreateCompanyBody,
  type CycleKind,
  type TenantSummary,
} from '@/lib/session.client';

/**
 * THE COMPANIES A PLATFORM OPERATOR ADMINS.
 *
 * One operator, many companies. The page has two halves and they are for
 * two different jobs:
 *
 *   1. the LIST - the companies this operator may enter, with the headcount
 *      and the last payroll run of each, and a way into each of them;
 *
 *   2. the FORM - a new company, with the facts the API needs to provision
 *      one: a name, the states it operates in (the statutory deductions
 *      follow from them), and the payroll cycle it runs on.
 *
 * The rules the page keeps:
 *
 *  - A company is named, never numbered. A uuid is a machine's handle on a
 *    company; it says nothing to the person reading it, so it is not
 *    printed as a label anywhere on this page.
 *
 *  - A status is a WORD. "Pending approval", not PENDING_APPROVAL.
 *
 *  - A date is a DATE. The API sends an instant; a person wants the day.
 *
 *  - An ordinary administrator gets an explanation, not a form they cannot
 *    use: company administration is an operator's power, and the API would
 *    refuse the request anyway.
 */
type PageState =
  | { status: 'loading' }
  | { status: 'operator'; companies: TenantSummary[]; current: string }
  | { status: 'not-operator' }
  | { status: 'error'; message: string };

interface FieldErrors {
  name?: string;
  states?: string;
  anchorDay?: string;
  payDay?: string;
}

const CYCLE_OPTIONS: { value: CycleKind; label: string }[] = [
  { value: 'CALENDAR_MONTH', label: 'Calendar month' },
  { value: 'ANCHOR_DAY', label: 'Anchor day' },
];

function messageOf(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

/** A whole day of the month: 1 to 31, and nothing else. */
function isDayOfMonth(value: string): boolean {
  const day = Number(value);
  return Number.isInteger(day) && day >= 1 && day <= 31;
}

export default function CompaniesPage() {
  const [page, setPage] = useState<PageState>({ status: 'loading' });
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; reused: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState('');
  const [legalEntityName, setLegalEntityName] = useState('');
  const [states, setStates] = useState('');
  const [payrollStartDate, setPayrollStartDate] = useState('');
  const [cycleKind, setCycleKind] = useState<CycleKind>('CALENDAR_MONTH');
  const [anchorDay, setAnchorDay] = useState('');
  const [payDay, setPayDay] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});

  const formRef = useRef<HTMLFormElement>(null);

  const loadCompanies = useCallback(async (current: string) => {
    const body = await fetchPlatformTenants();
    setPage({ status: 'operator', companies: body.items ?? [], current });
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const identity = await fetchTenants();
        if (cancelled) return;
        if (!identity || identity.operator !== true) {
          setPage({ status: 'not-operator' });
          return;
        }
        const body = await fetchPlatformTenants();
        if (cancelled) return;
        setPage({ status: 'operator', companies: body.items ?? [], current: identity.current });
      } catch (reason: unknown) {
        if (!cancelled) {
          setPage({ status: 'error', message: messageOf(reason, 'The companies could not be read.') });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // After a failed submit the focus goes to the FIRST thing that is wrong.
  // The reader is told where the problem is by the focus itself, not only
  // by a red border they have to go looking for.
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    const first = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    first?.focus();
  }, [errors]);

  const enter = async (company: TenantSummary) => {
    setSwitchError(null);
    try {
      const result = await switchTenant(company.tenantId);
      applyDevIdentity(result);
      // A full reload: the server re-bound the session, and nothing of the
      // previous company may survive the move.
      window.location.assign('/');
    } catch (reason: unknown) {
      setSwitchError(messageOf(reason, 'That company could not be entered.'));
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setCreateError(null);
    setCreated(null);

    const next: FieldErrors = {};
    if (name.trim().length === 0) next.name = 'Company name is required.';

    const codes = states
      .split(',')
      .map((code) => code.trim().toUpperCase())
      .filter(Boolean);
    if (codes.length === 0) {
      next.states = 'At least one state is required.';
    } else {
      const bad = codes.find((code) => !/^[A-Z]{2}$/.test(code));
      if (bad) next.states = `"${bad}" is not a two-letter state code, e.g. MH, KA or TN.`;
    }

    if (cycleKind === 'ANCHOR_DAY') {
      if (anchorDay.trim().length === 0) {
        next.anchorDay = 'Anchor day is required for an anchor-day cycle.';
      } else if (!isDayOfMonth(anchorDay)) {
        next.anchorDay = 'Anchor day must be a whole day of the month, between 1 and 31.';
      }
    }
    if (payDay.trim().length > 0 && !isDayOfMonth(payDay)) {
      next.payDay = 'Pay day must be a whole day of the month, between 1 and 31.';
    }

    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const body: CreateCompanyBody = { name: name.trim(), states: codes };
    if (legalEntityName.trim().length > 0) body.legalEntityName = legalEntityName.trim();
    if (payrollStartDate) body.payrollStartDate = payrollStartDate;
    const cycle: NonNullable<CreateCompanyBody['cycle']> = { kind: cycleKind };
    if (cycleKind === 'ANCHOR_DAY') cycle.anchorDay = Number(anchorDay);
    if (payDay.trim().length > 0) cycle.payDay = Number(payDay);
    body.cycle = cycle;

    setSaving(true);
    try {
      const result = await createCompany(body);
      setCreated({ name: result.name, reused: result.reused });
      setErrors({});
      setName('');
      setLegalEntityName('');
      setStates('');
      setPayrollStartDate('');
      setAnchorDay('');
      setPayDay('');
      if (page.status === 'operator') {
        await loadCompanies(page.current).catch(() => {
          /* the list stays as it was; the answer above still says what happened */
        });
      }
    } catch (reason: unknown) {
      setCreateError(messageOf(reason, 'The company could not be created.'));
    } finally {
      setSaving(false);
    }
  };

  if (page.status === 'loading') {
    return (
      <div>
        <PageHeader title="Companies" subtitle="The companies one operator administers" />
        <p className="text-sm text-[var(--muted)]">Loading your companies…</p>
      </div>
    );
  }

  if (page.status === 'error') {
    return (
      <div>
        <PageHeader title="Companies" subtitle="The companies one operator administers" />
        <ErrorBanner message={page.message} />
      </div>
    );
  }

  if (page.status === 'not-operator') {
    return (
      <div>
        <PageHeader title="Companies" subtitle="The companies one operator administers" />
        <EmptyState
          title="Company administration is for platform operators"
          description="Your account administers one company. Creating companies, and entering a company other than your own, are powers a platform operator holds - and this account holds none of them."
          action={
            <Link
              href="/"
              className="inline-flex min-h-[44px] items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-medium hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            >
              Back to the dashboard
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Companies"
        subtitle="The companies you administer. Enter one to work in it."
      />

      {switchError ? <ErrorBanner message={switchError} /> : null}

      <Card title="Your companies" subtitle="Where your headcount is, and how the last payroll run went.">
        {page.companies.length === 0 ? (
          <EmptyState
            title="No companies yet"
            description="Create the first one below and it will be provisioned with a starter kit: legal entity, work locations, departments, designations, shifts and a salary structure."
          />
        ) : (
          <Table>
            <THead>
              <TR>
                <TH>Company</TH>
                <TH align="right">Headcount</TH>
                <TH>Last payroll run</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {page.companies.map((company) => (
                <TR key={company.tenantId}>
                  <TD className="font-medium">
                    <span className="flex flex-wrap items-center gap-2">
                      {company.tenantName || 'Unnamed company'}
                      {company.tenantId === page.current ? (
                        <StatusBadge status="ACTIVE" label="Current company" />
                      ) : null}
                    </span>
                  </TD>
                  <TD align="right" className="tabular-nums">
                    {company.headcount}
                  </TD>
                  <TD>
                    {company.lastRunStatus ? (
                      <span className="flex flex-col items-start gap-1">
                        <StatusBadge status={company.lastRunStatus} />
                        {company.lastRunAt ? (
                          <span className="text-xs text-[var(--muted)]">
                            {formatDateTime(company.lastRunAt)}
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="text-xs text-[var(--muted)]">No payroll run yet</span>
                    )}
                  </TD>
                  <TD>
                    <Button
                      variant="secondary"
                      size="sm"
                      title={`Enter ${company.tenantName || 'this company'}`}
                      onClick={() => void enter(company)}
                    >
                      Switch to
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Card>

      <Card title="Add a company" subtitle="The facts the API needs to provision one.">
        {createError ? (
          <div className="mb-3">
            <ErrorBanner message={createError} />
          </div>
        ) : null}
        {created ? (
          <div className="mb-3">
            <Alert tone={created.reused ? 'info' : 'success'} role="status">
              {created.reused
                ? `${created.name} already existed - nothing was created.`
                : `${created.name} was created.`}
            </Alert>
          </div>
        ) : null}

        <form ref={formRef} onSubmit={submit} noValidate>
          <Field
            label="Company name"
            required
            value={name}
            error={errors.name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Acme Industries Pvt Ltd"
          />
          <Field
            label="Legal entity name"
            value={legalEntityName}
            hint="Defaults to the company name when it is left empty."
            onChange={(event) => setLegalEntityName(event.target.value)}
            placeholder="Acme Industries Private Limited"
          />
          <Field
            label="States"
            required
            value={states}
            error={errors.states}
            hint="Two-letter codes, comma separated - MH, KA, TN."
            onChange={(event) => setStates(event.target.value)}
            placeholder="MH, KA"
          />
          <Field label="Payroll start date">
            <input
              type="date"
              className="input"
              value={payrollStartDate}
              onChange={(event) => setPayrollStartDate(event.target.value)}
            />
          </Field>
          <Select
            label="Cycle kind"
            value={cycleKind}
            options={CYCLE_OPTIONS}
            onChange={(event) => setCycleKind(event.target.value as CycleKind)}
          />
          {cycleKind === 'ANCHOR_DAY' ? (
            <Field
              label="Anchor day"
              required
              type="number"
              min={1}
              max={31}
              value={anchorDay}
              error={errors.anchorDay}
              onChange={(event) => setAnchorDay(event.target.value)}
            />
          ) : null}
          <Field
            label="Pay day"
            type="number"
            min={1}
            max={31}
            value={payDay}
            error={errors.payDay}
            hint="Optional. The day of the month the payroll is paid."
            onChange={(event) => setPayDay(event.target.value)}
          />
          <Button type="submit" loading={saving} className="mt-1">
            Create company
          </Button>
        </form>
      </Card>
    </div>
  );
}
