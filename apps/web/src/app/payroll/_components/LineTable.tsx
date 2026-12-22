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
        <div className="text-xs font-semibold text-[var(--muted)] uppercase mb-1">{title}</div>
        <div className="overflow-x-auto">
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
                    <td colSpan={4} className="bg-[var(--background)]">
                      <TraceView trace={l.trace} code={l.code} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
        </div>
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

function TraceView({ trace, code }: { trace: PayrollLine['trace']; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(trace, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };
  return (
    <div className="text-xs space-y-2 p-2">
      <div className="flex justify-end">
        <button type="button" className="btn btn-secondary text-xs" onClick={copy}>
          {copied ? 'Copied' : 'Copy trace'}
        </button>
      </div>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div>
          <dt className="text-[var(--muted)]">Rule</dt>
          <dd className="font-medium">{trace.rule}</dd>
        </div>
        {trace.formula && (
          <div>
            <dt className="text-[var(--muted)]">Formula</dt>
            <dd className="mono">{trace.formula}</dd>
          </div>
        )}
        {trace.rulePack && (
          <div>
            <dt className="text-[var(--muted)]">Rule-pack version</dt>
            <dd className="mono">{trace.rulePack.code} v{trace.rulePack.version}</dd>
          </div>
        )}
        {trace.rounding && (
          <div>
            <dt className="text-[var(--muted)]">Rounding</dt>
            <dd>{trace.rounding}</dd>
          </div>
        )}
      </dl>
      {trace.inputs && Object.keys(trace.inputs).length > 0 && (
        <div>
          <div className="font-semibold text-[var(--muted)] mb-1">Inputs</div>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-1">
            {Object.entries(trace.inputs).map(([k, v]) => (
              <div key={k}>
                <dt className="text-[var(--muted)]">{k}</dt>
                <dd className="mono">{String(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {trace.notes && trace.notes.length > 0 && (
        <div>
          <div className="font-semibold text-[var(--muted)] mb-1">Notes</div>
          <ul className="ml-4 list-disc">{trace.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        </div>
      )}
      {trace.children && trace.children.length > 0 && (
        <div className="ml-2 border-l border-[var(--border)] pl-2">
          {trace.children.map((c, i) => <TraceView key={i} trace={c} code={code} />)}
        </div>
      )}
    </div>
  );
}
