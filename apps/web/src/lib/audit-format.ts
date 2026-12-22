/**
 * Audit trail display helpers.
 *
 * The API records internal event names ("payroll.run.computed",
 * "ACCESS_DENIED:self.principal"). Auditors read words. The mapping lives
 * here once so the Audit trail page and the dashboard's recent activity
 * cannot drift into naming the same event differently.
 */

const ACTION_LABELS: Record<string, string> = {
  'ACCESS_DENIED:self.principal': 'Self-service access denied (no employee linked to the login)',
};

/** "payroll.run.computed" -> "Payroll run computed"; "ACCESS_DENIED:x.y" -> "Access denied (x y)". */
export function actionLabel(action: string): string {
  const known = ACTION_LABELS[action];
  if (known) return known;
  const [rawBase, ...rest] = action.split(':');
  const suffix = rest.join(':');
  const base = (rawBase ?? '').replace(/[._]/g, ' ').toLowerCase().trim();
  const label = base.length > 0 ? base.charAt(0).toUpperCase() + base.slice(1) : action;
  if (!suffix) return label;
  return `${label} (${suffix.replace(/[._]/g, ' ').trim()})`;
}

/** A short, stable fallback when an actor has no name (deleted user, system id). */
export function shortActorId(value: string | null | undefined): string {
  if (!value) return '-';
  return value.length <= 12 ? value : `${value.slice(0, 8)}.`;
}
