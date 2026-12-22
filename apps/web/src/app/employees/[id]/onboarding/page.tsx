'use client';

/**
 * THE ADMINISTRATOR'S PER-EMPLOYEE ONBOARDING CHECKLIST (master prompt B1,
 * pattern P-7, design §3.7).
 *
 * WHAT THIS PAGE IS
 *
 * One screen that answers "is this new hire ready to be paid?" - the
 * documents, the salary, the bank account, the statutory identifiers and the
 * offer letter, each with its REAL state and the screen that fixes it.
 *
 * THREE GATES, NEVER COLLAPSED
 *
 *   Presence      what the employee has uploaded.
 *   Verification  what a licensed provider has confirmed. Today: nothing,
 *                 and the page says so.
 *   Processing    whether payroll may proceed - a decision, not a status.
 *
 * THE OVERRIDE IS LOUD (master prompt B5)
 *
 * When an override is in force the page says so at the top, in the words of
 * the record: who granted it, when, and why. When one is waiting for a
 * second person, the page says that too, and names the person who asked.
 * An override is never silent, and it never looks like a verification.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { Alert } from '@/components/ui/Alert';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { PageHeader } from '@/components/ui/PageHeader';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useApi } from '@/hooks/useApi';
import {
  overrideLine,
  processingLine,
  verificationBadgeView,
  type GateSummary,
} from '@/app/documents/_components/verification-badge';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { TextArea } from '../../_components/ui';
import {
  bankRow,
  checklistProgress,
  documentRows,
  documentTypeLabel,
  letterRow,
  salaryRow,
  statutoryRows,
  type ChecklistBankAccount,
  type ChecklistLetter,
  type ChecklistRow,
  type ChecklistSalaryVersion,
  type ChecklistState,
} from './_components/checklist';

type OverrideRequest = {
  id: string;
  employeeId: string | null;
  reason: string | null;
  status: string;
  requestedBy: string | null;
  requestedByName: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  createdAt: string | null;
  decidedAt: string | null;
  missing: string[];
};

type GrantedOverride = {
  id: string;
  reason: string;
  actorName: string | null;
  requestedByName: string | null;
  createdAt: string | null;
  revokedAt: string | null;
  missingSnapshot: { missing?: string[] } | null;
};

type ChecklistResponse = {
  employeeId: string;
  requirements: { documentType: string; label: string; required: boolean }[];
  documents: {
    documentType: string;
    status: string;
    verificationStatus: string;
    providerId: string | null;
    verifiedAt: string | null;
    identifierMasked: string | null;
  }[];
  gates: GateSummary;
  override: {
    id: string;
    actorId: string;
    actorName: string | null;
    reason: string;
    grantedAt: string;
    expiresAt: string | null;
  } | null;
  overrideRequests: OverrideRequest[];
};

type EmployeeView = {
  id: string;
  employeeCode: string;
  fullName: string;
  status: string;
  pan?: string;
  uan?: string;
  esicIpNumber?: string;
  aadhaarRef?: string;
  bankAccounts?: ChecklistBankAccount[];
};

type PreflightResponse = {
  summary: Record<string, unknown>;
  findings: Array<{
    employeeId: string | null;
    employeeCode: string | null;
    severity: 'BLOCKER' | 'WARNING';
    code: string;
    message: string;
    action: string;
    overrideId?: string | null;
    missing?: string[];
  }>;
};

/**
 * THE STANDARD JOINING DOCUMENTS.
 *
 * The requirement catalogue is TENANT DATA, not code: `document_requirements`
 * says what this employer asks for, and a fresh tenant has none of them -
 * which would leave every employee's checklist empty and the documents gate
 * open by default.
 *
 * These six are the ones the product names for a joining checklist, and they
 * are all in the API's closed list of document types. The administrator
 * applies them deliberately, with a button that says exactly what it will
 * do, and the catalogue can be changed afterwards.
 */
const STANDARD_REQUIREMENTS: { documentType: string; label: string; required: boolean }[] = [
  { documentType: 'AADHAAR', label: 'Aadhaar', required: true },
  { documentType: 'PAN', label: 'PAN', required: true },
  { documentType: 'MARKSHEET_10', label: 'Class 10 marksheet', required: true },
  { documentType: 'MARKSHEET_12', label: 'Class 12 marksheet', required: true },
  { documentType: 'BANK_PROOF', label: 'Bank proof', required: true },
  { documentType: 'PASSPORT_PHOTO', label: 'Passport-size photograph', required: false },
];

