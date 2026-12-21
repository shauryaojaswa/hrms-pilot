/**
 * The golden-file suite: the FULL computed output of the payroll engine,
 * pinned to a file a human can read.
 *
 * WHY THIS EXISTS: 638 unit tests can all pass while a calculation quietly
 * changes — a run that used to say ₹14,794 now says ₹14,919 and nothing
 * notices. These goldens pin the money itself: every line, every total and
 * the output hash of a set of representative runs. A change to the output
 * breaks this suite, loudly, with a diff a reviewer can read.
 *
 * HOW TO READ A FAILURE: the message lists the path of every difference and
 * shows the amount in rupees AND in paise, e.g.
 *
 *   $.employees[0].lines[PF_EMPLOYEE].amount
 *       expected: ₹2,880.00 (288000 paise)
 *       actual:   ₹2,884.80 (288480 paise)
 *
 * HOW TO ACCEPT A CHANGE: `npm run test:golden:update`. That is a DELIBERATE
 * act — it rewrites the golden files and prints what changed. The test itself
 * NEVER rewrites its own expectation; a test that silently rewrites what it
 * expects is worse than no test at all.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERIFIED_RULE_PACKS, computePayrollRun } from '@hrms/payroll-engine';
import { diffGolden, formatDifferences, type GoldenDifference } from './golden-diff.js';
import { serialiseGolden, type GoldenDocument } from './golden-document.js';
import {
  SCENARIOS,
  goldenFileName,
  multiEmployeeRunInputs,
  type GoldenScenario,
} from './scenarios.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = join(HERE, '__golden__');

/**
 * The ONLY way a golden file is rewritten. It is set by the deliberate
 * regeneration script (`npm run test:golden:update`) and by nothing else.
 */
const UPDATE = process.env.HRMS_UPDATE_GOLDEN === '1';

function goldenPath(scenario: GoldenScenario): string {
  return join(GOLDEN_DIR, goldenFileName(scenario));
}

