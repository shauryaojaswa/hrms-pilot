'use client';

/**
 * THE OFFER LETTER WORKSPACE (employee scoped).
 *
 * Grounded in what the letters backend really does:
 *
 *   POST /v1/employees/:id/letters        issue an offer letter from the
 *                                         salary version in force (hr.write +
 *                                         payroll.view). The letter is a
 *                                         permanent record and is immediately
 *                                         listed in the employee's own portal
 *                                         (/v1/self/letters). No email is sent.
 *   GET  /v1/employees/:id/letters        every issued letter (content null)
 *   GET  /v1/letters/:id                  one letter WITH its content
 *   GET  /v1/letters/:id/download         audited PDF bytes (via api.download)
 *   GET  /v1/letters/:id/verification     tamper-evident integrity checks
 *   GET  /v1/letters/:id/acceptances      electronic acceptances
 *
 * There is no draft, release, "sent", "viewed", "email delivered" or expiry
 * state in this product, and the screen never invents one. The lifecycle
 * strip shows only: salary version in force -> letter generated -> available
 * in the employee portal -> employee acceptance.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { useApi } from '@/hooks/useApi';
import { useToast } from '@/hooks/useToast';
import { useSession } from '@/components/layout/SessionContext';
import { api } from '@/lib/api';
import { formatDate, formatDateTime, rupees, rupeesWhole } from '@/lib/format';
import { downloadFile } from '@/app/self/_components/download';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { PageHeader, StatusBadge } from '../../_components/ui';
import { errorMessage } from '../../_components/errors';
import { useReferenceData } from '../../_components/reference';
import {
  componentKindLabel,
  formatBytes,
  letterStatusView,
  offerLetterLifecycle,
  salaryVersionInForce,
  shortDigest,
  sortLetters,
  type LetterAcceptance,
  type LetterVerification,
  type LifecycleState,
  type OfferLetter,
} from '../../_components/offer-letter';
import type { Employee, SalaryVersion } from '../../_components/types';

const RBAC_MESSAGE =
  'Issuing an offer letter needs hr.write and payroll.view access because the letter states compensation.';

const LIFECYCLE_TONE: Record<LifecycleState, 'success' | 'warning' | 'info' | 'danger'> = {
  done: 'success',
  waiting: 'warning',
  next: 'info',
  blocked: 'danger',
};

type PreviewState = {
  letterId: string;
  loading: boolean;
  error: string | null;
  data: OfferLetter | null;
};

type VerifyState = {
  loading?: boolean;
  error?: string;
  result?: LetterVerification;
};

type AcceptanceState = {
  open: boolean;
  loading?: boolean;
  error?: string;
  items?: LetterAcceptance[];
};

type PageNotice = { tone: 'success' | 'info' | 'danger'; message: string };

export default function OfferLetterPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const toast = useToast();
  const sessionState = useSession();
  const roles = sessionState.status === 'ready' ? sessionState.session.roles : null;
  const canGenerate =
    roles !== null && roles.includes('hr.write') && roles.includes('payroll.view');
  const missingRoles = roles
    ? [
        ...(roles.includes('hr.write') ? [] : ['hr.write']),
        ...(roles.includes('payroll.view') ? [] : ['payroll.view']),
      ]
    : [];

  const employee = useApi<Employee>(id ? `/v1/employees/${id}` : null);
  const references = useReferenceData();
  const versions = useApi<{ items: SalaryVersion[] }>(
    id ? `/v1/employees/${id}/salary-versions` : null,
  );
  const letters = useApi<{ items: OfferLetter[] }>(id ? `/v1/employees/${id}/letters` : null);

  const [portalUrl, setPortalUrl] = useState('/self/letters');
  const [copied, setCopied] = useState(false);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [lastGenerated, setLastGenerated] = useState<OfferLetter | null>(null);
  const [pageNotice, setPageNotice] = useState<PageNotice | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [verifications, setVerifications] = useState<Record<string, VerifyState>>({});
  const [acceptances, setAcceptances] = useState<Record<string, AcceptanceState>>({});
  const [preview, setPreview] = useState<PreviewState | null>(null);

  useEffect(() => {
    setPortalUrl(`${window.location.origin}/self/letters`);
  }, []);

  useEffect(() => {
    // The dynamic route can reuse this component for another employee.
    setGenerateOpen(false);
    setGenerateError(null);
    setLastGenerated(null);
    setPageNotice(null);
    setVerifications({});
    setAcceptances({});
    setPreview(null);
    setCopied(false);
  }, [id]);

  const salaryVersions = versions.data?.items ?? [];
  const salaryInForce = salaryVersionInForce(salaryVersions);
  const sortedLetters = sortLetters(letters.data?.items ?? []);
  const latestLetter = sortedLetters[0] ?? lastGenerated;
  const lifecycle = offerLetterLifecycle(salaryInForce, latestLetter);

  const employeeName = employee.data?.fullName ?? 'Employee';
  const locationName =
    references.locations.find((item) => item.id === employee.data?.locationId)?.name ?? null;
  const departmentName =
    references.departments.find((item) => item.id === employee.data?.departmentId)?.name ?? null;
  const designationName =
    references.designations.find((item) => item.id === employee.data?.designationId)?.name ??
    null;
  const generateLabel = latestLetter ? 'Re-issue offer letter' : 'Generate offer letter';
  const confirmLabel = latestLetter
    ? 'Re-issue & release to employee portal'
    : 'Generate & release to employee portal';
  const generateDisabledReason = !canGenerate
    ? sessionState.status === 'loading'
      ? 'Checking your access…'
      : RBAC_MESSAGE
    : undefined;

  const openGenerate = () => {
    setGenerateError(null);
    setGenerateOpen(true);
  };

  const generateLetter = async () => {
    if (!id || generating) return;
    setGenerating(true);
    setGenerateError(null);
    try {
      const created = await api.post<OfferLetter>(`/v1/employees/${id}/letters`, {});
      setGenerateOpen(false);
      setLastGenerated(created);
      setCopied(false);
      toast.push('Offer letter generated and released to the employee portal', 'success');
      letters.refetch();
    } catch (e) {
      // The API's own words (no salary version in force, no monthly amounts,
      // missing role) are shown verbatim - never replaced with a generic text.
      setGenerateError(errorMessage(e, 'The letter could not be generated'));
    } finally {
      setGenerating(false);
    }
  };

  const downloadPdf = async (letter: OfferLetter) => {
    setDownloadingId(letter.id);
    setPageNotice(null);
    try {
      const filename = await downloadFile(
        `/v1/letters/${encodeURIComponent(letter.id)}/download`,
      );
      setPageNotice({ tone: 'success', message: `Saved ${filename}.` });
    } catch (e) {
      setPageNotice({
        tone: 'danger',
        message: errorMessage(e, 'The download failed. Try again in a moment.'),
      });
    } finally {
      setDownloadingId(null);
    }
  };

  const verifyLetter = async (letter: OfferLetter) => {
    setVerifications((prev) => ({ ...prev, [letter.id]: { loading: true } }));
    try {
      const result = await api.get<LetterVerification>(
        `/v1/letters/${encodeURIComponent(letter.id)}/verification`,
      );
      setVerifications((prev) => ({ ...prev, [letter.id]: { result } }));
    } catch (e) {
      setVerifications((prev) => ({
        ...prev,
        [letter.id]: { error: errorMessage(e, 'The letter could not be verified.') },
      }));
    }
  };

  const loadAcceptances = async (letter: OfferLetter) => {
    setAcceptances((prev) => ({ ...prev, [letter.id]: { open: true, loading: true } }));
    try {
      const result = await api.get<{ items: LetterAcceptance[] }>(
        `/v1/letters/${encodeURIComponent(letter.id)}/acceptances`,
      );
      setAcceptances((prev) => ({
        ...prev,
        [letter.id]: { open: true, items: result.items ?? [] },
      }));
    } catch (e) {
      setAcceptances((prev) => ({
        ...prev,
        [letter.id]: {
          open: true,
          error: errorMessage(e, 'Acceptances could not be loaded.'),
        },
      }));
    }
  };

  const toggleAcceptances = async (letter: OfferLetter) => {
    const existing = acceptances[letter.id];
    if (existing?.open) {
      setAcceptances((prev) => ({ ...prev, [letter.id]: { ...existing, open: false } }));
      return;
    }
    await loadAcceptances(letter);
  };

  const openPreview = async (letter: OfferLetter) => {
    setPreview({ letterId: letter.id, loading: true, error: null, data: null });
    try {
      // The list response carries content: null; the detail endpoint carries it.
      const detail = await api.get<OfferLetter>(`/v1/letters/${encodeURIComponent(letter.id)}`);
      setPreview({ letterId: letter.id, loading: false, error: null, data: detail });
    } catch (e) {
      setPreview({
        letterId: letter.id,
        loading: false,
        error: errorMessage(e, 'The letter preview could not be loaded.'),
        data: null,
      });
    }
  };

  const copyPortalLink = async () => {
    const url = portalUrl || `${window.location.origin}/self/letters`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
      setPageNotice({
        tone: 'info',
        message: 'Copy was blocked by the browser. Select the link and copy it manually.',
      });
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Offer Letter"
        subtitle={
          employee.data
            ? `${employee.data.fullName} · ${employee.data.employeeCode}`
            : 'Issue, download, verify and track the employee offer letter'
        }
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: employeeName, href: `/employees/${id}` },
          { label: 'Offer Letter' },
        ]}
        actions={
          <Button
            className="min-h-[44px]"
            onClick={openGenerate}
            disabled={!canGenerate}
            disabledReason={generateDisabledReason}
          >
            {generateLabel}
          </Button>
        }
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {employee.error && <ErrorBanner message={employee.error} onRetry={employee.refetch} />}

      {roles !== null && !canGenerate && (
        <Alert tone="warning" title="Generating an offer letter is restricted">
          <p>
            {RBAC_MESSAGE} You can still view, download, verify and check acceptance details with
            hr.view access.
          </p>
          {missingRoles.length > 0 && (
            <p className="mt-1">Your current roles are missing: {missingRoles.join(', ')}.</p>
          )}
        </Alert>
      )}

      {lastGenerated && (
        <Alert
          tone="success"
          title="Offer letter generated and released to the employee portal"
          role="status"
          action={
            <Button
              variant="secondary"
              className="min-h-[44px]"
              onClick={() => {
                setLastGenerated(null);
                setCopied(false);
              }}
            >
              Dismiss
            </Button>
          }
        >
          <p>
            Letter <span className="mono">{lastGenerated.letterNumber}</span> was issued from the
            recorded salary version and is now listed in the employee&rsquo;s self-service portal.
            No email is sent automatically - share the PDF or the portal link below.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 basis-[220px]">
              <label htmlFor="employee-portal-link" className="sr-only">
                Employee portal link
              </label>
              <input
                id="employee-portal-link"
                readOnly
                value={portalUrl}
                onFocus={(event) => event.currentTarget.select()}
                className="input mono w-full min-w-0 text-xs"
              />
            </div>
            <Button
              variant="secondary"
              className="min-h-[44px]"
              onClick={() => void copyPortalLink()}
            >
              Copy employee portal link
            </Button>
            <Button
              variant="secondary"
              className="min-h-[44px]"
              aria-label={`Download PDF for ${lastGenerated.letterNumber}`}
              loading={downloadingId === lastGenerated.id}
              onClick={() => void downloadPdf(lastGenerated)}
            >
              Download PDF
            </Button>
          </div>
          {copied && (
            <p role="status" className="mt-1 text-xs">
              Link copied.
            </p>
          )}
        </Alert>
      )}

      {pageNotice && (
        <Alert tone={pageNotice.tone} role={pageNotice.tone === 'danger' ? 'alert' : 'status'}>
          <p>{pageNotice.message}</p>
        </Alert>
      )}

      {/* ── THE REAL LIFECYCLE ── */}
      <Card
        title="Offer letter lifecycle"
        subtitle="Only what the record shows: salary in force, letter generated, available in the employee portal, and acceptance"
      >
        <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {lifecycle.map((step, index) => (
            <li
              key={step.key}
              className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--muted)]">
                  Step {index + 1}
                </span>
                <Badge tone={LIFECYCLE_TONE[step.state]}>{step.stateLabel}</Badge>
              </div>
              <p className="mt-1 text-sm font-medium">{step.label}</p>
              <p className="mt-1 text-xs text-[var(--muted)]">{step.detail}</p>
            </li>
          ))}
        </ol>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* ── EMPLOYEE SUMMARY ── */}
        <Card title="Employee summary" subtitle="Who the offer letter is issued to">
          {employee.loading && !employee.data ? (
            <div className="space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-3/5" />
            </div>
          ) : employee.data ? (
            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Full name</dt>
                <dd className="break-words text-sm font-medium">{employee.data.fullName}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Employee code</dt>
                <dd className="mono text-sm">{employee.data.employeeCode}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Status</dt>
                <dd className="text-sm">
                  <StatusBadge status={employee.data.status} />
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Date of joining</dt>
                <dd className="text-sm">{formatDate(employee.data.dateOfJoining)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Designation</dt>
                <dd className="break-words text-sm">
                  {designationName ?? employee.data.designationId ?? '—'}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Department</dt>
                <dd className="break-words text-sm">
                  {departmentName ?? employee.data.departmentId ?? '—'}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Location</dt>
                <dd className="break-words text-sm">{locationName ?? '—'}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Email</dt>
                <dd className="break-all text-sm">{employee.data.email ?? 'Not recorded'}</dd>
              </div>
            </dl>
          ) : (
            <p className="text-sm text-[var(--muted)]">Employee record unavailable.</p>
          )}
        </Card>

        {/* ── COMPENSATION CONTEXT ── */}
        <Card
          title="Compensation source"
          subtitle="The letter states the salary version in force - nothing is typed into it"
          actions={
            <Link
              href={`/employees/${id}/salary`}
              className="inline-flex min-h-[44px] items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            >
              Open Salary tab
            </Link>
          }
        >
          {versions.error && <ErrorBanner message={versions.error} onRetry={versions.refetch} />}
          {versions.loading && !versions.data ? (
            <div className="space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          ) : salaryInForce ? (
            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Annual CTC in force</dt>
                <dd className="mono text-sm font-medium">{rupeesWhole(salaryInForce.ctcPaise)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-[var(--muted)]">Effective from</dt>
                <dd className="text-sm">{formatDate(salaryInForce.validFrom)}</dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs text-[var(--muted)]">Salary version</dt>
                <dd className="mono text-xs break-all">{salaryInForce.id}</dd>
              </div>
            </dl>
          ) : (
            <Alert tone="warning" title="No salary version in force">
              <p>
                An offer letter states the employer&rsquo;s actual recorded compensation, and there
                is none in force right now. Record a salary version on the{' '}
                <Link
                  href={`/employees/${id}/salary`}
                  className="font-medium underline underline-offset-2"
                >
                  Salary tab
                </Link>{' '}
                before generating the letter; if you try first, the API&rsquo;s refusal is shown in
                the dialog.
              </p>
            </Alert>
          )}
          <p className="mt-3 text-xs text-[var(--muted)]">
            Generating reads this version&rsquo;s monthly components at the moment of issue and
            stores the letter as a permanent, tamper-evident record. A later salary change does not
            rewrite an already issued letter.
          </p>
        </Card>
      </div>

      {/* ── ISSUED LETTERS ── */}
      <Card
        title="Offer letters"
        subtitle="Every letter issued for this employee. Letters are permanent records; issuing again creates a new letter."
      >
        {letters.error && <ErrorBanner message={letters.error} onRetry={letters.refetch} />}

        {letters.loading && !letters.data ? (
          <div className="space-y-3">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : sortedLetters.length === 0 ? (
          <EmptyState
            title="No offer letter yet"
            description="Generate the offer letter from the employee's recorded salary version. It appears in the employee's self-service portal immediately."
            action={
              <Button
                className="min-h-[44px]"
                onClick={openGenerate}
                disabled={!canGenerate}
                disabledReason={generateDisabledReason}
              >
                Generate offer letter
              </Button>
            }
          />
        ) : (
          <ul className="space-y-4">
            {sortedLetters.map((letter) => {
              const statusView = letterStatusView(letter.status);
              const verify = verifications[letter.id];
              const acceptance = acceptances[letter.id];
              return (
                <li
                  key={letter.id}
                  className="rounded-lg border border-[var(--border)] p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold">
                        Offer letter{' '}
                        <span className="mono text-xs font-normal text-[var(--muted)]">
                          {letter.letterNumber}
                        </span>
                      </h3>
                      <p className="mt-0.5 text-xs text-[var(--muted)]">
                        Issued {formatDate(letter.generatedAt)}
                        {letter.status === 'ACKNOWLEDGED' && letter.acceptedAt
                          ? ` · Accepted ${formatDateTime(letter.acceptedAt)}`
                          : ''}
                      </p>
                    </div>
                    <Badge tone={statusView.tone}>{statusView.label}</Badge>
                  </div>

                  <dl className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="min-w-0">
                      <dt className="text-xs text-[var(--muted)]">Letter number</dt>
                      <dd className="mono text-xs break-all">{letter.letterNumber}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-[var(--muted)]">Issued on</dt>
                      <dd className="text-sm">{formatDate(letter.generatedAt)}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-[var(--muted)]">Record</dt>
                      <dd className="text-xs">
                        <Badge tone="info">Tamper-evident record</Badge>
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-[var(--muted)]">Acceptance</dt>
                      <dd className="text-sm">
                        {letter.status === 'ACKNOWLEDGED'
                          ? `Accepted ${formatDateTime(letter.acceptedAt)}`
                          : 'Not accepted yet'}
                      </dd>
                    </div>
                    <div className="min-w-0 sm:col-span-2">
                      <dt className="text-xs text-[var(--muted)]">File</dt>
                      <dd className="break-all text-xs">
                        {letter.fileName ?? 'Letter PDF'} · {formatBytes(letter.sizeBytes)}
                      </dd>
                    </div>
                    <div className="min-w-0 sm:col-span-2">
                      <dt className="text-xs text-[var(--muted)]">Record digest</dt>
                      <dd className="mono break-all text-xs" title={letter.renderSha256}>
                        {shortDigest(letter.renderSha256)}
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      className="min-h-[44px]"
                      aria-label={`Download PDF for ${letter.letterNumber}`}
                      loading={downloadingId === letter.id}
                      onClick={() => void downloadPdf(letter)}
                    >
                      Download PDF
                    </Button>
                    <Button
                      variant="secondary"
                      className="min-h-[44px]"
                      aria-label={`Verify integrity of ${letter.letterNumber}`}
                      loading={verify?.loading === true}
                      onClick={() => void verifyLetter(letter)}
                    >
                      Verify integrity
                    </Button>
                    <Button
                      variant="secondary"
                      className="min-h-[44px]"
                      aria-expanded={acceptance?.open === true}
                      aria-label={`Acceptance details for ${letter.letterNumber}`}
                      onClick={() => void toggleAcceptances(letter)}
                    >
                      Acceptance details
                    </Button>
                    <Button
                      variant="secondary"
                      className="min-h-[44px]"
                      aria-label={`Preview ${letter.letterNumber}`}
                      onClick={() => void openPreview(letter)}
                    >
                      Preview
                    </Button>
                  </div>

                  {verify?.error && (
                    <div className="mt-3">
                      <ErrorBanner
                        message={verify.error}
                        onRetry={() => void verifyLetter(letter)}
                      />
                    </div>
                  )}

                  {verify?.result && (
                    <div
                      role="region"
                      aria-label={`Verification result for ${letter.letterNumber}`}
                      className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium">Integrity check</span>
                        <Badge tone={verify.result.ok ? 'success' : 'danger'}>
                          {verify.result.ok
                            ? 'Verified - matches the stored record'
                            : 'Changed - does not match the stored record'}
                        </Badge>
                      </div>
                      <ul className="mt-2 space-y-1 text-xs">
                        <li>
                          <span className="font-medium">
                            {verify.result.contentValid ? 'Pass' : 'Fail'}
                          </span>{' '}
                          · Content digest: {verify.result.checks.content}
                        </li>
                        <li>
                          <span className="font-medium">
                            {verify.result.signatureValid ? 'Pass' : 'Fail'}
                          </span>{' '}
                          · Record digest: {verify.result.checks.signature}
                        </li>
                        <li>
                          <span className="font-medium">
                            {verify.result.renderValid ? 'Pass' : 'Fail'}
                          </span>{' '}
                          · Rendered bytes: {verify.result.checks.render}
                        </li>
                      </ul>
                      <p className="mt-2 text-xs text-[var(--muted)]">
                        {verify.result.statement}
                      </p>
                    </div>
                  )}

                  {acceptance?.open && (
                    <div
                      role="region"
                      aria-label={`Acceptances for ${letter.letterNumber}`}
                      className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
                    >
                      <p className="text-sm font-medium">Acceptance details</p>
                      {acceptance.loading ? (
                        <Skeleton className="mt-2 h-10 w-full" />
                      ) : acceptance.error ? (
                        <div className="mt-2">
                          <ErrorBanner
                            message={acceptance.error}
                            onRetry={() => void loadAcceptances(letter)}
                          />
                        </div>
                      ) : (acceptance.items ?? []).length === 0 ? (
                        <p className="mt-1 text-xs text-[var(--muted)]">
                          No acceptance recorded yet. The employee can accept this letter from their
                          portal at /self/letters. An acceptance is an electronic acceptance, not a
                          digital signature.
                        </p>
                      ) : (
                        <ul className="mt-2 space-y-2">
                          {(acceptance.items ?? []).map((row) => (
                            <li
                              key={row.id}
                              className="rounded-md border border-[var(--border)] p-2 text-xs"
                            >
                              <p className="text-sm font-medium">
                                Accepted by {row.signerName}
                              </p>
                              <p className="mt-0.5 text-[var(--muted)]">
                                {formatDateTime(row.acceptedAt)} · {row.label}
                              </p>
                              <p className="mono mt-0.5 break-all text-[var(--muted)]">
                                Letter digest {shortDigest(row.letterSha256)}
                              </p>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* ── GENERATE / RE-ISSUE DIALOG ── */}
      <Modal
        open={generateOpen}
        onClose={() => {
          if (!generating) setGenerateOpen(false);
        }}
        title={latestLetter ? 'Re-issue offer letter' : 'Generate offer letter'}
        size="lg"
        footer={
          <>
            <Button
              variant="secondary"
              className="min-h-[44px]"
              onClick={() => setGenerateOpen(false)}
              disabled={generating}
            >
              Cancel
            </Button>
            <Button
              className="min-h-[44px]"
              onClick={() => void generateLetter()}
              loading={generating}
              disabled={!canGenerate}
              disabledReason={generateDisabledReason}
            >
              {confirmLabel}
            </Button>
          </>
        }
      >
        {generateError && <ErrorBanner message={generateError} />}
        <p className="text-sm">
          This issues an offer letter for{' '}
          <span className="font-medium">{employeeName}</span>. Read this before you continue:
        </p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[var(--muted)]">
          <li>
            The letter states the employee&rsquo;s actual recorded compensation: the salary version
            currently in force
            {salaryInForce
              ? ` (effective from ${formatDate(salaryInForce.validFrom)}, annual CTC ${rupeesWhole(salaryInForce.ctcPaise)})`
              : ''}
            . Nothing is typed into the letter.
          </li>
          <li>
            Once issued, a letter is a permanent record: it cannot be edited or deleted. Re-issuing
            creates a new letter and keeps the earlier ones.
          </li>
          <li>
            It becomes available immediately in the employee&rsquo;s self-service portal at
            /self/letters. No email is sent.
          </li>
          <li>
            The letter carries a tamper-evident record, not a digital signature. The employee&rsquo;s
            acceptance is an electronic acceptance, not a digital signature.
          </li>
        </ul>
        {!salaryInForce && (
          <div className="mt-3">
            <Alert tone="warning" title="No salary version in force">
              An offer letter states the employer&rsquo;s actual recorded compensation. The API will
              refuse to issue a letter until a salary version is recorded on the Salary tab; its
              message will be shown here if you continue.
            </Alert>
          </div>
        )}
      </Modal>

      {/* ── LETTER PREVIEW DIALOG (detail endpoint carries the content) ── */}
      <Modal
        open={preview !== null}
        onClose={() => setPreview(null)}
        title="Offer letter preview"
        size="xl"
        footer={
          <Button
            variant="secondary"
            className="min-h-[44px]"
            onClick={() => setPreview(null)}
          >
            Close
          </Button>
        }
      >
        {preview?.loading && (
          <div className="space-y-2">
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-24 w-full" />
          </div>
        )}
        {preview?.error && <ErrorBanner message={preview.error} />}
        {preview?.data && <LetterPreview letter={preview.data} />}
      </Modal>
    </div>
  );
}

function LetterPreview({ letter }: { letter: OfferLetter }) {
  const content = letter.content;
  if (!content) {
    return (
      <p className="text-sm text-[var(--muted)]">
        The stored letter content is not available for this preview. Download the PDF instead.
      </p>
    );
  }
  return (
    <div className="space-y-4 text-sm">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
          Offer letter · {content.letterNumber}
        </p>
        <p className="mt-1 text-base font-semibold">{content.company.name || 'Company'}</p>
        {content.company.addressLines.length > 0 && (
          <p className="text-xs text-[var(--muted)]">{content.company.addressLines.join(', ')}</p>
        )}
        {content.company.gstin && (
          <p className="text-xs text-[var(--muted)]">GSTIN {content.company.gstin}</p>
        )}
        {content.company.pan && (
          <p className="text-xs text-[var(--muted)]">PAN {content.company.pan}</p>
        )}
        <p className="mt-1 text-xs text-[var(--muted)]">
          Issued on {formatDate(content.issuedOn)}
        </p>
      </div>

      <section aria-label="Employee details in the letter" className="rounded-lg border border-[var(--border)] p-3">
        <h3 className="text-sm font-semibold">Employee</h3>
        <dl className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <dt className="text-xs text-[var(--muted)]">Full name</dt>
            <dd>{content.employee.fullName}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--muted)]">Employee code</dt>
            <dd className="mono text-xs">{content.employee.employeeCode}</dd>
          </div>
          {content.employee.designation && (
            <div>
              <dt className="text-xs text-[var(--muted)]">Designation</dt>
              <dd>{content.employee.designation}</dd>
            </div>
          )}
          {content.employee.department && (
            <div>
              <dt className="text-xs text-[var(--muted)]">Department</dt>
              <dd>{content.employee.department}</dd>
            </div>
          )}
          {content.employee.location && (
            <div>
              <dt className="text-xs text-[var(--muted)]">Location</dt>
              <dd>{content.employee.location}</dd>
            </div>
          )}
          {content.employee.dateOfJoining && (
            <div>
              <dt className="text-xs text-[var(--muted)]">Date of joining</dt>
              <dd>{formatDate(content.employee.dateOfJoining)}</dd>
            </div>
          )}
        </dl>
      </section>

      <section aria-label="Compensation stated in the letter" className="rounded-lg border border-[var(--border)] p-3">
        <h3 className="text-sm font-semibold">Compensation</h3>
        <p className="mt-1 text-xs text-[var(--muted)]">
          {content.salary.structureName} · effective from {formatDate(content.salary.validFrom)} ·
          annual CTC <span className="mono">{rupees(content.salary.annualCtcPaise)}</span>
        </p>
        <div className="mt-2 overflow-x-auto">
          <table className="table table-compact">
            <thead>
              <tr>
                <th>Component</th>
                <th>Type</th>
                <th className="text-right">Monthly amount</th>
              </tr>
            </thead>
            <tbody>
              {content.salary.monthly.map((line) => (
                <tr key={line.code}>
                  <td>
                    {line.label}{' '}
                    <span className="mono text-xs text-[var(--muted)]">({line.code})</span>
                  </td>
                  <td className="text-xs text-[var(--muted)]">
                    {componentKindLabel(line.kind)}
                  </td>
                  <td className="mono text-right">{rupees(line.amountPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-[var(--muted)]">
          These are the salary version&rsquo;s own monthly figures; the letter does not state an
          in-hand or net total.
        </p>
      </section>

      {content.terms.length > 0 && (
        <section aria-label="Terms stated in the letter" className="rounded-lg border border-[var(--border)] p-3">
          <h3 className="text-sm font-semibold">Terms</h3>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-xs text-[var(--muted)]">
            {content.terms.map((term, index) => (
              <li key={index}>{term}</li>
            ))}
          </ol>
        </section>
      )}

      <section aria-label="Tamper-evident record" className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3 text-xs">
        <p className="font-medium">{letter.signatureLabel}</p>
        <p className="mt-1 text-[var(--muted)]">{letter.signatureDisclaimer}</p>
        <p className="mono mt-2 break-all text-[var(--muted)]">
          Content digest {letter.contentSha256}
        </p>
        <p className="mono mt-1 break-all text-[var(--muted)]">
          Rendered bytes {letter.renderSha256}
        </p>
      </section>
    </div>
  );
}
