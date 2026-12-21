'use client';

import { Fragment, useState } from 'react';
import { rupees } from '@/lib/format';
import type { PayrollLine } from './types';

export function LineTable({ lines }: { lines: PayrollLine[] }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const groups: Record<string, PayrollLine[]> = { EARNING: [], DEDUCTION: [], EMPLOYER: [], INFORMATIONAL: [] };
  for (const l of lines) (groups[l.kind] ?? (groups[l.kind] = [])).push(l);

  const renderGroup = (kind: string, title: string) => {
    const items = groups[kind] ?? [];
    if (items.length === 0) return null;
    return (
      <div className="mb-3">
        <div className="text-xs font-semibold text-muted uppercase mb-1">{title}</div>
        <table className="table">
          <thead>
            <tr><th>Code</th><th>Label</th><th className="text-right">Amount</th><th></th></tr>
          </thead>
          <tbody>
            {items.map((l) => (
              <Fragment key={l.code}>
                <tr>
                  <td className="mono text-xs">{l.code}</td>
                  <td>{l.name}</td>
                  <td className="text-right mono">{rupees(l.amountPaise)}</td>
                  <td>
                    <button className="btn btn-secondary text-xs" onClick={() => setExpanded(expanded === l.code ? null : l.code)}>
                      {expanded === l.code ? 'Hide trace' : 'Trace'}
                    </button>
                  </td>
                </tr>
                {expanded === l.code && (
                  <tr>
                    <td colSpan={4} className="bg-gray-50">
                      <TraceView trace={l.trace} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div>
      {renderGroup('EARNING', 'Earnings')}
      {renderGroup('DEDUCTION', 'Deductions')}
      {renderGroup('EMPLOYER', 'Employer contributions')}
      {renderGroup('INFORMATIONAL', 'Informational')}
    </div>
  );
}

function TraceView({ trace }: { trace: PayrollLine['trace'] }) {
  return (
    <div className="text-xs space-y-1 p-2">
      <div><span className="font-semibold">Rule:</span> {trace.rule}</div>
      {trace.formula && <div><span className="font-semibold">Formula:</span> <span className="mono">{trace.formula}</span></div>}
      {trace.rulePack && <div><span className="font-semibold">Rule pack:</span> {trace.rulePack.code} v{trace.rulePack.version}</div>}
      {trace.rounding && <div><span className="font-semibold">Rounding:</span> {trace.rounding}</div>}
      {trace.inputs && Object.keys(trace.inputs).length > 0 && (
        <div>
          <span className="font-semibold">Inputs:</span>
          <ul className="ml-4 list-disc">
            {Object.entries(trace.inputs).map(([k, v]) => <li key={k}>{k}: {String(v)}</li>)}
          </ul>
        </div>
      )}
      {trace.notes && trace.notes.length > 0 && (
        <div>
          <span className="font-semibold">Notes:</span>
          <ul className="ml-4 list-disc">{trace.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        </div>
      )}
      {trace.children && trace.children.length > 0 && (
        <div className="ml-2 border-l pl-2">
          {trace.children.map((c, i) => <TraceView key={i} trace={c} />)}
        </div>
      )}
    </div>
  );
}
