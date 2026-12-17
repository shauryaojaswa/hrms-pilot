'use client';

import { rupees } from '@/lib/format';

export function TotalsCards({ gross, deductions, net, employer, employees }: {
  gross: string; deductions: string; net: string; employer: string; employees: number;
}) {
  const items = [
    { label: 'Gross', value: gross },
    { label: 'Deductions', value: deductions },
    { label: 'Net', value: net },
    { label: 'Employer cost', value: employer },
    { label: 'Employees', value: null, raw: employees },
  ];
  return (
    <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
      {items.map((it) => (
        <div key={it.label} className="card p-3">
          <div className="text-xs text-muted">{it.label}</div>
          <div className="text-lg font-semibold mono">
            {it.value !== null ? rupees(it.value) : it.raw}
          </div>
        </div>
      ))}
    </div>
  );
}
