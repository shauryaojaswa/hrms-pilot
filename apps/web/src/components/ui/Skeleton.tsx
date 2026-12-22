export interface SkeletonProps {
  className?: string;
}

export function Skeleton({ className }: SkeletonProps) {
  return <div className={`animate-pulse rounded bg-[var(--border)]/60 ${className ?? 'h-4 w-full'}`} aria-hidden />;
}

export function SkeletonCard() {
  return (
    <div className="card space-y-3 p-5">
      <Skeleton className="h-3 w-1/3" />
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

/** Placeholder rows for a table, so the page does not change height when data lands. */
export function SkeletonRows({ rows = 5, columns = 4 }: { rows?: number; columns?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, row) => (
        <tr key={`skeleton-row-${row}`}>
          {Array.from({ length: columns }, (_, column) => (
            <td key={`skeleton-cell-${row}-${column}`}>
              <Skeleton className={column === 0 ? 'h-3 w-24' : 'h-3 w-16'} />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

/** Placeholder for a sparkline or heatmap: the shape of the thing, not a grey box. */
export function SkeletonChart({ className }: SkeletonProps) {
  return <div className={`animate-pulse rounded bg-[var(--border)]/40 ${className ?? 'h-20 w-full'}`} aria-hidden />;
}
