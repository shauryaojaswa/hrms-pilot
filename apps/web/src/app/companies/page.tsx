'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Building2, RefreshCw, X } from 'lucide-react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { ClientPortalLoginsPanel } from './client-portal-panel';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Select } from '@/components/ui/Select';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { formatDateTime } from '@/lib/format';
import {
  applyDevIdentity,
  createCompany,
  deleteCompany,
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
 * Two jobs on one screen:
 *   1. see and enter the companies this operator administers (search, key
 *      numbers, where each company's last payroll run stands);
 *   2. provision a new company with its starter kit.
 *
 * Rules the screen keeps:
 *   - a company is named, never numbered (no uuid printed as a label);
 *   - a status is a word via StatusBadge;
 *   - a signed-out visitor is told to sign in, never told "your account
 *     administers one company" (which is what a null 401 answer used to say);
 *   - state codes are picked by state NAME with clickable chips, not typed
 *     blind as comma-separated two-letter codes.
 */
type PageState =
  | { status: 'loading' }
  | { status: 'operator'; companies: TenantSummary[]; current: string }
  | { status: 'not-operator' }
  | { status: 'sign-in' }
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

/** All 36 Indian states and union territories with their two-letter codes. */
const INDIAN_STATES: ReadonlyArray<{ code: string; name: string }> = [
  { code: 'AP', name: 'Andhra Pradesh' },
  { code: 'AR', name: 'Arunachal Pradesh' },
  { code: 'AS', name: 'Assam' },
  { code: 'BR', name: 'Bihar' },
  { code: 'CG', name: 'Chhattisgarh' },
  { code: 'GA', name: 'Goa' },
  { code: 'GJ', name: 'Gujarat' },
  { code: 'HR', name: 'Haryana' },
  { code: 'HP', name: 'Himachal Pradesh' },
  { code: 'JH', name: 'Jharkhand' },
  { code: 'KA', name: 'Karnataka' },
  { code: 'KL', name: 'Kerala' },
  { code: 'MP', name: 'Madhya Pradesh' },
  { code: 'MH', name: 'Maharashtra' },
  { code: 'MN', name: 'Manipur' },
  { code: 'ML', name: 'Meghalaya' },
  { code: 'MZ', name: 'Mizoram' },
  { code: 'NL', name: 'Nagaland' },
  { code: 'OD', name: 'Odisha' },
  { code: 'PB', name: 'Punjab' },
  { code: 'RJ', name: 'Rajasthan' },
  { code: 'SK', name: 'Sikkim' },
  { code: 'TN', name: 'Tamil Nadu' },
  { code: 'TS', name: 'Telangana' },
  { code: 'TR', name: 'Tripura' },
  { code: 'UP', name: 'Uttar Pradesh' },
  { code: 'UK', name: 'Uttarakhand' },
  { code: 'WB', name: 'West Bengal' },
  { code: 'AN', name: 'Andaman and Nicobar Islands' },
  { code: 'CH', name: 'Chandigarh' },
  { code: 'DD', name: 'Dadra and Nagar Haveli and Daman and Diu' },
  { code: 'DL', name: 'Delhi (NCT)' },
  { code: 'JK', name: 'Jammu and Kashmir' },
  { code: 'LA', name: 'Ladakh' },
  { code: 'LD', name: 'Lakshadweep' },
  { code: 'PY', name: 'Puducherry' },
];

const LEGAL_SUFFIX = /^(pvt|private|ltd|limited|llp|inc|corp|corporation|co|company)\.?$/i;

function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const meaningful = words.filter((w, i) => i === 0 || !LEGAL_SUFFIX.test(w));
  const pick = meaningful.length > 0 ? meaningful : words;
  if (pick.length === 0) return '—';
  if (pick.length === 1) return pick[0]!.slice(0, 2).toUpperCase();
  return `${pick[0]![0]!}${pick[1]![0]!}`.toUpperCase();
}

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
  const [listError, setListError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; reused: boolean; tenantId: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{ tenantId: string; name: string } | null>(null);
  const [portalTenant, setPortalTenant] = useState<{ tenantId: string; name: string } | null>(null);
  const [deletePassword, setDeletePassword] = useState('');
  const [deletingCompany, setDeletingCompany] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletedNotice, setDeletedNotice] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [legalEntityName, setLegalEntityName] = useState('');
  const [selectedStates, setSelectedStates] = useState<string[]>([]);
  const [stateQuery, setStateQuery] = useState('');
  const [payrollStartDate, setPayrollStartDate] = useState('');
  const [cycleKind, setCycleKind] = useState<CycleKind>('CALENDAR_MONTH');
  const [anchorDay, setAnchorDay] = useState('');
  const [payDay, setPayDay] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});

  const formRef = useRef<HTMLFormElement>(null);
  const deletePanelRef = useRef<HTMLDivElement>(null);
  const deletePasswordRef = useRef<HTMLInputElement>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);

  const loadInitial = useCallback(async () => {
    setPage({ status: 'loading' });
    try {
      const identity = await fetchTenants();
      if (!identity) {
        setPage({ status: 'sign-in' });
        return;
      }
      if (identity.operator !== true) {
        setPage({ status: 'not-operator' });
        return;
      }
      const body = await fetchPlatformTenants();
      setPage({ status: 'operator', companies: body.items ?? [], current: identity.current });
    } catch (reason: unknown) {
      setPage({ status: 'error', message: messageOf(reason, 'The companies could not be read.') });
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // After a successful delete we do a full reload so the top-bar Company
  // switcher drops the closed company too; carry the confirmation banner
  // across that reload via a one-shot query parameter.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const deletedName = params.get('deleted');
    if (deletedName) {
      setDeletedNotice(`Company "${deletedName}" was deleted and closed.`);
      window.history.replaceState(null, '', '/companies');
    }
  }, []);

  // After a failed submit the focus goes to the FIRST thing that is wrong.
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    const first = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    first?.focus();
  }, [errors]);

  // The confirmation panel renders above the list. On a phone (or after
  // scrolling down a long list) it opens off-screen; bring it into view and
  // move focus into the password field so opening Delete always shows feedback.
  useEffect(() => {
    if (!deleteTarget) return;
    const raf = window.requestAnimationFrame(() => {
      deletePanelRef.current?.scrollIntoView({ block: 'start' });
      deletePasswordRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
    // Only re-run when a different target opens, not on each keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deleteTarget?.tenantId]);

  const clearFieldError = (key: keyof FieldErrors) => {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const refreshList = async () => {
    setRefreshing(true);
    setListError(null);
    try {
      const body = await fetchPlatformTenants();
      setPage((prev) => (prev.status === 'operator' ? { ...prev, companies: body.items ?? [] } : prev));
    } catch (reason: unknown) {
      setListError(messageOf(reason, 'The company list could not be refreshed.'));
    } finally {
      setRefreshing(false);
    }
  };

  const enterCompany = async (tenantId: string) => {
    if (switchingId !== null) return;
    setSwitchError(null);
    setSwitchingId(tenantId);
    try {
      const result = await switchTenant(tenantId);
      applyDevIdentity(result);
      // A full reload: the server re-bound the session, and nothing of the
      // previous company may survive the move.
      window.location.assign('/');
    } catch (reason: unknown) {
      setSwitchError(messageOf(reason, 'That company could not be entered.'));
      setSwitchingId(null);
    }
  };

  const openDeleteConfirm = (company: TenantSummary) => {
    if (!deleteTarget) {
      deleteTriggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setDeleteError(null);
    setDeletedNotice(null);
    setDeletePassword('');
    setPortalTenant(null);
    setDeleteTarget({ tenantId: company.tenantId, name: company.tenantName || 'Unnamed company' });
  };

  const openPortalLogins = (company: TenantSummary) => {
    setDeleteTarget(null);
    setDeletePassword('');
    setDeleteError(null);
    setPortalTenant({ tenantId: company.tenantId, name: company.tenantName || 'Unnamed company' });
  };

  const cancelDeleteCompany = () => {
    if (deletingCompany) return;
    const restoreFocus = deleteTriggerRef.current;
    setDeleteTarget(null);
    setDeletePassword('');
    setDeleteError(null);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        if (restoreFocus.isConnected) restoreFocus.focus();
      });
    }
  };

  const confirmDeleteCompany = async () => {
    if (!deleteTarget || !deletePassword || deletingCompany) return;
    const target = deleteTarget;
    const password = deletePassword;
    if (!window.confirm(`Permanently remove company "${target.name}" from your workspace? Password verification is required.`)) {
      return;
    }
    setDeletingCompany(true);
    setDeleteError(null);
    try {
      await deleteCompany(target.tenantId, password);
      setDeleteTarget(null);
      setDeletedNotice(`Company "${target.name}" was deleted and closed.`);
      // Full reload so the top-bar Company switcher and any tenant session
      // state are rebuilt from the server without the closed company.
      window.location.assign(`/companies?deleted=${encodeURIComponent(target.name)}`);
    } catch (reason: unknown) {
      setDeleteError(messageOf(reason, 'The company could not be deleted.'));
    } finally {
      setDeletePassword('');
      setDeletingCompany(false);
    }
  };

  const toggleState = (code: string) => {
    setSelectedStates((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]));
    clearFieldError('states');
  };

  const filteredStates = useMemo(() => {
    const q = stateQuery.trim().toLowerCase();
    if (!q) return INDIAN_STATES;
    return INDIAN_STATES.filter((s) => s.name.toLowerCase().includes(q) || s.code.toLowerCase().includes(q));
  }, [stateQuery]);

  const stateNameByCode = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of INDIAN_STATES) m.set(s.code, s.name);
    return m;
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setCreateError(null);
    setCreated(null);

    const next: FieldErrors = {};
    const trimmedName = name.trim();
    if (trimmedName.length === 0) next.name = 'Company name is required.';
    else if (trimmedName.length > 120) next.name = 'Company name must be 120 characters or fewer.';

    const codes = [...new Set(selectedStates)].sort();
    if (codes.length === 0) {
      next.states = 'Select at least one state or union territory.';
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

    const body: CreateCompanyBody = { name: trimmedName, states: codes };
    if (legalEntityName.trim().length > 0) body.legalEntityName = legalEntityName.trim();
    if (payrollStartDate) body.payrollStartDate = payrollStartDate;
    const cycle: NonNullable<CreateCompanyBody['cycle']> = { kind: cycleKind };
    if (cycleKind === 'ANCHOR_DAY') cycle.anchorDay = Number(anchorDay);
    if (payDay.trim().length > 0) cycle.payDay = Number(payDay);
    body.cycle = cycle;

    setSaving(true);
    try {
      const result = await createCompany(body);
      setCreated({ name: result.name, reused: result.reused, tenantId: result.tenantId });
      setErrors({});
      setName('');
      setLegalEntityName('');
      setSelectedStates([]);
      setStateQuery('');
      setPayrollStartDate('');
      setCycleKind('CALENDAR_MONTH');
      setAnchorDay('');
      setPayDay('');
      setListError(null);
      try {
        const latest = await fetchPlatformTenants();
        setPage((prev) => (prev.status === 'operator' ? { ...prev, companies: latest.items ?? [] } : prev));
      } catch {
        setListError('The company was saved, but the list below could not refresh. Use Refresh to update it.');
      }
    } catch (reason: unknown) {
      setCreateError(messageOf(reason, 'The company could not be created.'));
    } finally {
      setSaving(false);
    }
  };

  if (page.status === 'loading') {
    return (
      <div className="space-y-5" aria-busy="true">
        <PageHeader title="Companies" subtitle="The companies you administer. Enter one to work in it." />
        <p className="sr-only" role="status">Loading your companies…</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-hidden>
          <div className="card h-20 animate-pulse bg-[var(--background)]" />
          <div className="card h-20 animate-pulse bg-[var(--background)]" />
          <div className="card h-20 animate-pulse bg-[var(--background)]" />
        </div>
        <div className="card h-64 animate-pulse bg-[var(--background)]" aria-hidden />
      </div>
    );
  }

  if (page.status === 'error') {
    return (
      <div className="space-y-4">
        <PageHeader title="Companies" subtitle="The companies you administer. Enter one to work in it." />
        <ErrorBanner message={page.message} onRetry={() => void loadInitial()} />
      </div>
    );
  }

  if (page.status === 'sign-in') {
    return (
      <div className="space-y-4">
        <PageHeader title="Companies" subtitle="Sign in to view and manage your companies." />
        <Card title="Sign in to manage companies" subtitle="Your session is not active in this browser">
          <p className="mb-4 text-sm text-[var(--muted)]">
            Sign in with your work account to see the companies you administer and switch between them. Your password is entered only on your work sign-in page.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/login"
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            >
              Go to sign in
            </Link>
            <Link href="/" className="text-sm font-medium text-[var(--accent)] hover:underline">
              Back to dashboard
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  if (page.status === 'not-operator') {
    return (
      <div>
        <PageHeader title="Companies" subtitle="The companies one operator administers" />
        <EmptyState
          icon={<Building2 aria-hidden className="h-6 w-6" strokeWidth={1.75} />}
          title="Company administration is for platform operators"
          description="Your account administers one company. Creating companies, and entering a company other than your own, are powers a platform operator holds - and this account holds none of them."
          action={
            <div className="flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/client"
                className="inline-flex min-h-[44px] items-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                Go to My Company
              </Link>
              <Link
                href="/"
                className="inline-flex min-h-[44px] items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-medium hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                Back to the dashboard
              </Link>
            </div>
          }
        />
      </div>
    );
  }

  const companies = page.companies;
  const totalHeadcount = companies.reduce((sum, c) => sum + (Number.isFinite(c.headcount) ? c.headcount : 0), 0);
  const failedRuns = companies.filter((c) => c.lastRunStatus === 'FAILED').length;
  const q = query.trim().toLowerCase();
  const visibleCompanies = q
    ? companies.filter((c) => (c.tenantName || '').toLowerCase().includes(q))
    : companies;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Companies"
        subtitle="Switch between the companies you administer, or add a new one."
        actions={
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw aria-hidden className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} strokeWidth={1.75} />}
            loading={refreshing}
            onClick={() => void refreshList()}
          >
            Refresh
          </Button>
        }
      />

      {/* Portfolio at a glance — real numbers from the companies list only */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-label="Company summary">
        <div className="card p-4">
          <p className="text-xs font-medium text-[var(--muted)]">Companies you administer</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-[var(--text)]">{companies.length}</p>
        </div>
        <div className="card p-4">
          <p className="text-xs font-medium text-[var(--muted)]">Total headcount</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-[var(--text)]">{totalHeadcount.toLocaleString('en-IN')}</p>
        </div>
        <div className="card p-4">
          <p className="text-xs font-medium text-[var(--muted)]">Failed payroll runs</p>
          <p className={`mt-1 text-xl font-semibold tabular-nums ${failedRuns > 0 ? 'text-[var(--danger)]' : 'text-[var(--text)]'}`}>
            {failedRuns}
          </p>
        </div>
      </div>

      {switchError ? <ErrorBanner message={switchError} /> : null}
      {deletedNotice ? (
        <Alert tone="success" role="status" className="mb-1">
          {deletedNotice}
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
        <div className="min-w-0 xl:col-span-8 space-y-5">
          {deleteTarget ? (
            <Card
              title={`Delete company "${deleteTarget.name}"?`}
              subtitle="Password-protected confirmation"
            >
              <div
                ref={deletePanelRef}
                role="dialog"
                aria-modal="false"
                aria-label={`Delete company ${deleteTarget.name} confirmation`}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    cancelDeleteCompany();
                  }
                }}
                className="scroll-mt-28 rounded-lg border border-[var(--danger-border)] bg-[var(--surface)] p-3.5"
              >
                <p className="mb-3 text-sm text-[var(--text)]">
                  {`Delete company "${deleteTarget.name}"? The company will be closed and removed from your company list and company switcher for all operators. Active login sessions to it are revoked immediately and no one can open it or run payroll on it. Your login password is required.`}
                </p>
                <p className="mb-3 text-xs text-[var(--muted)]">
                  Statutory and audit records are retained for compliance.
                </p>
                {deleteError ? (
                  <div className="mb-3">
                    <ErrorBanner message={deleteError} />
                  </div>
                ) : null}
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void confirmDeleteCompany();
                  }}
                >
                  <label htmlFor="delete-company-password" className="label">
                    Your login password
                  </label>
                  <input
                    ref={deletePasswordRef}
                    id="delete-company-password"
                    type="password"
                    autoComplete="current-password"
                    className="input mb-3"
                    maxLength={256}
                    value={deletePassword}
                    disabled={deletingCompany}
                    onChange={(event) => setDeletePassword(event.target.value)}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="submit"
                      variant="danger"
                      size="sm"
                      className="min-h-[44px]"
                      loading={deletingCompany}
                      disabled={!deletePassword || deletingCompany}
                    >
                      Confirm delete company
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="min-h-[44px]"
                      disabled={deletingCompany}
                      onClick={cancelDeleteCompany}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              </div>
            </Card>
          ) : null}

          <Card
            title="Your companies"
            subtitle="Where your headcount is, and how the last payroll run went."
          >
            <p className="mb-3 text-xs text-[var(--muted)]">
              Delete company closes a company and removes access for all operators. Statutory and audit records are retained for compliance. Deleting a company requires your login password.
            </p>
            {listError ? (
              <div className="mb-3">
                <ErrorBanner message={listError} onRetry={() => void refreshList()} />
              </div>
            ) : null}

            {companies.length === 0 ? (
              <EmptyState
                icon={<Building2 aria-hidden className="h-6 w-6" strokeWidth={1.75} />}
                title="No companies yet"
                description="Create the first one using the Add a company form and it will be provisioned with a starter kit: legal entity, work locations, departments, designations, shifts and a salary structure."
              />
            ) : (
              <>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="relative min-w-0 flex-1 sm:max-w-xs">
                    <label htmlFor="company-search" className="sr-only">Search companies</label>
                    <input
                      id="company-search"
                      type="search"
                      className="input pr-9"
                      placeholder="Search companies…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    {query ? (
                      <button
                        type="button"
                        aria-label="Clear company search"
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--muted)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        onClick={() => setQuery('')}
                      >
                        <X aria-hidden className="h-4 w-4" strokeWidth={1.75} />
                      </button>
                    ) : null}
                  </div>
                  {q ? (
                    <p className="text-xs text-[var(--muted)]" role="status">
                      Showing {visibleCompanies.length} of {companies.length}
                    </p>
                  ) : null}
                </div>

                {visibleCompanies.length === 0 ? (
                  <EmptyState
                    title="No matching companies"
                    description={`No company name matches "${query.trim()}".`}
                    action={<Button variant="secondary" size="sm" onClick={() => setQuery('')}>Clear search</Button>}
                  />
                ) : (
                  <>
                  {/* Mobile (<768px): clean stacked cards so company name, status and action button are never clipped */}
                  <ul className="space-y-3 md:hidden" aria-label="Companies on mobile">
                    {visibleCompanies.map((company) => {
                      const isCurrent = company.tenantId === page.current;
                      const label = company.tenantName || 'Unnamed company';
                      return (
                        <li key={company.tenantId} className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5">
                          <div className="flex items-start gap-3">
                            <span
                              aria-hidden
                              className="mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--info-bg)] text-xs font-semibold text-[var(--info-text)]"
                            >
                              {initialsOf(label)}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="font-medium break-words text-[var(--text)]">{label}</p>
                              {isCurrent ? (
                                <span className="mt-1.5 inline-block"><StatusBadge status="ACTIVE" label="Current" /></span>
                              ) : null}
                              {company.createdAt ? (
                                <p className="mt-1 text-xs text-[var(--muted)]">
                                  Added {formatDateTime(company.createdAt).split(',')[0]}
                                </p>
                              ) : null}
                            </div>
                          </div>

                          <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-[var(--background)] p-2.5 text-xs">
                            <div>
                              <dt className="text-[var(--muted)]">Headcount</dt>
                              <dd className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--text)]">
                                {(company.headcount ?? 0).toLocaleString('en-IN')}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[var(--muted)]">Last payroll run</dt>
                              <dd className="mt-1">
                                {company.lastRunStatus ? (
                                  <StatusBadge status={company.lastRunStatus} />
                                ) : (
                                  <span className="text-[var(--muted)]">No payroll run yet</span>
                                )}
                              </dd>
                            </div>
                          </dl>
                          {company.lastRunAt ? (
                            <p className="mt-1.5 text-xs text-[var(--muted)]">{formatDateTime(company.lastRunAt)}</p>
                          ) : null}

                          <div className="mt-3 flex flex-col gap-2">
                            {isCurrent ? (
                              <Link
                                href="/"
                                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                              >
                                Open dashboard
                              </Link>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                className="min-h-[44px] w-full justify-center"
                                loading={switchingId === company.tenantId}
                                disabled={switchingId !== null}
                                onClick={() => void enterCompany(company.tenantId)}
                              >
                                Switch to
                              </Button>
                            )}
                            <Button
                              variant="secondary"
                              size="sm"
                              aria-label={`Client portal login ${label}`}
                              className="min-h-[44px] w-full justify-center"
                              onClick={() => openPortalLogins(company)}
                            >
                              Client portal login
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label="Delete company"
                              data-tenant-id={company.tenantId}
                              title={`Delete ${label}`}
                              disabled={deletingCompany}
                              className="min-h-[44px] w-full justify-center text-[var(--danger)] hover:bg-[var(--danger-bg)]"
                              onClick={() => openDeleteConfirm(company)}
                            >
                              Delete company
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>

                  {/* Tablet / desktop (>=768px): full table */}
                  <div className="hidden md:block">
                  <Table label="Companies you administer">
                    <THead>
                      <TR>
                        <TH>Company</TH>
                        <TH align="right">Headcount</TH>
                        <TH>Last payroll run</TH>
                        <TH align="right"><span className="sr-only">Actions</span></TH>
                      </TR>
                    </THead>
                    <TBody>
                      {visibleCompanies.map((company) => {
                        const isCurrent = company.tenantId === page.current;
                        const label = company.tenantName || 'Unnamed company';
                        return (
                          <TR key={company.tenantId}>
                            <TD className="max-w-[280px]">
                              <div className="flex items-start gap-3">
                                <span
                                  aria-hidden
                                  className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--info-bg)] text-xs font-semibold text-[var(--info-text)]"
                                >
                                  {initialsOf(label)}
                                </span>
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="font-medium break-words text-[var(--text)]">{label}</span>
                                    {isCurrent ? <StatusBadge status="ACTIVE" label="Current company" /> : null}
                                  </div>
                                  {company.createdAt ? (
                                    <p className="mt-0.5 text-xs text-[var(--muted)]">
                                      Added {formatDateTime(company.createdAt).split(',')[0]}
                                    </p>
                                  ) : null}
                                </div>
                              </div>
                            </TD>
                            <TD align="right" className="tabular-nums">
                              {(company.headcount ?? 0).toLocaleString('en-IN')}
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
                            <TD align="right">
                              <div className="flex flex-wrap items-center justify-end gap-1.5">
                                {isCurrent ? (
                                  <Link
                                    href="/"
                                    className="inline-flex min-h-[34px] items-center justify-center rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--accent)] hover:bg-[var(--info-bg)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                                  >
                                    Open dashboard
                                  </Link>
                                ) : (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    className="min-h-[34px]"
                                    title={`Switch to ${label}`}
                                    loading={switchingId === company.tenantId}
                                    disabled={switchingId !== null}
                                    onClick={() => void enterCompany(company.tenantId)}
                                  >
                                    Switch to
                                  </Button>
                                )}
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  aria-label={`Client portal login ${label}`}
                                  onClick={() => openPortalLogins(company)}
                                >
                                  Client portal login
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  aria-label="Delete company"
                                  data-tenant-id={company.tenantId}
                                  title={`Delete ${label}`}
                                  disabled={deletingCompany}
                                  className="min-h-[34px] text-[var(--danger)] hover:bg-[var(--danger-bg)]"
                                  onClick={() => openDeleteConfirm(company)}
                                >
                                  Delete
                                </Button>
                              </div>
                            </TD>
                          </TR>
                        );
                      })}
                    </TBody>
                  </Table>
                  </div>
                  </>
                )}
              </>
            )}
          </Card>
        </div>

        <div className="min-w-0 xl:col-span-4">
          <Card
            title="Add a company"
            subtitle="Creates a new company with its starter kit so you can onboard people straight away."
          >
            {createError ? (
              <div className="mb-3">
                <ErrorBanner message={createError} />
              </div>
            ) : null}
            {created ? (
              <div className="mb-4">
                <Alert
                  tone={created.reused ? 'info' : 'success'}
                  role="status"
                  action={
                    <Button
                      size="sm"
                      variant={created.reused ? 'secondary' : 'primary'}
                      loading={switchingId === created.tenantId}
                      onClick={() => void enterCompany(created.tenantId)}
                    >
                      Enter company
                    </Button>
                  }
                >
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
                maxLength={120}
                value={name}
                error={errors.name}
                onChange={(event) => {
                  setName(event.target.value);
                  clearFieldError('name');
                }}
                placeholder="Acme Industries Pvt Ltd"
              />
              <Field
                label="Legal entity name"
                value={legalEntityName}
                maxLength={120}
                hint="Defaults to the company name when it is left empty."
                onChange={(event) => setLegalEntityName(event.target.value)}
                placeholder="Acme Industries Private Limited"
              />

              <div className="mb-3">
                <div className="flex items-center justify-between gap-2">
                  <span id="companies-states-label" className="label mb-0">
                    States
                    <span aria-hidden className="ml-0.5 text-[var(--danger)]">*</span>
                  </span>
                  <span className="text-xs text-[var(--muted)]">{selectedStates.length} selected</span>
                </div>

                {selectedStates.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Selected states">
                    {[...selectedStates].sort().map((code) => (
                      <button
                        key={code}
                        type="button"
                        onClick={() => toggleState(code)}
                        aria-label={`Remove ${stateNameByCode.get(code) ?? code} (${code})`}
                        className="inline-flex items-center gap-1 rounded-full border border-[var(--info-border)] bg-[var(--info-bg)] px-2.5 py-1 text-xs font-medium text-[var(--info-text)] hover:opacity-85 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      >
                        {code}
                        <X aria-hidden className="h-3 w-3" strokeWidth={2} />
                      </button>
                    ))}
                  </div>
                ) : null}

                <div
                  id="companies-states-group"
                  role="group"
                  aria-labelledby="companies-states-label"
                  aria-describedby={errors.states ? 'companies-states-error' : 'companies-states-hint'}
                  aria-invalid={errors.states ? true : undefined}
                  tabIndex={-1}
                  className="mt-1.5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  <input
                    type="search"
                    className="input mb-2"
                    aria-label="Filter states by name or code"
                    placeholder="Filter states by name or code…"
                    value={stateQuery}
                    onChange={(e) => setStateQuery(e.target.value)}
                  />
                  <div className="max-h-44 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1.5">
                    {filteredStates.length === 0 ? (
                      <p className="px-2 py-3 text-center text-xs text-[var(--muted)]">No state matches this filter.</p>
                    ) : (
                      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
                        {filteredStates.map((s) => {
                          const selected = selectedStates.includes(s.code);
                          return (
                            <button
                              key={s.code}
                              type="button"
                              aria-pressed={selected}
                              title={`${s.name} (${s.code})`}
                              onClick={() => toggleState(s.code)}
                              className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-left text-xs transition focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
                                selected
                                  ? 'border-[var(--accent)] bg-[var(--info-bg)] font-medium text-[var(--info-text)]'
                                  : 'border-transparent text-[var(--text)] hover:border-[var(--border)] hover:bg-[var(--background)]'
                              }`}
                            >
                              <span className="w-6 shrink-0 font-semibold">{s.code}</span>
                              <span className="min-w-0 flex-1 truncate">{s.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {errors.states ? (
                  <p id="companies-states-error" className="mt-1 text-xs text-[var(--danger)]">{errors.states}</p>
                ) : (
                  <p id="companies-states-hint" className="mt-1 text-xs text-[var(--muted)]">
                    Pick every state or union territory where employees work.
                  </p>
                )}
              </div>

              <Field label="Payroll start date" hint="Optional. Defaults to the 1st of this month.">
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
                  hint="Day of the month (1–31) on which the cycle starts."
                  onChange={(event) => {
                    setAnchorDay(event.target.value);
                    clearFieldError('anchorDay');
                  }}
                />
              ) : null}
              <Field
                label="Pay day"
                type="number"
                min={1}
                max={31}
                value={payDay}
                error={errors.payDay}
                hint="Optional. Day of the month salary is paid (1–31)."
                onChange={(event) => {
                  setPayDay(event.target.value);
                  clearFieldError('payDay');
                }}
              />
              <div className="pt-1">
                <Button type="submit" size="md" loading={saving} className="w-full">
                  Create company
                </Button>
              </div>
            </form>
          </Card>
        </div>
      </div>

      {/* Modal portal login manager: never an inline block pushing the
          company list down. Unmounted on close so credentials/password state
          leave the DOM and focus returns to the triggering button. */}
      {portalTenant ? (
        <ClientPortalLoginsPanel
          key={portalTenant.tenantId}
          tenantId={portalTenant.tenantId}
          name={portalTenant.name}
          onClose={() => setPortalTenant(null)}
        />
      ) : null}
    </div>
  );
}