function readGolden(scenario: GoldenScenario): unknown {
  const path = goldenPath(scenario);
  if (!existsSync(path)) {
    throw new Error(
      `The golden for "${scenario.id}" is missing: ${path}\n` +
        'Run `npm run test:golden:update` to create it — deliberately, by hand, not automatically.',
    );
  }
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function writeGolden(scenario: GoldenScenario, document: GoldenDocument): void {
  mkdirSync(GOLDEN_DIR, { recursive: true });
  writeFileSync(goldenPath(scenario), serialiseGolden(document), 'utf8');
}

// ───────────────────────── the suite ─────────────────────────

describe('payroll engine golden output', () => {
  for (const scenario of SCENARIOS) {
    it(scenario.title, () => {
      const actual = scenario.compute();

      if (UPDATE) {
        const path = goldenPath(scenario);
        const previous = existsSync(path)
          ? (JSON.parse(readFileSync(path, 'utf8')) as unknown)
          : undefined;
        writeGolden(scenario, actual);

        if (previous === undefined) {
          // eslint-disable-next-line no-console
          console.log(`GOLDEN CREATED  ${goldenFileName(scenario)}`);
        } else {
          const differences = diffGolden(previous, actual);
          if (differences.length === 0) {
            // eslint-disable-next-line no-console
            console.log(`GOLDEN UNCHANGED ${goldenFileName(scenario)}`);
          } else {
            // eslint-disable-next-line no-console
            console.log(
              `GOLDEN UPDATED  ${goldenFileName(scenario)}\n${formatDifferences(differences)}\n`,
            );
          }
        }

        // The file that was just written must be exactly what the engine
        // computed — a writer bug must not slip through as an accepted golden.
        const written = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        expect(diffGolden(written, actual)).toEqual([]);
        return;
      }

      const expected = readGolden(scenario);
      const differences = diffGolden(expected, actual);

      // The money first, because that is what the reviewer has to read: every
      // difference, with its path, the expected amount and the actual amount.
      expect(
        differences,
        differences.length > 0
          ? `the golden output of "${scenario.id}" changed:\n${formatDifferences(differences)}`
          : '',
      ).toEqual([]);

      // And then the fingerprint, which also covers the ORDER of the lines —
      // a payslip whose components were reordered changes the hash even though
      // no amount moved, and the diff above cannot see it.
      const expectedHash = (expected as { employees: { outputHash: string }[] }).employees[0]
        ?.outputHash;
      const actualHash = actual.employees[0]?.outputHash;
      expect(
        actualHash,
        `the output hash of "${scenario.id}" changed but no amount did — the lines were reordered`,
      ).toBe(expectedHash);
    });
  }

  it('leaves no stale golden behind', () => {
    // A golden file that no scenario produces would rot in the directory and
    // look like coverage that is not there. Only the deliberate update path
    // may remove one.
    if (!UPDATE) return;
    const expected = new Set(SCENARIOS.map(goldenFileName));
    for (const file of readdirSync(GOLDEN_DIR)) {
      if (!expected.has(file)) {
        unlinkSync(join(GOLDEN_DIR, file));
        // eslint-disable-next-line no-console
        console.log(`GOLDEN REMOVED  ${file} — no scenario produces it`);
      }
    }
  });
});

// ───────────────────────── the properties that make a golden worth keeping ─────────────────────────

describe('the goldens are deterministic', () => {
  it('produces the same document every time the scenario is built', () => {
    for (const scenario of SCENARIOS) {
      expect(scenario.compute(), `scenario "${scenario.id}" is not deterministic`).toEqual(
        scenario.compute(),
      );
    }
  });

  it('pins the run hash of a multi-employee run, whatever order the inputs arrive in', () => {
    const inputs = multiEmployeeRunInputs().map((input) => ({
      ...input,
      rulePacks: VERIFIED_RULE_PACKS,
    }));
    const forwards = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    const backwards = computePayrollRun([...inputs].reverse(), VERIFIED_RULE_PACKS);

    // The run hash is the fingerprint of the SET of employees, so a re-run
    // after a crash must produce the same hash even if the worker assembled
    // the inputs in a different order.
    expect(backwards.runHash).toBe(forwards.runHash);

    // The employees are still reported in the order they arrived.
    expect(forwards.results.map((r) => r.employeeCode)).toEqual(['R001', 'R002', 'R003', 'R004']);
    expect(backwards.results.map((r) => r.employeeCode)).toEqual(['R004', 'R003', 'R002', 'R001']);

    // And the money is identical per employee, whichever order it was computed in.
    const byCode = new Map(forwards.results.map((r) => [r.employeeCode, r.outputHash]));
    for (const result of backwards.results) {
      expect(result.outputHash).toBe(byCode.get(result.employeeCode));
    }
  });
});

// ───────────────────────── the guard on the guard ─────────────────────────

describe('the golden harness itself', () => {
  it('reports a difference with the path, the expected amount and the actual amount', () => {
    const differences: GoldenDifference[] = diffGolden(
      { lines: [{ code: 'PF_EMPLOYEE', amount: { paise: 288000, rupee: '₹2,880.00' } }] },
      { lines: [{ code: 'PF_EMPLOYEE', amount: { paise: 288480, rupee: '₹2,884.80' } }] },
    );
    expect(differences).toHaveLength(1);
    expect(differences[0]!.path).toBe('$.lines[PF_EMPLOYEE].amount');
    expect(differences[0]!.expected).toContain('₹2,880.00');
    expect(differences[0]!.actual).toContain('₹2,884.80');
  });

  it('spots a line that appeared or disappeared, matched by code', () => {
    const before = { lines: [{ code: 'A', amount: 1 }, { code: 'B', amount: 2 }] };
    const after = { lines: [{ code: 'A', amount: 1 }, { code: 'C', amount: 3 }] };
    const differences = diffGolden(before, after);
    expect(differences.map((d) => d.path)).toEqual(['$.lines[B]', '$.lines[C]']);
  });
});
