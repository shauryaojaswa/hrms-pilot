import type { CSSProperties } from 'react';
import { STATUS_LABEL, STATUS_SHORT, STATUS_STYLE, type DayStatus } from './data';

export interface StatusChipProps {
  status: DayStatus;
  short?: boolean;
  title?: string;
}

/** The one status chip used by the overview, the day grid and the legend. */
export function StatusChip({ status, short, title }: StatusChipProps) {
  const style = STATUS_STYLE[status];
  const chipStyle: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    borderRadius: 999,
    padding: short ? '2px 6px' : '2px 9px',
    fontSize: short ? 11 : 12,
    fontWeight: 600,
    lineHeight: 1.5,
    color: style.color,
    background: style.background,
    border: `1px solid ${style.border}`,
    whiteSpace: 'nowrap',
  };
  return (
    <span style={chipStyle} title={title ?? STATUS_LABEL[status]}>
      {short ? STATUS_SHORT[status] : STATUS_LABEL[status]}
    </span>
  );
}