/** The tone of a checklist state. The vocabulary is the kit's. */
const STATE_TONE: Record<ChecklistState, BadgeTone> = {
  ON_FILE: 'info',
  ASSIGNED: 'success',
  ACTIVE: 'success',
  RECORDED: 'success',
  ACCEPTED: 'success',
  PENDING_APPROVAL: 'warning',
  WAITING: 'warning',
  MISSING: 'danger',
};

export default function EmployeeOnboardingPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';

  const checklist = useApi<ChecklistResponse>(id ? `/v1/employees/${id}/onboarding` : null);
  const overrides = useApi<{ items: GrantedOverride[] }>(
    id ? `/v1/employees/${id}/onboarding/overrides` : null,
  );
  const employee = useApi<EmployeeView>(id ? `/v1/employees/${id}` : null);
  const salary = useApi<{ items: ChecklistSalaryVersion[] }>(
    id ? `/v1/employees/${id}/salary-versions` : null,
  );
  const letters = useApi<{ items: ChecklistLetter[] }>(id ? `/v1/employees/${id}/letters` : null);
  const preflight = useApi<PreflightResponse>(
    id ? `/v1/onboarding/preflight?employeeId=${id}` : null,
  );

  const [overrideOpen, setOverrideOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [letterOpen, setLetterOpen] = useState(false);

  const refresh = useCallback(() => {
    checklist.refetch();
    overrides.refetch();
    preflight.refetch();
  }, [checklist, overrides, preflight]);

  useEffect(() => {
    setOverrideOpen(false);
    setLetterOpen(false);
    setReason('');
    setActionError(null);
    setNotice(null);
  }, [id]);

  const gates = checklist.data?.gates;
  const requests = checklist.data?.overrideRequests ?? [];
  const pendingRequests = requests.filter((request) => request.status === 'PENDING');

  const rows = useMemo<ChecklistRow[]>(() => {
    if (!checklist.data) return [];
    const onFile = new Map<string, { verificationLabel: string | null }>();
    for (const document of checklist.data.documents) {
      if (document.status !== 'UPLOADED') continue;
      if (onFile.has(document.documentType)) continue;
      onFile.set(document.documentType, {
        verificationLabel: verificationBadgeView({
          verificationStatus: document.verificationStatus,
          providerId: document.providerId,
          verifiedAt: document.verifiedAt,
        }).label,
      });
    }
    return [
      ...documentRows(checklist.data.requirements, onFile, `/employees/${id}/documents`),
      salaryRow(salary.data?.items ?? [], `/employees/${id}/salary`),
      bankRow(employee.data?.bankAccounts ?? [], `/employees/${id}`),
      ...statutoryRows(
        {
          pan: employee.data?.pan,
          uan: employee.data?.uan,
          esicIpNumber: employee.data?.esicIpNumber,
          aadhaarRef: employee.data?.aadhaarRef,
        },
        `/employees/${id}`,
      ),
      letterRow(letters.data?.items ?? []),
    ];
  }, [checklist.data, salary.data, employee.data, letters.data, id]);

  const progress = checklistProgress(rows);

  /**
   * ASK for an override - the maker's half.
   *
   * The request needs a second person before it opens anything, and the
   * answer says so.
   */
  async function requestOverride() {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides`, { reason: reason.trim() });
      setReason('');
      setOverrideOpen(false);
      setNotice(
        'The request is recorded. A second person has to approve it before payroll may proceed.',
      );
      refresh();
    } catch (e: any) {
      setActionError(e?.message ?? 'The request could not be recorded');
    } finally {
      setBusy(false);
    }
  }

  /** APPROVE a request - the checker's half. */
  async function approveOverride(requestId: string) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides/${requestId}/approve`, {});
      setNotice('The override is recorded and audited. The reason and both names are in the audit trail.');
      refresh();
    } catch (e: any) {
      setActionError(e?.message ?? 'The request could not be approved');
    } finally {
      setBusy(false);
    }
  }

  /** REFUSE a request. A refusal needs a reason too. */
  async function rejectOverride(requestId: string) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides/${requestId}/reject`, {
        reason: 'The document has been asked for again; the override is not needed.',
      });
      setNotice('The request was refused, and the refusal is in the audit trail.');
      refresh();
    } catch (e: any) {
      setActionError(e?.message ?? 'The request could not be refused');
    } finally {
      setBusy(false);
    }
  }

  /** REVOKE a granted override. */
  async function revokeOverride(overrideId: string) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides/${overrideId}/revoke`, {
        reason: 'The missing document has arrived; the override is no longer needed.',
      });
      setNotice('The override was revoked, and the revocation is in the audit trail.');
      refresh();
    } catch (e: any) {
      setActionError(e?.message ?? 'The override could not be revoked');
    } finally {
      setBusy(false);
    }
  }

  /**
   * SET THE TENANT'S DOCUMENT CHECKLIST.
   *
   * The catalogue is tenant data, so an empty one is the honest state of a
   * fresh tenant - and the button says exactly what it will write. Each
   * requirement is written through the API's own route, which upserts, so
   * pressing it twice changes nothing.
   */
  async function setStandardChecklist() {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      for (const requirement of STANDARD_REQUIREMENTS) {
        await api.post('/v1/documents/requirements', {
          documentType: requirement.documentType,
          label: requirement.label,
          required: requirement.required,
        });
      }
      setNotice('The joining checklist is set for this tenant. Every employee now has one.');
      checklist.refetch();
    } catch (e: any) {
      setActionError(e?.message ?? 'The checklist could not be set');
    } finally {
      setBusy(false);
    }
  }

  /** Issue the offer letter, from the employee's own salary version. */
  async function generateLetter() {    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/v1/employees/${id}/letters`, {});
      setLetterOpen(false);
      setNotice('The offer letter was generated from the recorded salary version.');
      letters.refetch();
    } catch (e: any) {
      setActionError(e?.message ?? 'The letter could not be generated');
    } finally {
      setBusy(false);
    }
  }

  const activeOverride = checklist.data?.override ?? null;
  const overrideText = overrideLine(gates);
  const missingDocuments = gates?.presence?.missing ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Onboarding"
        subtitle={
          employee.data
            ? `${employee.data.fullName} · ${employee.data.employeeCode}`
            : 'The checklist for this employee'
        }
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: employee.data?.fullName ?? 'Employee', href: `/employees/${id}` },
          { label: 'Onboarding' },
        ]}
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {checklist.error && <ErrorBanner message={checklist.error} onRetry={checklist.refetch} />}
      {actionError && <ErrorBanner message={actionError} onRetry={() => setActionError(null)} />}
      {notice && (
        <p role="status" className="text-sm text-[var(--muted)]">
          {notice}
        </p>
      )}

      {checklist.loading && !checklist.data && (
        <Card>
          <Skeleton className="h-24 w-full" />
        </Card>
      )}

      {/* ── THE LOUD OVERRIDE ── */}
      {activeOverride && (
        <Alert tone="warning" title="Payroll processing is allowed by an audited override">
          <p>
            {activeOverride.actorName ?? 'An administrator'} granted it on{' '}
            {formatDate(activeOverride.grantedAt)}: {activeOverride.reason}.
          </p>
          <p className="mt-1">
            This is a decision, not a verification - the identity is still NOT verified, and the
            missing document(s) are {missingDocuments.length > 0 ? missingDocuments.join(', ') : 'none'}.
          </p>
        </Alert>
      )}
      {pendingRequests.length > 0 && (
        <Alert tone="info" title="An override is waiting for a second person">
          <p>
            {pendingRequests.length} request{pendingRequests.length === 1 ? '' : 's'} to let payroll
            proceed without the missing document(s). It opens nothing until a different person
            approves it.
          </p>
        </Alert>
      )}

      {/* ── THE THREE GATES ── */}
      {gates && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Card title="On file" subtitle="Presence - what was uploaded">
            <p className="text-sm">
              {gates.presence?.presentCount ?? 0} of {gates.presence?.requiredCount ?? 0} required
              documents on file.
            </p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.presence?.missing?.length
                ? `Missing: ${gates.presence.missing
                    .map((type) => documentTypeLabel(type))
                    .join(', ')}`
                : 'Nothing required is missing.'}
            </p>
            <p className="mt-3 text-xs text-[var(--muted)]">Presence is not verification.</p>
          </Card>

          <Card title="Verification" subtitle="A licensed provider confirms identity">
            <p className="text-sm">
              {gates.verification?.available
                ? `Identity verification: ${gates.verification.state}`
                : 'No verification service is configured. A document on file is NOT verified.'}
            </p>
            <p className="mt-2 text-xs text-[var(--muted)]">
              A file on file is not a verified identity. Verification is separate from presence.
            </p>
          </Card>

          <Card title="Processing allowed" subtitle="A decision (presence OR an audited override)">
            <p className="text-sm">{processingLine(gates)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.processing?.identityVerified
                ? 'The identity was confirmed by a provider.'
                : 'This does not say the identity was verified.'}
            </p>
            {overrideText && (
              <p className="mt-2 rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] px-2 py-1 text-xs text-[var(--warning-text)]">
                {overrideText}
              </p>
            )}
          </Card>
        </div>
      )}

      {/* ── THE CHECKLIST ── */}
      {checklist.data && checklist.data.requirements.length === 0 && (
        <Card
          title="No document checklist yet"
          subtitle="This tenant has not asked for any documents"
        >
          <p className="text-sm">
            Until it does, every employee&apos;s checklist is empty, the documents gate is open by
            default, and the employee&apos;s own page says &quot;your employer has not asked for any
            documents yet&quot;.
          </p>
          <div className="mt-3">
            <Button onClick={() => void setStandardChecklist()} loading={busy}>
              Ask for the standard joining documents
            </Button>
          </div>
          <p className="mt-2 text-xs text-[var(--muted)]">
            Aadhaar, PAN, Class 10 marksheet, Class 12 marksheet and bank proof are required; the
            photograph is optional. Each one can be changed afterwards.
          </p>
        </Card>
      )}

      <Card
        title="Checklist"
        subtitle={
          rows.length === 0
            ? 'Nothing to show yet.'
            : `${progress.done} of ${progress.total} items are settled.`
        }
      >
        {rows.length === 0 ? (
          <EmptyState
            title="No checklist yet"
            description="The employee's record is still loading, or the tenant has not asked for any documents."
          />
        ) : (
          <Table density="compact" label="Onboarding checklist">
            <THead>
              <TR>
                <TH>Item</TH>
                <TH>Who</TH>
                <TH>State</TH>
                <TH>What to do</TH>
              </TR>
            </THead>
            <TBody>
              {rows.map((row) => (
                <TR key={row.key}>
                  <TD>
                    <span className="font-medium">{row.item}</span>
                    <span className="block text-xs text-[var(--muted)]">{row.reason}</span>
                  </TD>
                  <TD className="text-xs text-[var(--muted)]">{row.owner}</TD>
                  <TD>
                    <Badge
                      tone={
                        row.state === 'MISSING' && row.required === false ? 'neutral' : STATE_TONE[row.state]
                      }
                    >
                      {row.stateLabel}
                    </Badge>
                  </TD>
                  <TD>
                    {row.href ? (
                      <Link
                        href={row.href}
                        className="text-sm text-[var(--accent)] underline underline-offset-2 hover:opacity-90 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      >
                        {row.action ?? 'Open'}
                      </Link>
                    ) : (
                      <span className="text-xs text-[var(--muted)]">
                        {row.item === 'Offer letter' ? 'No administrator screen for letters yet.' : '—'}
                      </span>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Card>

      {/* ── THE OFFER LETTER ── */}
      <Card title="Offer letter" subtitle="Generated from the recorded salary version">
        <p className="text-sm">
          {letterRow(letters.data?.items ?? []).reason}
        </p>
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setLetterOpen(true)}>
            Generate the offer letter
          </Button>
        </div>
      </Card>

      {/* ── THE OVERRIDE, AND THE PEOPLE WHO HAVE TO AGREE ── */}
      <Card
        title="Overrides"
        subtitle="Every override is recorded with who, when and why - and it is never silent"
      >
        {pendingRequests.length === 0 && (overrides.data?.items ?? []).length === 0 ? (
          <p className="text-sm text-[var(--muted)]">
            No override has been recorded for this employee.
          </p>
        ) : null}

        {pendingRequests.length > 0 && (
          <ul className="space-y-3">
            {pendingRequests.map((request) => (
              <li key={request.id} className="rounded-lg border border-[var(--border)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">
                    Waiting for approval - asked by{' '}
                    {request.requestedByName ?? 'an administrator'} on {formatDate(request.createdAt)}
                  </span>
                  <Badge tone="warning">Waiting for a second person</Badge>
                </div>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  {request.reason} - missing:{' '}
                  {request.missing.length > 0
                    ? request.missing.map((type) => documentTypeLabel(type)).join(', ')
                    : 'nothing at the time of the request'}
                  .
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" loading={busy} onClick={() => void approveOverride(request.id)}>
                    Approve the override
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busy}
                    onClick={() => void rejectOverride(request.id)}
                  >
                    Refuse it
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {(overrides.data?.items ?? []).length > 0 && (
          <ul className="mt-4 space-y-3">
            {(overrides.data?.items ?? []).map((override) => (
              <li key={override.id} className="rounded-lg border border-[var(--border)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">
                    Granted by {override.actorName ?? 'an administrator'} on{' '}
                    {formatDate(override.createdAt)}
                  </span>
                  {override.revokedAt ? (
                    <Badge tone="neutral">Revoked on {formatDate(override.revokedAt)}</Badge>
                  ) : (
                    <Badge tone="warning">In force</Badge>
                  )}
                </div>
                <p className="mt-1 text-xs text-[var(--muted)]">{override.reason}</p>
                {override.requestedByName ? (
                  <p className="mt-1 text-xs text-[var(--muted)]">
                    Asked for by {override.requestedByName}.
                  </p>
                ) : null}
                {!override.revokedAt ? (
                  <div className="mt-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={busy}
                      onClick={() => void revokeOverride(override.id)}
                    >
                      Revoke it
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 border-t border-[var(--border)] pt-4">
          <Button
            variant="secondary"
            onClick={() => setOverrideOpen(true)}
            disabled={missingDocuments.length === 0}
            disabledReason={
              missingDocuments.length === 0
                ? 'Every required document is on file, so there is nothing to override.'
                : undefined
            }
          >
            Record an audited override
          </Button>
          <p className="mt-1 text-xs text-[var(--muted)]">
            It needs a reason and a second person: an override that lets a payroll proceed is a
            decision about money.
          </p>
        </div>
      </Card>

      {/* ── THE PRE-FLIGHT FINDING ── */}
      <Card title="Pre-flight" subtitle="The documents gate, as the month will see it">
        {preflight.error ? (
          <p className="text-sm text-[var(--muted)]">
            {/payroll\.view/i.test(preflight.error)
              ? 'The pre-flight view needs the Payroll (read) role.'
              : preflight.error}
          </p>
        ) : preflight.loading && !preflight.data ? (
          <Skeleton className="h-12 w-full" />
        ) : (preflight.data?.findings ?? []).length === 0 ? (
          <p className="text-sm text-[var(--muted)]">
            No finding for this employee: the pre-flight has nothing to say about the documents.
          </p>
        ) : (
          <ul className="space-y-2">
            {(preflight.data?.findings ?? []).map((finding) => (
              <li key={`${finding.code}-${finding.employeeId}`} className="rounded-lg border border-[var(--border)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{finding.employeeCode}</span>
                  <Badge tone={finding.severity === 'BLOCKER' ? 'danger' : 'warning'}>
                    {finding.severity === 'BLOCKER' ? 'Blocks the month' : 'Allowed by an override'}
                  </Badge>
                </div>
                <p className="mt-1 text-xs text-[var(--muted)]">{finding.message}</p>
                <p className="mt-1 text-xs text-[var(--muted)]">{finding.action}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* ── THE OVERRIDE DIALOG ── */}
      <Modal
        open={overrideOpen}
        onClose={() => (busy ? undefined : setOverrideOpen(false))}
        title="Record an audited override"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOverrideOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button
              onClick={() => void requestOverride()}
              loading={busy}
              disabled={reason.trim().length < 10}
              disabledReason={
                reason.trim().length < 10
                  ? 'Write at least 10 characters: the reason is the whole point of the record.'
                  : undefined
              }
            >
              Ask for the override
            </Button>
          </>
        }
      >
        <p className="text-sm text-[var(--muted)]">
          An override lets payroll proceed without the missing document(s). It is recorded with your
          name, the time, this reason and a snapshot of exactly what was missing, and a second
          person has to approve it before it opens anything.
        </p>
        <p className="mt-2 text-sm text-[var(--muted)]">
          Missing right now:{' '}
          {missingDocuments.length > 0
            ? missingDocuments.map((type) => documentTypeLabel(type)).join(', ')
            : 'nothing'}
          .
        </p>
        <div className="mt-3">
          <TextArea
            label="Why"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="The marksheet is with the notary and the joining date cannot move"
            hint="At least 10 characters. 'Urgent' is not a defensible answer to why this employee is being paid without their Aadhaar."
          />
        </div>
      </Modal>

      {/* ── THE OFFER LETTER CONFIRMATION ── */}
      <ConfirmDialog
        open={letterOpen}
        title="Generate the offer letter"
        message="The letter states the employee's recorded salary. The employee has to accept it; an acceptance is not a digital signature."
        confirmLabel="Generate the letter"
        loading={busy}
        onConfirm={() => void generateLetter()}
        onCancel={() => setLetterOpen(false)}
      />
    </div>
  );
}
