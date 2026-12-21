import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react';

export interface TableProps { children: ReactNode; className?: string; }
export function Table({ children, className }: TableProps) {
  // `relative` is load-bearing: a visually-hidden (absolutely positioned)
  // label inside a cell would otherwise take the document as its containing
  // block, escape this scroll container and widen the whole page on a phone.
  return <div className="relative overflow-x-auto"><table className={`table ${className ?? ''}`.trim()}>{children}</table></div>;
}
export function THead({ children }: { children: ReactNode }) { return <thead>{children}</thead>; }
export function TBody({ children }: { children: ReactNode }) { return <tbody>{children}</tbody>; }
export function TR({ children }: { children: ReactNode }) { return <tr>{children}</tr>; }
export function TH({ children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) { return <th {...rest}>{children}</th>; }
export function TD({ children, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) { return <td {...rest}>{children}</td>; }

export interface EmptyTableRowProps { colSpan: number; children: ReactNode; }
export function EmptyTableRow({ colSpan, children }: EmptyTableRowProps) {
  return <tr><td colSpan={colSpan} className="text-center text-[var(--muted)] py-6">{children}</td></tr>;
}