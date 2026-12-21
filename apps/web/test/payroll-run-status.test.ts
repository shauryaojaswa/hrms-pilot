/**
 * The payroll list filter must be able to name every state a run can be in.
 *
 * The claim under test: the filter offers exactly the states the DATABASE
 * allows (the payroll_runs.status CHECK) - no more, no fewer.
 *
 * "No fewer" is the part that bit. FAILED was missing from the list, so the
 * one run in the demo that actually needed a manager could not be filtered
 * for: the screen answered "no runs" where the truth was "one run, and it
 * failed". The states are read out of the migration itself, so a new state
 * added to the database cannot be forgotten in the screen.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RUN_STATUSES } from '../src/app/payroll/_components/run-status';
import { statusLabel } from '../src/components/ui/StatusBadge';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

/** The states the payroll_runs.status CHECK allows, read from the migration. */
function databaseRunStates(): string[] {
  const migration = readFileSync(
    `${repoRoot}db/migrations/0026_worker_payroll_runs.sql`,
    'utf8',
  );
  const check = migration.match(/payroll_runs_status_check[\s\S]*?CHECK \(status IN \(([^)]*)\)\)/);
  if (!check) throw new Error('the payroll_runs.status CHECK was not found in the migration');
  return [...check[1].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!);
}

describe('the payroll run status filter', () => {
  it('offers every state the database allows', () => {
    const allowed = databaseRunStates();
    const offered = [...RUN_STATUSES];
    expect(offered.slice().sort()).toEqual(allowed.slice().sort());
  });

  it('can name FAILED, the state a manager is looking for', () => {
    expect(RUN_STATUSES).toContain('FAILED');
  });

  it('gives every state a label a manager can read', () => {
    for (const status of RUN_STATUSES) {
      const label = statusLabel(status);
      expect(label.length).toBeGreaterThan(0);
      expect(label).not.toBe(status); // not a raw enum
      expect(label).not.toMatch(/_/); // no underscores left in the words
    }
  });
});
