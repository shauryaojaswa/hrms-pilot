'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate, rupees, rupeesWhole } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { PageHeader } from '@/components/ui/PageHeader';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { NAV_ICONS } from '@/components/layout/nav-icons';
import { ActionLink } from './_components/ActionLink';
import { NotLinkedCard, SelfLoading } from './_components/SelfStates';
import {
  currentMonth,
  daysLabel,
  employeeStatusLabel,
  lopLabel,
  monthBounds,
  regimeLabel,
} from './_components/labels';
import { missingDocuments, selfHeadline, type SelfChecklist } from './_components/self-documents';

/**
 * THE EMPLOYEE'S HOME.
 *
 * Not a data dump: an inbox of what needs a person, then the records they
 * come back for. Every card is a named domain object - a letter, a document,
 * a payslip, a leave request - with ONE action, and every number is the
 * product's own formatting: rupees with Indian grouping, dates en-IN.
 *
 * It reads only the self surface (`/v1/self/...`), where the route carries no
 * employee id: the employee is whoever the session resolves to.
 *
 * It never invents a destination. The nav's unready items are not linked here
 * either; a card links only to a page that exists.
 */

type Profile = {
  id: string;
  employeeCode: string;
  fullName: string;
  email: string | null;
  dateOfJoining: string;
  dateOfExit: string | null;
  status: string;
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

type Letter = {
  id: string;
  kind: string;
  letterNumber: string;
  status: string;
  generatedAt: string | null;
  acceptedAt: string | null;
};

type LeaveRequest = {
  id: string;
  leaveType: string | null;
  startDate: string;
  endDate: string;
  days: string;
  status: string;
  createdAt: string;
};

type Balance = {
  leaveTypeId: string;
  leaveType: string;
  balanceDays: string;
  pendingDays: string;
};

type SalaryVersion = {
  id: string;
  ctcPaise: string;
  validFrom: string;
  validTo: string | null;
};

type AttendanceDay = {
  date: string;
  status: string;
  workedMinutes: number;
  lopWeight: string;
};

type TdsDeclaration = {
  id: string;
  regime: string;
  financialYear: string;
  current: boolean;
};

export default function SelfHomePage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [documents, setDocuments] = useState<SelfChecklist | null>(null);
  const [letters, setLetters] = useState<Letter[]>([]);
  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [salary, setSalary] = useState<SalaryVersion | null>(null);
  const [attendance, setAttendance] = useState<{ days: number; lopDays: number } | null>(null);
  const [declaration, setDeclaration] = useState<TdsDeclaration | null>(null);
  // A failed read is not an empty one: the cards say "could not load",
  // never "no payslip" or "nothing waiting" when the answer is unknown.
  const [failed, setFailed] = useState({
    payslips: false,
    documents: false,
    letters: false,
    leave: false,
    balances: false,
    salary: false,
    attendance: false,
    tax: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      let me: Profile;
      try {
        me = await api.get<Profile>('/v1/self/profile');
      } catch (e: any) {
        // An account that is not linked to an employee yet is not an error -
        // it is a person who has not redeemed their invite.
        if (e?.status === 403) {
          setProfile(null);
          setUnbound(true);
          return;
        }
        throw e;
      }
      setProfile(me);

      const month = currentMonth();
      const { from, to } = monthBounds(month);
      const [ps, docs, ls, lr, lb, sv, at, td] = await Promise.allSettled([
        api.get<{ items: Payslip[] }>('/v1/self/payslips'),
        api.get<SelfChecklist>('/v1/self/documents'),
        api.get<{ items: Letter[] }>('/v1/self/letters'),
        api.get<{ items: LeaveRequest[] }>('/v1/self/leave-requests'),
        api.get<{ items: Balance[] }>('/v1/self/leave-balances'),
        api.get<{ items: SalaryVersion[] }>('/v1/self/salary-versions'),
        api.get<{ items: AttendanceDay[] }>(
          `/v1/self/attendance?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        ),
        api.get<{ items: TdsDeclaration[] }>('/v1/self/tds-declarations'),
      ]);
      if (ps.status === 'fulfilled') setPayslips(ps.value?.items ?? []);
      if (docs.status === 'fulfilled') setDocuments(docs.value);
      if (ls.status === 'fulfilled') setLetters(ls.value?.items ?? []);
      if (lr.status === 'fulfilled') setLeaveRequests(lr.value?.items ?? []);
      if (sv.status === 'fulfilled') setSalary(sv.value?.items?.[0] ?? null);
      if (lb.status === 'fulfilled') {
        const items = lb.value?.items ?? [];
        setBalances(Array.isArray(items) ? items : []);
      }
      if (at.status === 'fulfilled') {
        const days = at.value?.items ?? [];
        setAttendance({
          days: days.length,
          lopDays: days.reduce((sum, day) => sum + Number(day.lopWeight ?? 0), 0),
        });
      }
      if (td.status === 'fulfilled') {
        setDeclaration(
          (td.value?.items ?? []).find((item) => item.current) ?? null,
        );
      }
      setFailed({
        payslips: ps.status === 'rejected',
        documents: docs.status === 'rejected',
        letters: ls.status === 'rejected',
        leave: lr.status === 'rejected',
        balances: lb.status === 'rejected',
        salary: sv.status === 'rejected',
        attendance: at.status === 'rejected',
        tax: td.status === 'rejected',
      });
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your home page');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Home" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error || !profile) {
    return (
      <div className="space-y-4">
        <PageHeader title="Home" />
        <ErrorBanner message={error ?? 'Could not load your home page'} onRetry={load} />
      </div>
    );
  }

  const firstName = profile.fullName.trim().split(/\s+/)[0] || profile.fullName;
  const latest = payslips[0];
  const lettersToAccept = letters.filter((letter) => letter.status !== 'ACKNOWLEDGED');
  const pendingLeave = leaveRequests.filter((request) => request.status === 'PENDING');
  const missing = missingDocuments(documents);
  const someFailed = Object.values(failed).some(Boolean);

  const tasks: Array<{ key: string; icon: keyof typeof NAV_ICONS; title: string; body: string; href: string; action: string }> = [];
  if (lettersToAccept.length > 0) {
    tasks.push({
      key: 'letters',
      icon: 'letters',
      title:
        lettersToAccept.length === 1
          ? 'A letter needs your acceptance'
          : `${lettersToAccept.length} letters need your acceptance`,
      body: 'Read it, then accept it with your name. This is an electronic acceptance - not a digital signature.',
      href: '/self/letters',
      action: 'Read and accept',
    });
  }
  if (missing.length > 0) {
    tasks.push({
      key: 'documents',
      icon: 'documents',
      title: missing.length === 1 ? 'A document is still needed' : `${missing.length} documents are still needed`,
      body: `Your employer asked for: ${missing.map((row) => row.label).join(', ')}.`,
      href: '/self/documents',
      action: 'Add the document',
    });
  }
  if (pendingLeave.length > 0) {
    tasks.push({
      key: 'leave',
      icon: 'leave',
      title: pendingLeave.length === 1 ? 'A leave request is waiting for a decision' : `${pendingLeave.length} leave requests are waiting`,
      body: 'Your employer has not approved or rejected them yet.',
      href: '/self/leave',
      action: 'See your leave',
    });
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Hello, ${firstName}`}
        subtitle={`${profile.employeeCode} · joined ${formatDate(profile.dateOfJoining)}`}
        actions={<StatusBadge status={profile.status} label={employeeStatusLabel(profile.status)} />}
      />

      <section aria-labelledby="needs-you" className="space-y-3">
        <h2 id="needs-you" className="text-base font-semibold">
          What needs you
        </h2>
        {tasks.length === 0 ? (
          someFailed ? (
            <EmptyState
              title="Some of your information could not be loaded"
              description="This list may be incomplete. Try again, or open the cards below."
              action={
                <Button variant="secondary" className="min-h-[44px]" onClick={load}>
                  Try again
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="Nothing needs you right now"
              description="When a letter, a document or a leave decision needs you, it appears here."
            />
          )
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            {tasks.map((task) => {
              const Icon = NAV_ICONS[task.icon];
              return (
                <Card key={task.key} className="flex flex-col gap-3">
                  <div className="flex items-start gap-3">
                    <span aria-hidden className="mt-0.5 shrink-0 text-[var(--accent)]">
                      <Icon className="h-5 w-5" strokeWidth={1.75} />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold">{task.title}</h3>
                      <p className="mt-1 text-xs text-[var(--muted)]">{task.body}</p>
                    </div>
                  </div>
                  <div className="mt-auto">
                    <ActionLink href={task.href}>{task.action}</ActionLink>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      <section aria-labelledby="your-records" className="space-y-3">
        <h2 id="your-records" className="text-base font-semibold">
          Your records
        </h2>
        <div className="grid gap-4 md:grid-cols-2">
          <Card
            title="Latest payslip"
            subtitle={latest ? latest.label : failed.payslips ? 'Could not load' : 'No payslip yet'}
          >
            {latest ? (
              <>
                <p className="text-xs text-[var(--muted)]">Net pay</p>
                <p className="num text-2xl font-semibold">{rupees(latest.netPaisa)}</p>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  Gross {rupees(latest.grossPaisa)} · deductions {rupees(latest.deductionsPaisa)}
                </p>
              </>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                {failed.payslips
                  ? 'Your payslips could not be loaded right now.'
                  : 'Your payslips appear here after your employer runs payroll.'}
              </p>
            )}
            <div className="mt-3">
              <ActionLink href="/self/payslips" variant={latest ? 'primary' : 'secondary'}>
                Open your payslips
              </ActionLink>
            </div>
          </Card>

          <Card title="Leave" subtitle="Balances and requests">
            {balances.length > 0 ? (
              <ul className="space-y-1 text-sm">
                {balances.slice(0, 3).map((balance) => (
                  <li key={balance.leaveTypeId} className="flex items-center justify-between gap-2">
                    <span>{balance.leaveType}</span>
                    <span className="num text-[var(--muted)]">{daysLabel(balance.balanceDays)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                {failed.balances
                  ? 'Your leave balances could not be loaded right now.'
                  : 'No leave types are set up yet.'}
              </p>
            )}
            {failed.leave && (
              <p className="mt-2 text-xs text-[var(--muted)]">
                Your leave requests could not be loaded right now.
              </p>
            )}
            {pendingLeave.length > 0 && (
              <p className="mt-2 text-xs text-[var(--muted)]">
                {pendingLeave.length === 1
                  ? 'One request is waiting for a decision.'
                  : `${pendingLeave.length} requests are waiting for a decision.`}
              </p>
            )}
            <div className="mt-3">
              <ActionLink href="/self/leave" variant="secondary">
                See your leave
              </ActionLink>
            </div>
          </Card>

          <Card
            title="Documents"
            subtitle={failed.documents ? 'Could not load' : selfHeadline(documents)}
          >
            {failed.documents ? (
              <p className="text-sm text-[var(--muted)]">
                Your document checklist could not be loaded right now.
              </p>
            ) : missing.length > 0 ? (
              <p className="text-sm">
                Still needed: {missing.map((row) => row.label).join(', ')}.
              </p>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                Nothing is missing from what your employer asked for. A document on file is not an
                identity verification.
              </p>
            )}
            <div className="mt-3">
              <ActionLink href="/self/documents" variant="secondary">
                Open your documents
              </ActionLink>
            </div>
          </Card>

          <Card
            title="Letters"
            subtitle={
              failed.letters
                ? 'Could not load'
                : lettersToAccept.length > 0
                  ? `${lettersToAccept.length} waiting for your acceptance`
                  : 'Nothing waiting for you'
            }
          >
            {failed.letters ? (
              <p className="text-sm text-[var(--muted)]">Your letters could not be loaded right now.</p>
            ) : letters.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">Letters from your employer appear here.</p>
            ) : (
              <ul className="space-y-1 text-sm">
                {letters.slice(0, 3).map((letter) => (
                  <li key={letter.id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{letter.letterNumber}</span>
                    <span className="shrink-0 text-xs text-[var(--muted)]">
                      {letter.status === 'ACKNOWLEDGED' ? 'Accepted' : 'Waiting for you'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3">
              <ActionLink href="/self/letters" variant="secondary">
                Open your letters
              </ActionLink>
            </div>
          </Card>

          <Card
            title="Salary"
            subtitle={
              salary
                ? `Effective from ${formatDate(salary.validFrom)}`
                : failed.salary
                  ? 'Could not load'
                  : 'No salary structure on file'
            }
          >
            {salary ? (
              <>
                <p className="text-xs text-[var(--muted)]">Annual CTC</p>
                <p className="num text-2xl font-semibold">{rupeesWhole(salary.ctcPaise)}</p>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  Your monthly breakdown is on your payslips.
                </p>
              </>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                {failed.salary
                  ? 'Your salary details could not be loaded right now.'
                  : 'Your salary structure appears here once your employer records it.'}
              </p>
            )}
          </Card>

          <Card title="Attendance" subtitle="This month">
            {failed.attendance ? (
              <p className="text-sm text-[var(--muted)]">
                Your attendance could not be loaded right now.
              </p>
            ) : attendance && attendance.days > 0 ? (
              <p className="text-sm">
                {attendance.days} {attendance.days === 1 ? 'day' : 'days'} recorded
                {attendance.lopDays > 0 ? ` · LOP ${lopLabel(attendance.lopDays)}` : ''}
              </p>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                No attendance recorded this month yet.
              </p>
            )}
            <div className="mt-3">
              <ActionLink href="/self/attendance" variant="secondary">
                See your attendance
              </ActionLink>
            </div>
          </Card>

          <Card
            title="Tax"
            subtitle={
              declaration
                ? `FY ${declaration.financialYear}`
                : failed.tax
                  ? 'Could not load'
                  : 'No current declaration'
            }
          >
            {declaration ? (
              <p className="text-sm">{regimeLabel(declaration.regime)}</p>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                {failed.tax
                  ? 'Your tax declarations could not be loaded right now.'
                  : 'No declaration is open for payroll right now. Your employer records your declaration.'}
              </p>
            )}
            <div className="mt-3">
              <ActionLink href="/self/tax" variant="secondary">
                See your tax declarations
              </ActionLink>
            </div>
          </Card>
        </div>
      </section>

      <Card title="Your record" subtitle="Who this page is about">
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-[var(--muted)]">Name</dt>
            <dd>{profile.fullName}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--muted)]">Employee code</dt>
            <dd className="mono">{profile.employeeCode}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--muted)]">Joined</dt>
            <dd>{formatDate(profile.dateOfJoining)}</dd>
          </div>
          {profile.email && (
            <div>
              <dt className="text-xs text-[var(--muted)]">Email</dt>
              <dd className="break-words">{profile.email}</dd>
            </div>
          )}
          {profile.dateOfExit && (
            <div>
              <dt className="text-xs text-[var(--muted)]">Last working day</dt>
              <dd>{formatDate(profile.dateOfExit)}</dd>
            </div>
          )}
          <div>
            <dt className="text-xs text-[var(--muted)]">Status</dt>
            <dd>
              <StatusBadge status={profile.status} label={employeeStatusLabel(profile.status)} />
            </dd>
          </div>
        </dl>
      </Card>
    </div>
  );
}
