import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, Minus } from 'lucide-react';

export interface StatDelta {
  /** The change, already formatted ("+₹1,200" / "-3"). */
  value: string;
  direction: 'up' | 'down' | 'flat';
  /**
   * What it is compared with. REQUIRED: a delta without a named baseline is
   * a number with no meaning, and the product once showed "+₹7,416.66 vs
   * previous" while the page itself said there was no previous run.
   */
  baseline: string;
}

export interface StatProps {
  label: string;
  value: ReactNode;
  hint?: string;
  tone?: 'default' | 'neutral' | 'success' | 'warning' | 'danger';
  /** A 12-point trend, drawn as a hand-rolled SVG sparkline (no chart library). */
  sparkline?: number[];
  /** Accessible text for the trend; the value itself is always readable. */
  sparklineLabel?: string;
  /** Rendered only when a baseline is named. */
  delta?: StatDelta;
  /** True when there is nothing to show: the value is never painted as a success. */
  empty?: boolean;
  /** Tighter card for dense rows of five. */
  dense?: boolean;
}

const toneClass: Record<NonNullable<StatProps['tone']>, string> = {
  default: 'text-[var(--text)]',
  neutral: 'text-[var(--muted)]',
  success: 'text-[var(--success-text)]',
  warning: 'text-[var(--warning-text)]',
  danger: 'text-[var(--danger-text)]',
};

/** "0", "₹0", "₹0.00", "-", "—" - nothing measured, or nothing to show. */
function isZeroLike(value: ReactNode): boolean {
  if (typeof value !== 'string') return false;
  return /^(₹?\s?0([.,]0+)?|[-–—])$/.test(value.trim());
}

function Sparkline({ points, label }: { points: number[]; label?: string }) {
  if (points.length < 2) return null;
  const width = 72;
  const height = 20;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const path = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * width;
      const y = height - ((p - min) / span) * (height - 2) - 1;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const last = points[points.length - 1]!;
  const lastY = height - ((last - min) / span) * (height - 2) - 1;
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d={path} fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={width} cy={lastY} r={2} fill="var(--accent)" />
    </svg>
  );
}

/**
 * A number with its label.
 *
 * State honesty lives here so no screen has to remember it:
 *  - a zero, a dash or an explicit `empty` is neutral, never success-green;
 *  - a delta renders only when it names the baseline it compares with.
 */
export function Stat({
  label,
  value,
  hint,
  tone = 'default',
  sparkline,
  sparklineLabel,
  delta,
  empty,
  dense,
}: StatProps) {
  const nothing = empty === true || isZeroLike(value);
  // A success tone on "nothing" is the single most misleading thing a stat
  // card can do; the tone is downgraded here rather than trusted to callers.
  const effectiveTone = nothing && tone === 'success' ? 'neutral' : tone;
  return (
    <div className={`card ${dense ? 'p-3' : 'p-5'}`}>
      <div className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className="mt-2 flex items-end justify-between gap-2">
        <div className={`text-2xl font-semibold tabular-nums ${toneClass[effectiveTone]}`}>{value}</div>
        {sparkline ? <Sparkline points={sparkline} label={sparklineLabel} /> : null}
      </div>
      {delta?.baseline ? (
        <div className="mt-1 flex items-center gap-1 text-xs text-[var(--muted)]">
          {delta.direction === 'up' ? (
            <ArrowUp aria-hidden className="h-3 w-3 shrink-0" strokeWidth={2} />
          ) : delta.direction === 'down' ? (
            <ArrowDown aria-hidden className="h-3 w-3 shrink-0" strokeWidth={2} />
          ) : (
            <Minus aria-hidden className="h-3 w-3 shrink-0" strokeWidth={2} />
          )}
          <span className="font-medium text-[var(--text)]">{delta.value}</span>
          <span>{delta.baseline}</span>
        </div>
      ) : null}
      {hint && <div className="mt-1 text-xs text-[var(--muted)]">{hint}</div>}
    </div>
  );
}
