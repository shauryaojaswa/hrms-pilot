import { Button } from './Button';

export interface PaginationProps {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  /** Offer a page-size choice; omit to keep the list's fixed size. */
  pageSizes?: number[];
  onPageSize?: (pageSize: number) => void;
}

/** The one pagination control: what is shown, how to move, and how much to see. */
export function Pagination({ page, pageSize, total, onPage, pageSizes, onPageSize }: PaginationProps) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="text-[var(--muted)]">
        {total === 0 ? 'No results' : `Showing ${from}-${to} of ${total}`}
      </span>
      <div className="flex items-center gap-2">
        {pageSizes && onPageSize ? (
          <label className="flex items-center gap-1 text-xs text-[var(--muted)]">
            Rows
            <select
              className="input w-auto py-1 text-xs"
              value={pageSize}
              onChange={(event) => onPageSize(Number(event.target.value))}
            >
              {pageSizes.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <span className="mono text-xs text-[var(--muted)]">
          Page {page} of {pages}
        </span>
        <Button variant="secondary" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </nav>
  );
}
