import Link from 'next/link';
import { Card } from '@/components/ui/Card';
import { PageHeader } from '@/components/ui/PageHeader';

/**
 * THE REPORTS HUB.
 *
 * One page listing every report the company can read, with a line saying what
 * each answers. The four people reports and the missing-document report are
 * separate screens; this page is only the way to them.
 */
interface ReportLink {
  href: string;
  title: string;
  description: string;
}

const REPORTS: ReportLink[] = [
  {
    href: '/reports/employee-master',
    title: 'Employee master',
    description:
      'Every employee with status, engagement, joining date, location, department and masked mobile.',
  },
  {
    href: '/reports/headcount',
    title: 'Headcount',
    description: 'People currently on the rolls, grouped by status, location and employment type.',
  },
  {
    href: '/reports/joiners-leavers',
    title: 'Joiners and leavers',
    description: 'Who joined and who left in a period, with counts for the period.',
  },
  {
    href: '/reports/leave-balances',
    title: 'Leave balances',
    description: 'The leave ledger summed per employee and leave type - a zero is a real balance.',
  },
  {
    href: '/reports/attendance',
    title: 'Attendance register',
    description: 'Day marks from the attendance sheet with marked, in-service and unmarked day coverage.',
  },
  {
    href: '/reports/documents',
    title: 'Missing documents',
    description: 'Who has not submitted a required document yet, computed live from the checklist.',
  },
];

export default function ReportsPage() {
  return (
    <div className="space-y-4">
      <PageHeader
        title="Reports"
        subtitle="Read-only views over your people data. Every report downloads as CSV, Excel or PDF with the filters you chose."
      />
      <Card
        title="Available reports"
        subtitle="Pick a report to filter it and download it."
      >
        <ul className="divide-y divide-[var(--border)]">
          {REPORTS.map((report) => (
            <li key={report.href} className="py-3 first:pt-0 last:pb-0">
              <Link
                href={report.href}
                className="font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                {report.title}
              </Link>
              <p className="mt-0.5 text-xs text-[var(--muted)]">{report.description}</p>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
