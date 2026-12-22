'use client';

import { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import type { ExceptionItem } from './types';

export function ExceptionList({ items, onSelect }: { items: ExceptionItem[]; onSelect?: (code: string) => void }) {
  // Group by code so the same issue is not repeated once per employee.
  const groups = new Map<string, { code: string; severity?: 'BLOCKER' | 'WARNING'; message: string; employees: string[] }>();
  for (const e of items) {
    const key = `${e.code}\u0000${e.message}`;
    const g = groups.get(key);
    if (g) g.employees.push(e.employeeCode);
    else groups.set(key, { code: e.code, severity: e.severity, message: e.message, employees: e.employeeCode ? [e.employeeCode] : [] });
  }
  const list = Array.from(groups.values());
  if (list.length === 0) return <div className="text-sm text-[var(--muted)]">No exceptions.</div>;
  return (
    <ul className="space-y-2">
      {list.map((g, i) => (
        <ExceptionGroup key={i} group={g} onSelect={onSelect} />
      ))}
    </ul>
  );
}

function ExceptionGroup({ group, onSelect }: { group: { code: string; severity?: 'BLOCKER' | 'WARNING'; message: string; employees: string[] }; onSelect?: (code: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="card p-2 text-sm">
      <div className="row">
        <Badge tone={group.severity === 'BLOCKER' ? 'danger' : 'warning'}>{group.severity ?? 'WARNING'}</Badge>
        <span className="mono text-xs">{group.code}</span>
        <span className="font-medium">{group.message}</span>
        <span className="text-xs text-[var(--muted)]">({group.employees.length} employee{group.employees.length === 1 ? '' : 's'})</span>
      </div>
      {group.employees.length > 0 && (
        <button type="button" className="btn btn-secondary text-xs mt-1" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide affected employees' : 'Show affected employees'}
        </button>
      )}
      {open && (
        <ul className="mt-1 ml-2 space-y-1">
          {group.employees.map((c, j) => (
            <li key={j} className="flex items-center gap-2">
              <span className="mono text-xs">{c}</span>
              {onSelect && (
                <button type="button" className="btn btn-secondary text-xs" onClick={() => onSelect(c)}>View employee</button>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}