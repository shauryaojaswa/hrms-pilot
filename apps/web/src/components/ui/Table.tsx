import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react';

export type TableDensity = 'compact' | 'comfortable';
export type TableAlign = 'left' | 'right' | 'center';

export interface TableProps {
  children: ReactNode;
  className?: string;
  /** Compact is 32px rows (an operator scanning a month); comfortable is the default. */
  density?: TableDensity;
  /**
   * A totals row, rendered in <tfoot> after the data. A payroll table that
   * sums money owes the reader the sum inside the table, not only in a card
   * above it.
   */
  totals?: ReactNode;
  /**
   * Give the table its own vertical scroll area (any CSS length, e.g. '70vh').
   * With it the header sticks; without it the page scrolls and a sticky
   * header would have nothing to stick to.
   */
  maxHeight?: string;
  /** The accessible name of the scroll region (keyboard users can scroll it). */
  label?: string;
}

const ALIGN_CLASS: Record<TableAlign, string> = {
  left: 'text-left',
  right: 'text-right',
  center: 'text-center',
};

export function Table({ children, className, density = 'comfortable', totals, maxHeight, label }: TableProps) {
  // `relative` is load-bearing: a visually-hidden (absolutely positioned)
  // label inside a cell would otherwise take the document as its containing
  // block, escape this scroll container and widen the whole page on a phone.
  return (
    <div
      className={`relative overflow-x-auto ${maxHeight ? 'overflow-y-auto' : ''}`.trim()}
      style={maxHeight ? { maxHeight } : undefined}
      tabIndex={0}
      role={label ? 'region' : undefined}
      aria-label={label}
    >
      <table className={`table ${density === 'compact' ? 'table-compact' : ''} ${className ?? ''}`.trim()}>
        {children}
        {totals ? <tfoot className="table-totals">{totals}</tfoot> : null}
      </table>
    </div>
  );
}

export function THead({ children, sticky }: { children: ReactNode; sticky?: boolean }) {
  return <thead className={sticky ? 'table-sticky-head' : undefined}>{children}</thead>;
}
export function TBody({ children }: { children: ReactNode }) {
  return <tbody>{children}</tbody>;
}
export function TR({ children }: { children: ReactNode }) {
  return <tr>{children}</tr>;
}

export interface THProps extends ThHTMLAttributes<HTMLTableCellElement> {
  /** Right-align money; the default for every numeric column. */
  align?: TableAlign;
  /** Marks a sortable header so it renders as the button the caller put inside it. */
  sortable?: boolean;
}
export function TH({ children, align, className, ...rest }: THProps) {
  return (
    <th className={`${align ? ALIGN_CLASS[align] : ''} ${className ?? ''}`.trim()} {...rest}>
      {children}
    </th>
  );
}

export interface TDProps extends TdHTMLAttributes<HTMLTableCellElement> {
  align?: TableAlign;
}
export function TD({ children, align, className, ...rest }: TDProps) {
  return (
    <td className={`${align ? ALIGN_CLASS[align] : ''} ${className ?? ''}`.trim()} {...rest}>
      {children}
    </td>
  );
}

export interface EmptyTableRowProps {
  colSpan: number;
  children: ReactNode;
}
export function EmptyTableRow({ colSpan, children }: EmptyTableRowProps) {
  return (
    <tr>
      <td colSpan={colSpan} className="py-6 text-center text-[var(--muted)]">
        {children}
      </td>
    </tr>
  );
}
