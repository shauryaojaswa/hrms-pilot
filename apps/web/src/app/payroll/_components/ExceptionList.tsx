'use client';

import { Badge } from './ui';
import type { ExceptionItem } from './types';

export function ExceptionList({ items, onSelect }: { items: ExceptionItem[]; onSelect?: (code: string) => void }) {
  if (items.length === 0) return <div className="text-sm text-muted">No exceptions.</div>;
  return (
    <ul className="space-y-2">
      {items.map((e, i) => (
        <li key={i} className="card p-2 text-sm">
          <div className="row">
            <Badge tone={e.severity === 'BLOCKER' ? 'danger' : 'warning'}>{e.severity ?? 'WARNING'}</Badge>
            <span className="mono text-xs">{e.employeeCode}</span>
            <span className="font-medium">{e.code}</span>
          </div>
          <div className="mt-1">{e.message}</div>
          {onSelect && (
            <button className="btn btn-secondary text-xs mt-1" onClick={() => onSelect(e.employeeCode)}>View employee</button>
          )}
        </li>
      ))}
    </ul>
  );
}
