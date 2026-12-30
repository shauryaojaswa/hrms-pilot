'use client';

/**
 * THE ONBOARDING CHECKLIST, AS A SECTION INSIDE THE MERGED DOCUMENTS TAB.
 *
 * The checklist, the company-wide document requirements setup, the override
 * history and the payroll pre-flight all used to live on a separate
 * "Onboarding" tab. The product now shows ONE Documents tab: the vault and
 * the three gates come first, then this panel, then Bank accounts.
 *
 * The offer letter no longer has a second, competing generator here: its row
 * links to the Offer Letter tab, which owns generating, previewing,
 * downloading, verifying and acceptance details.
 */

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Alert } from '@/components/ui/Alert';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useApi } from '@/hooks/useApi';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import {
  verificationBadgeView,
  type GateSummary,
} from '@/app/documents/_components/verification-badge';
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
} from '../[id]/onboarding/_components/checklist';

export type OnboardingOverrideRequest = {
  id: string;
  employeeId?: string | null;
  reason: string | null;
  status: string;
  requestedBy?: string | null;
  requestedByName: string | null;
  decidedBy?: string | null;
  decidedByName?: string | null;
  createdAt: string | null;
  decidedAt?: string | null;
  missing: string[];
};

export type OnboardingChecklistResponse = {
  employeeId: string;
  requirements: { documentType: string; label: string; required: boolean }[];
  documents: {
    documentType: string;
    status: string;
    verificationStatus: string;
    providerId: string | null;
    verifiedAt: string | null;
    identifierMasked?: string | null;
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
  overrideRequests: OnboardingOverrideRequest[];
};

export interface OnboardingChecklistState {
  data: OnboardingChecklistResponse | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
}

export interface EmployeeChecklistView {
  pan?: string;
  uan?: string;
  esicIpNumber?: string;
  aadhaarRef?: string;
  bankAccounts?: ChecklistBankAccount[];
}

type GrantedOverride = {
  id: string;
  reason: string;
  actorName: string | null;
  requestedByName: string | null;
  createdAt: string | null;
  revokedAt: string | null;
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

/** The standard joining requirements an administrator may apply in one go. */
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

export interface OnboardingPanelProps {
  employeeId: string;
  /** The Documents page's own checklist query, shared so both stay in step. */
  checklist: OnboardingChecklistState;
  /** The employee record (for the bank-account and statutory checklist rows). */
  employee: EmployeeChecklistView | null;
  /** Bumped after an override action so the history list reloads. */
  refreshSignal?: number;
}

export function OnboardingPanel({
  employeeId,
  checklist,
  employee,
  refreshSignal = 0,
}: OnboardingPanelProps) {
  const overrides = useApi<{ items: GrantedOverride[] }>(
    employeeId ? `/v1/employees/${employeeId}/onboarding/overrides` : null,
  );
  const salary = useApi<{ items: ChecklistSalaryVersion[] }>(
    employeeId ? `/v1/employees/${employeeId}/salary-versions` : null,
  );
  const letters = useApi<{ items: ChecklistLetter[] }>(
    employeeId ? `/v1/employees/${employeeId}/letters` : null,
  );
  const preflight = useApi<PreflightResponse>(
    employeeId ? `/v1/onboarding/preflight?employeeId=${employeeId}` : null,
  );

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setActionError(null);
    setNotice(null);
  }, [employeeId]);

  useEffect(() => {
    if (refreshSignal > 0) overrides.refetch();
    // overrides.refetch is stable (useCallback), the signal is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);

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
      ...documentRows(
        checklist.data.requirements,
        onFile,
        `/employees/${employeeId}/documents`,
      ),
      salaryRow(salary.data?.items ?? [], `/employees/${employeeId}/salary`),
      bankRow(employee?.bankAccounts ?? [], `/employees/${employeeId}/documents`),
      ...statutoryRows(
        {
          pan: employee?.pan,
          uan: employee?.uan,
          esicIpNumber: employee?.esicIpNumber,
          aadhaarRef: employee?.aadhaarRef,
        },
        `/employees/${employeeId}`,
      ),
      letterRow(
        letters.data?.items ?? [],
        `/employees/${employeeId}/offer-letter`,
        'Open Offer Letter tab',
      ),
    ];
  }, [checklist.data, salary.data, employee, letters.data, employeeId]);

  const progress = checklistProgress(rows);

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

  const overrideHistory = overrides.data?.items ?? [];

  return (
    <div className="space-y-4">
      {actionError && <ErrorBanner message={actionError} onRetry={() => setActionError(null)} />}
      {notice && (
        <p role="status" className="text-sm text-[var(--muted)]">
          {notice}
        </p>
      )}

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
            <Button
              className="min-h-[44px]"
              onClick={() => void setStandardChecklist()}
              loading={busy}
            >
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
        id="onboarding-checklist"
        title="Onboarding checklist"
        subtitle={
          rows.length === 0
            ? 'Nothing to show yet.'
            : `${progress.done} of ${progress.total} items are settled.`
        }
      >
        {rows.length === 0 ? (
          checklist.loading ? (
            <Skeleton className="h-24 w-full" />
          ) : (
            <EmptyState
              title="No checklist yet"
              description="The employee's record is still loading, or the tenant has not asked for any documents."
            />
          )
        ) : (
          <div className="overflow-x-auto">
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
                          row.state === 'MISSING' && row.required === false
                            ? 'neutral'
                            : STATE_TONE[row.state]
                        }
                      >
                        {row.stateLabel}
                      </Badge>
                    </TD>
                    <TD>
                      {row.href ? (
                        <Link
                          href={row.href}
                          className="inline-flex min-h-[44px] items-center text-sm text-[var(--accent)] underline underline-offset-2 hover:opacity-90 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        >
                          {row.action ?? 'Open'}
                        </Link>
                      ) : (
                        <span className="text-xs text-[var(--muted)]">—</span>
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </Card>

      {/* The override HISTORY. The actions (ask, approve, refuse, revoke) live
          in the "Processing allowed" gate above, so nothing is repeated here. */}
      <Card
        title="Override history"
        subtitle="Every override is recorded with who, when and why - and it is never silent"
      >
        {overrides.error ? (
          <ErrorBanner message={overrides.error} onRetry={overrides.refetch} />
        ) : overrides.loading && !overrides.data ? (
          <Skeleton className="h-12 w-full" />
        ) : overrideHistory.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">
            No override has been recorded for this employee.
          </p>
        ) : (
          <ul className="space-y-3">
            {overrideHistory.map((override) => (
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
              </li>
            ))}
          </ul>
        )}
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
              <li
                key={`${finding.code}-${finding.employeeId}`}
                className="rounded-lg border border-[var(--border)] p-3"
              >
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

      <Alert tone="info" title="Where the rest of onboarding lives">
        <p>
          Document verification and audited overrides are in the three gates at the top of this
          tab. Salary is on the{' '}
          <Link
            href={`/employees/${employeeId}/salary`}
            className="font-medium underline underline-offset-2"
          >
            Salary tab
          </Link>
          , and the offer letter is on the{' '}
          <Link
            href={`/employees/${employeeId}/offer-letter`}
            className="font-medium underline underline-offset-2"
          >
            Offer Letter tab
          </Link>
          .
        </p>
      </Alert>
    </div>
  );
}
