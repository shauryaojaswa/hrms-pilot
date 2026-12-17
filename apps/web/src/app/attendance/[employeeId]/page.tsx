import { DayGrid } from './DayGrid';

export default async function EmployeeAttendancePage({
  params,
  searchParams,
}: {
  params: Promise<{ employeeId: string }>;
  searchParams: Promise<{ periodStart?: string; periodEnd?: string }>;
}) {
  const { employeeId } = await params;
  const query = await searchParams;
  return (
    <DayGrid
      employeeId={employeeId}
      initialPeriodStart={query.periodStart}
      initialPeriodEnd={query.periodEnd}
    />
  );
}
