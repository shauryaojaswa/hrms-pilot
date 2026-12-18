'use client';

import { rupees, paiseToBigInt } from '@/lib/format';

// The paise parser is shared: a display helper that can throw on a malformed
// value is a blank page.

export function VarianceStrip({ current, previous }: {
  current: { gross: string; deductions: string; net: string; employer: string };
  previous: { gross: string; deductions: string; net: string; employer: string } | null;
}) {
  if (!previous) return null;
  const rows = [
    { label: 'Gross', cur: current.gross, prev: previous.gross },
    { label: 'Deductions', cur: current.deductions, prev: previous.deductions },
    { label: 'Net', cur: current.net, prev: previous.net },
    { label: 'Employer cost', cur: current.employer, prev: previous.employer },
  ];
  return (
    <div className="card p-3 grid grid-cols-2 md:grid-cols-4 gap-2">
      {rows.map((r) => {
        const diff = paiseToBigInt(r.cur) - paiseToBigInt(r.prev);
        const up = diff > 0n;
        const down = diff < 0n;
        return (
          <div key={r.label}>
            <div className="text-xs text-muted">{r.label} vs prev</div>
            <div className={`mono text-sm ${up ? 'text-green-600' : down ? 'text-red-600' : ''}`}>
              {up ? '▲' : down ? '▼' : '—'} {rupees((diff < 0n ? -diff : diff).toString())}
            </div>
          </div>
        );
      })}
    </div>
  );
}
