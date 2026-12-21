'use client';

import { useEffect, useState } from 'react';
import { api, API_BASE } from '@/lib/api';
import { rupees } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { DocumentsPanel } from './_components/DocumentsPanel';

type Employee = {
  id: string;
  employeeCode: string;
  fullName: string;
  dateOfJoining: string;
  status: string;
  locationId?: string;
};

type Payslip = {
  runId: string;
  label: string;
  grossPaisa: string;
  deductionsPaisa: string;
  netPaisa: string;
};

/**
 * THE EMPLOYEE'S PAGE.
 *
 * Everything here is the employee's OWN record, and the calls that carry it
 * come from the self surface (`/v1/self/...`), where the route carries no
 * employee id at all: the employee is whoever the session resolves to, and
 * the database narrows the rows to them as well.
 *
 * THE ACCOUNT WITH NO EMPLOYEE
 *
 * An account can exist without being linked to an employee - that is what a
 * person who signed themselves up has, until they redeem an invite. The
 * page says so in words and points at the way to fix it. It does not show an
 * error, and it does not show somebody else's record.
 */
export default function SelfPage() {
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [attendance, setAttendance] = useState<any>(null);
  const [leave, setLeave] = useState<any>(null);
  const [salaryVersions, setSalaryVersions] = useState<any[]>([]);
  const [tds, setTds] = useState<any>(null);
  const [pdfPassword, setPdfPassword] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);

  useEffect(() => {
    (async () => {
      setLoading(true);
      setError(null);
      setUnbound(false);
      try {
        // The self surface: no employee id in the route, and the row is
        // narrowed by the policy to the employee the session resolves to.
        let me: any;
        try {
          me = await api.get('/v1/self/profile');
        } catch (e: any) {
          // An account that is not linked to an employee yet is not an error
          // - it is a person who has not redeemed their invite.
          if (e?.status === 403) {
            setUnbound(true);
            setEmployee(null);
            return;
          }
          throw e;
        }
        setEmployee(me);
        const id = me.id;
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const last = new Date(y, now.getMonth() + 1, 0).getDate();
        const start = `${y}-${m}-01`;
        const end = `${y}-${m}-${String(last).padStart(2, '0')}`;
        const [ps, att, lb, sv] = await Promise.allSettled([
          api.get('/v1/payroll/payslips'),
          api.get(`/v1/attendance/sheet?employeeId=${id}&periodStart=${start}&periodEnd=${end}`),
          api.get(`/v1/leave/balance?employeeId=${id}`),
          api.get('/v1/self/salary-versions'),
        ]);
        if (ps.status === 'fulfilled') setPayslips((ps.value as any)?.items ?? []);
        if (att.status === 'fulfilled') setAttendance(att.value);
        if (lb.status === 'fulfilled') setLeave(lb.value);
        if (sv.status === 'fulfilled') {
          setSalaryVersions((sv.value as any)?.items ?? (sv.value as any) ?? []);
        }
        try {
          const t: any = await api.get(`/v1/employees/${id}/tds-declaration`);
          setTds(t);
        } catch {
          setTds(null);
        }
        // The payslip PDF is password-protected. The employee is told the
        // password here, next to the download, so nobody has to guess and
        // nobody has to open a ticket to find out.
        try {
          const pw: any = await api.get('/v1/payroll/payslip-password');
          setPdfPassword(pw?.password ?? null);
        } catch {
          setPdfPassword(null);
        }
      } catch (e: any) {
        setError(e?.message ?? 'Failed to load');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  if (loading) return <div className="p-4"><Skeleton className="h-12" /></div>;

  if (unbound) {
    return (
      <div className="p-4 space-y-4">
        <h1 className="text-xl font-semibold">My self-service</h1>
        <Card title="Your account is not linked to an employee record yet">
          <p className="text-sm">
            You are signed in, but this account is not attached to an employee record, so there is
            nothing to show here yet - and nothing anybody else can see either.
          </p>
          <p className="mt-2 text-sm text-[var(--muted)]">
            Ask your employer for an invite code. It is a single-use code that expires; enter it on
            the sign-in page and your account will be linked to your employee record.
          </p>
          <div className="mt-3">
            <a href="/login">
              <Button variant="secondary">Go to the sign-in page</Button>
            </a>
          </div>
        </Card>
      </div>
    );
  }

  if (error) return <div className="p-4"><ErrorBanner message={error} /></div>;

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">My self-service</h1>

      <Card>
        <h2 className="font-medium mb-2">Who I am</h2>
        {employee ? (
          <div className="space-y-1 text-sm">
            <div><span className="text-[var(--muted)]">Employee code:</span> {employee.employeeCode}</div>
            <div><span className="text-[var(--muted)]">Name:</span> {employee.fullName}</div>
            <div><span className="text-[var(--muted)]">Date of joining:</span> {employee.dateOfJoining}</div>
            <div><span className="text-[var(--muted)]">Status:</span> <Badge>{employee.status}</Badge></div>
          </div>
        ) : <EmptyState title="No employee record" />}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">My payslip PDF password</h2>
        {pdfPassword ? (
          <div className="text-sm space-y-1">
            <p className="text-[var(--muted)]">
              Your payslip PDFs are protected. When the PDF opens, your reader will ask for a
              password - this is it. Write it down or keep it here: it opens every payslip PDF you
              download, and nobody else&apos;s.
            </p>
            <div className="font-mono text-base tracking-wider">
              {pdfPassword}
            </div>
          </div>
        ) : (
          <p className="text-sm text-[var(--muted)]">
            Your payslip PDFs are protected and the password is not showing. Ask your payroll
            manager for it - they can look it up - so that you can open the PDF you download.
          </p>
        )}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">My payslips</h2>
        {payslips.length === 0 ? <EmptyState title="No payslips yet" /> : (
          <table className="table">
            <thead><tr><th>Period</th><th>Gross</th><th>Deductions</th><th>Net</th><th></th></tr></thead>
            <tbody>
              {payslips.map((p) => (
                <tr key={p.runId}>
                  <td>{p.label}</td>
                  <td>{rupees(p.grossPaisa)}</td>
                  <td>{rupees(p.deductionsPaisa)}</td>
                  <td>{rupees(p.netPaisa)}</td>
                  <td>
                    <div className="flex gap-2">
                      <a href={`${API_BASE}/v1/payroll/payslips/${employee?.id}?runId=${encodeURIComponent(p.runId)}&format=html`} target="_blank" rel="noreferrer">
                        <Button variant="secondary">Open</Button>
                      </a>
                      <a
                        href={`${API_BASE}/v1/payroll/payslips/${employee?.id}/pdf?runId=${encodeURIComponent(p.runId)}`}
                        target="_blank"
                        rel="noreferrer"
                        title={pdfPassword ? 'This PDF is password-protected. Your password is shown above.' : 'This PDF is password-protected.'}
                      >
                        <Button variant="secondary">PDF</Button>
                      </a>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">My attendance (this month)</h2>
        {attendance ? (
          <div className="text-sm space-y-1">
            {Object.entries(attendance?.summary ?? attendance).map(([k, v]) => (
              <div key={k}><span className="text-[var(--muted)]">{k}:</span> {String(v)}</div>
            ))}
          </div>
        ) : <EmptyState title="No attendance data" />}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">My leave balance</h2>
        {leave ? (
          <div className="text-sm space-y-1">
            {Object.entries(leave).map(([k, v]) => (
              <div key={k}><span className="text-[var(--muted)]">{k}:</span> {String(v)}</div>
            ))}
          </div>
        ) : <EmptyState title="No leave data" />}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">My salary structure</h2>
        {salaryVersions.length === 0 ? <EmptyState title="No salary versions" /> : (
          <ul className="text-sm space-y-1">
            {salaryVersions.map((v: any, i: number) => (
              <li key={v.id ?? i}>
                {v.validFrom ?? v.valid_from} — CTC {v.ctcPaise ?? v.ctc_paisa ? rupees(String(v.ctcPaise ?? v.ctc_paisa)) : ''}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">My TDS declaration</h2>
        {tds ? (
          <div className="text-sm space-y-1">
            {Object.entries(tds).map(([k, v]) => (
              <div key={k}><span className="text-[var(--muted)]">{k}:</span> {String(v)}</div>
            ))}
          </div>
        ) : <EmptyState title="No TDS declaration on file" />}
      </Card>

      {/* The documents the employee uploads, and the three gates. */}
      <DocumentsPanel />
    </div>
  );
}
