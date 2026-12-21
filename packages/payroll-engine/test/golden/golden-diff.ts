/**
 * A diff a human can read.
 *
 * Vitest can diff two objects, but a payroll diff has to answer "how much
 * money moved, and which line?". This walker reports one line per difference,
 * with money rendered as "₹2,880.00 (288000 paise)" so the reviewer's eye
 * lands on the rupee, not on a digit soup.
 *
 * Arrays of payroll lines are matched BY CODE, not by position: inserting a
 * line in the middle of a payslip must not turn the whole document red.
 */
export interface GoldenDifference {
  /** Where the difference is, e.g. "$.employees[0].lines[PF_EMPLOYEE].amount". */
  path: string;
  expected: string;
  actual: string;
}

interface MoneyNode {
  paise: number;
  rupee: string;
}

function isMoneyNode(value: unknown): value is MoneyNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as MoneyNode).paise === 'number' &&
    typeof (value as MoneyNode).rupee === 'string'
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatValue(value: unknown): string {
  if (value === undefined) return '(absent)';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatMoney(node: MoneyNode): string {
  return `${node.rupee} (${node.paise} paise)`;
}

/** A payroll line array — every element carries a `code`, so match on it. */
function isLineArray(value: unknown): value is { code: string }[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => isPlainObject(item) && typeof item.code === 'string')
  );
}

function diffNode(
  expected: unknown,
  actual: unknown,
  path: string,
  out: GoldenDifference[],
): void {
  if (isMoneyNode(expected) && isMoneyNode(actual)) {
    if (expected.paise !== actual.paise || expected.rupee !== actual.rupee) {
      out.push({ path, expected: formatMoney(expected), actual: formatMoney(actual) });
    }
    return;
  }

  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (isLineArray(expected) && isLineArray(actual)) {
      const expectedByCode = new Map(expected.map((item) => [item.code, item]));
      const actualByCode = new Map(actual.map((item) => [item.code, item]));
      for (const code of [...new Set([...expectedByCode.keys(), ...actualByCode.keys()])].sort()) {
        const before = expectedByCode.get(code);
        const after = actualByCode.get(code);
        const childPath = `${path}[${code}]`;
        if (before === undefined) {
          out.push({ path: childPath, expected: '(absent)', actual: formatValue(after) });
        } else if (after === undefined) {
          out.push({ path: childPath, expected: formatValue(before), actual: '(absent)' });
        } else {
          diffNode(before, after, childPath, out);
        }
      }
      return;
    }
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length; index++) {
      const childPath = `${path}[${index}]`;
      if (index >= expected.length) {
        out.push({ path: childPath, expected: '(absent)', actual: formatValue(actual[index]) });
      } else if (index >= actual.length) {
        out.push({ path: childPath, expected: formatValue(expected[index]), actual: '(absent)' });
      } else {
        diffNode(expected[index], actual[index], childPath, out);
      }
    }
    return;
  }

  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (!(key in actual)) {
        out.push({ path: childPath, expected: formatValue(expected[key]), actual: '(absent)' });
      } else if (!(key in expected)) {
        out.push({ path: childPath, expected: '(absent)', actual: formatValue(actual[key]) });
      } else {
        diffNode(expected[key], actual[key], childPath, out);
      }
    }
    return;
  }

  if (expected !== actual) {
    out.push({ path, expected: formatValue(expected), actual: formatValue(actual) });
  }
}

/** Every difference between the golden on disk and what the engine just computed. */
export function diffGolden(expected: unknown, actual: unknown): GoldenDifference[] {
  const out: GoldenDifference[] = [];
  diffNode(expected, actual, '$', out);
  return out;
}

/** The difference list as the lines a reviewer reads. */
export function formatDifferences(differences: GoldenDifference[]): string {
  return differences
    .map((d) => `  ${d.path}\n      expected: ${d.expected}\n      actual:   ${d.actual}`)
    .join('\n');
}
