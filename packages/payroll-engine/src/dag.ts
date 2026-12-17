/**
 * Salary structures are a dependency graph. Components are evaluated in
 * topological order so `HRA = 0.40 * BASIC` never runs before BASIC exists.
 * Cycles are rejected when the structure is AUTHORED, not at payroll time.
 */
import type { ComponentDef } from './types.js';
import { extractDependencies, FormulaError } from './formula.js';

export class StructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructureError';
  }
}

/** Variables the engine injects into every formula scope. */
export const ENGINE_VARIABLES = [
  'DAYS_IN_PERIOD',
  'SERVICE_DAYS',
  'LOP_DAYS',
  'PAYABLE_DAYS',
  'OT_HOURS',
  'PRORATION_FACTOR',
] as const;

export interface OrderedComponent {
  def: ComponentDef;
  /** Component codes / engine variables this component reads. */
  dependencies: string[];
}

/**
 * Deterministic topological sort (Kahn's algorithm, ties broken by declaration
 * order). Throws StructureError on duplicate codes, unknown references and
 * cycles — with the cycle path spelled out, because "there is a cycle" is not
 * an actionable error message at 11pm on payroll day.
 */
export function orderComponents(components: readonly ComponentDef[]): OrderedComponent[] {
  const byCode = new Map<string, { def: ComponentDef; index: number }>();
  components.forEach((def, index) => {
    if (byCode.has(def.code)) {
      throw new StructureError(`Duplicate component code "${def.code}" in structure`);
    }
    byCode.set(def.code, { def, index });
  });

  const known = new Set<string>([...byCode.keys(), ...ENGINE_VARIABLES]);
  const depsByCode = new Map<string, string[]>();

  for (const { def } of byCode.values()) {
    if (def.source === 'FORMULA') {
      if (!def.formula || def.formula.trim() === '') {
        throw new StructureError(`Component "${def.code}" is FORMULA but has no formula`);
      }
      let deps: string[];
      try {
        deps = extractDependencies(def.formula);
      } catch (error) {
        throw new StructureError(
          `Component "${def.code}" has an invalid formula: ${error instanceof FormulaError ? error.message : String(error)}`,
        );
      }
      const unknown = deps.filter((d) => !known.has(d));
      if (unknown.length > 0) {
        throw new StructureError(`Component "${def.code}" references unknown identifier(s): ${unknown.join(', ')}`);
      }
      depsByCode.set(def.code, deps);
    } else {
      depsByCode.set(def.code, []);
    }
  }

  // Edges: dependency → dependent. Only component→component edges matter.
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const code of byCode.keys()) {
    inDegree.set(code, 0);
    dependents.set(code, []);
  }
  for (const [code, deps] of depsByCode) {
    for (const dep of deps) {
      if (!byCode.has(dep)) continue; // engine variable — always available
      inDegree.set(code, (inDegree.get(code) ?? 0) + 1);
      dependents.get(dep)!.push(code);
    }
  }

  const ready = [...byCode.entries()]
    .filter(([code]) => inDegree.get(code) === 0)
    .sort((a, b) => a[1].index - b[1].index)
    .map(([code]) => code);

  const ordered: OrderedComponent[] = [];
  const emitted = new Set<string>();

  while (ready.length > 0) {
    const code = ready.shift()!;
    const entry = byCode.get(code)!;
    ordered.push({ def: entry.def, dependencies: depsByCode.get(code) ?? [] });
    emitted.add(code);
    for (const dependent of dependents.get(code)!) {
      const next = (inDegree.get(dependent) ?? 0) - 1;
      inDegree.set(dependent, next);
      if (next === 0) {
        ready.push(dependent);
        // Keep declaration order stable for reproducible evaluation order.
        ready.sort((a, b) => byCode.get(a)!.index - byCode.get(b)!.index);
      }
    }
  }

  if (ordered.length !== components.length) {
    const cycle = findCycle(components, depsByCode);
    throw new StructureError(`Circular dependency in salary structure: ${cycle.join(' → ')}`);
  }

  return ordered;
}

function findCycle(components: readonly ComponentDef[], depsByCode: Map<string, string[]>): string[] {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const visit = (code: string): string[] | null => {
    const current = state.get(code);
    if (current === 'done') return null;
    if (current === 'visiting') {
      const start = stack.indexOf(code);
      return [...stack.slice(start), code];
    }
    state.set(code, 'visiting');
    stack.push(code);
    for (const dep of depsByCode.get(code) ?? []) {
      if (!depsByCode.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    state.set(code, 'done');
    return null;
  };

  for (const def of components) {
    const found = visit(def.code);
    if (found) return found;
  }
  return components.map((c) => c.code);
}
