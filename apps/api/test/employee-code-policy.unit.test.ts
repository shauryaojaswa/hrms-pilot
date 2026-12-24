import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { EmployeeImportsService } from '../src/employee-imports/employee-imports.service.js';
import {
  DEFAULT_EMPLOYEE_CODE_POLICY_CONFIG,
  EMPLOYEE_CODE_POLICY_KEY,
  allocateEmployeeCode,
  buildEmployeeCodePolicyPatch,
  readEmployeeCodePolicy,
  renderCode,
  toEmployeeCodePolicyView,
  validateCodePattern,
  type EmployeeCodePolicy,
} from '../src/employees/employee-code-policy.js';

function expectBadRequest(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getStatus()).toBe(400);
    return;
  }
  throw new Error('expected BadRequestException, but nothing was thrown');
}

describe('validateCodePattern', () => {
  it('accepts valid patterns and extracts prefix, width and suffix', () => {
    expect(validateCodePattern('EMP-{SEQ:4}')).toEqual({ prefix: 'EMP-', width: 4, suffix: '' });
    expect(validateCodePattern('NAPS/{SEQ:3}')).toEqual({ prefix: 'NAPS/', width: 3, suffix: '' });
    expect(validateCodePattern('HR-{SEQ:2}-IN')).toEqual({ prefix: 'HR-', width: 2, suffix: '-IN' });
    expect(validateCodePattern('{SEQ:1}')).toEqual({ prefix: '', width: 1, suffix: '' });
    expect(validateCodePattern('ACME._/-{SEQ:10}Z')).toEqual({
      prefix: 'ACME._/-',
      width: 10,
      suffix: 'Z',
    });
  });

  it('rejects invalid widths, repeated or missing placeholders, and illegal characters with 400', () => {
    const invalid: unknown[] = [
      '',
      '{SEQ:0}',
      '{SEQ:11}',
      '{SEQ:99}',
      '{SEQ:-1}',
      '{SEQ:01}',
      '{SEQ:}',
      '{SEQ:a}',
      '{SEQ: 4}',
      '{SEQ:4',
      'SEQ:4}',
      '{seq:4}',
      'EMP',
      'EMP-0001',
      '{SEQ:2}{SEQ:3}',
      'EMP-{SEQ:2}-{SEQ:2}',
      'EMP-{SEQ:2}{SEQ:2}',
      '{SEQ:2}{SEQ:2}',
      'EMP {SEQ:4}',
      ' EMP-{SEQ:4}',
      'EMP-{SEQ:4} ',
      'EMP🎉{SEQ:4}',
      'EMP-<script>{SEQ:4}',
      'EMP:{SEQ:4}',
      'EMP+{SEQ:4}',
      '{SEQ:4}{SEQ:4}',
      undefined,
      null,
      123,
      true,
      {},
      [],
    ];
    for (const value of invalid) {
      expectBadRequest(() => validateCodePattern(value));
    }
  });
});

describe('renderCode', () => {
  it('zero-pads to the exact width', () => {
    expect(renderCode('EMP-{SEQ:4}', 7)).toBe('EMP-0007');
    expect(renderCode('EMP-{SEQ:4}', 1)).toBe('EMP-0001');
    expect(renderCode('EMP-{SEQ:4}', 42)).toBe('EMP-0042');
    expect(renderCode('NAPS/{SEQ:3}', 7)).toBe('NAPS/007');
    expect(renderCode('NAPS/{SEQ:3}', 42)).toBe('NAPS/042');
    expect(renderCode('HR-{SEQ:2}-IN', 5)).toBe('HR-05-IN');
    expect(renderCode('X{SEQ:10}Y', 5)).toBe('X0000000005Y');
    expect(renderCode('{SEQ:1}', 0)).toBe('0');
  });

  it('keeps extra digits when the sequence exceeds the width and is deterministic', () => {
    expect(renderCode('NAPS/{SEQ:3}', 1234)).toBe('NAPS/1234');
    expect(renderCode('EMP-{SEQ:4}', 10000)).toBe('EMP-10000');
    expect(renderCode('EMP-{SEQ:4}', 7)).toBe(renderCode('EMP-{SEQ:4}', 7));
  });

  it('rejects negative or non-integer sequences and invalid patterns', () => {
    expectBadRequest(() => renderCode('EMP-{SEQ:4}', -1));
    expectBadRequest(() => renderCode('EMP-{SEQ:4}', 1.5));
    expectBadRequest(() => renderCode('EMP-{SEQ:4}', Number.NaN));
    expectBadRequest(() => renderCode('{SEQ:0}', 1));
  });
});

describe('policy defaults and patch validation', () => {
  const baseCurrent: EmployeeCodePolicy = {
    ...DEFAULT_EMPLOYEE_CODE_POLICY_CONFIG,
    validFrom: null,
  };

  it('exposes the exact default GET shape', () => {
    expect(toEmployeeCodePolicyView(baseCurrent)).toEqual({
      enabled: false,
      pattern: 'EMP-{SEQ:4}',
      nextSequence: 1,
      applyToManualCreate: true,
      applyToImport: false,
      validFrom: null,
      previewExample: 'EMP-0001',
    });
  });

  it('merges a patch over current config and defaults validFrom to today', () => {
    const { config, validFrom } = buildEmployeeCodePolicyPatch(baseCurrent, {
      enabled: true,
      pattern: 'AUTO-{SEQ:4}',
      nextSequence: 10,
      applyToManualCreate: true,
    });
    expect(config).toEqual({
      enabled: true,
      pattern: 'AUTO-{SEQ:4}',
      nextSequence: 10,
      applyToManualCreate: true,
      applyToImport: false,
    });
    expect(validFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(toEmployeeCodePolicyView({ ...config, validFrom }).previewExample).toBe('AUTO-0010');
  });

  it('honours an explicit validFrom and validates its calendar date', () => {
    const { validFrom } = buildEmployeeCodePolicyPatch(baseCurrent, { validFrom: '2027-01-05' });
    expect(validFrom).toBe('2027-01-05');
    for (const bad of ['2026-02-30', '24-12-2026', '2026-12-24T00:00:00Z', '', null, 123]) {
      expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, { validFrom: bad }));
    }
  });

  it('rejects unknown fields, non-booleans, out-of-range sequences and over-length codes', () => {
    expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, { enabld: true }));
    expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, { nextSeq: 5 }));
    expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, null));
    expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, []));
    for (const nextSequence of [0, -1, 1.5, '5', 1_000_000_000, null]) {
      expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, { nextSequence }));
    }
    for (const field of ['enabled', 'applyToManualCreate', 'applyToImport'] as const) {
      expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, { [field]: 'true' }));
      expectBadRequest(() => buildEmployeeCodePolicyPatch(baseCurrent, { [field]: null }));
    }
    // 38 literal chars + 4 digits = 42 > 40
    expectBadRequest(() =>
      buildEmployeeCodePolicyPatch(baseCurrent, { pattern: `${'A'.repeat(38)}-{SEQ:4}` }),
    );
    // 35 literal chars + hyphen + 4 digits = 40 <= 40
    const ok = buildEmployeeCodePolicyPatch(baseCurrent, { pattern: `${'A'.repeat(35)}-{SEQ:4}` });
    expect(renderCode(ok.config.pattern, ok.config.nextSequence).length).toBe(40);
  });
});

describe('readEmployeeCodePolicy and allocateEmployeeCode (client mocks)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';

  it('returns defaults with validFrom null when nothing is stored', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as never;
    const policy = await readEmployeeCodePolicy(client, tenantId);
    expect(policy).toEqual({
      enabled: false,
      pattern: 'EMP-{SEQ:4}',
      nextSequence: 1,
      applyToManualCreate: true,
      applyToImport: false,
      validFrom: null,
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]![1]).toEqual([tenantId, EMPLOYEE_CODE_POLICY_KEY, expect.any(String)]);
  });

  it('allocates by locking FOR UPDATE, skipping taken codes, and updating the exact locked row PK', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes('FROM tenant_settings') && sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                value: {
                  enabled: true,
                  pattern: 'AUTO-{SEQ:4}',
                  nextSequence: 10,
                  applyToManualCreate: true,
                  applyToImport: true,
                },
                valid_from: '2026-12-24',
                recorded_at: '2026-12-24T10:20:30.123456Z',
              },
            ],
          };
        }
        if (sql.includes('FROM employees')) {
          // 10 and 11 are already used (e.g. manual or legacy codes); 12 is free.
          return params[1] === 'AUTO-0010' || params[1] === 'AUTO-0011'
            ? { rows: [{ '?column?': 1 }] }
            : { rows: [] };
        }
        if (sql.includes('UPDATE tenant_settings')) {
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      }),
    };

    const code = await allocateEmployeeCode(client as never, tenantId);
    expect(code).toBe('AUTO-0012');
    const lockCall = calls.find((c) => c.sql.includes('FOR UPDATE'))!;
    expect(lockCall.sql).toContain('valid_from <= $3::date');
    const updateCall = calls.find((c) => c.sql.includes('UPDATE tenant_settings'))!;
    // Exact PK match with microsecond timestamp string preserved, nextSequence = 13.
    expect(updateCall.params).toEqual([
      tenantId,
      EMPLOYEE_CODE_POLICY_KEY,
      '2026-12-24',
      '2026-12-24T10:20:30.123456Z',
      13,
    ]);
    expect(updateCall.sql).not.toContain('now()');
  });
});

describe('stageRow codeless classification', () => {
  const sheet = { name: 'Employee Master', kind: 'EMPLOYEE' } as never;
  const mapping = { locationId: '22222222-2222-4222-8222-222222222222' };
  const existing = {
    byCode: new Map(),
    byPan: new Map(),
    byUan: new Map(),
    byNearMatch: new Map(),
  } as never;
  const stage = (
    row: Record<string, unknown>,
    autoCodeImport: boolean,
  ) => {
    const svc = new EmployeeImportsService(null as never, null as never) as never as {
      stageRow: (
        s: unknown,
        r: unknown,
        m: unknown,
        e: unknown,
        dup: boolean,
        seen: Set<string>,
        auto: boolean,
      ) => { row: { outcome: string; reason: string | null; employeeCode: string | null; data: Record<string, unknown> } };
    };
    return svc.stageRow(sheet, row, mapping, existing, false, new Set<string>(), autoCodeImport).row;
  };

  const baseRow = {
    row: 2,
    employeeCode: null,
    fullName: null,
    issues: [],
    sourceColumns: {},
    fatherName: null,
    dateOfBirth: null,
    gender: null,
    dateOfJoining: '2024-04-01',
    dateOfExit: null,
    mobile: null,
    email: null,
    pan: null,
    uan: null,
    esicNumber: null,
    pfAccountNumber: null,
    bankAccountNumber: null,
    ifsc: null,
    bankName: null,
    aadhaar: null,
    designation: null,
    qualification: null,
    contractNumber: null,
    studentId: null,
    stipendPaise: null,
    employmentTypeHint: null,
    addressLines: [],
    city: null,
    state: null,
  };

  it('never auto-codes a nameless row (NAME_MISSING), while disabled policy keeps CODE_MISSING', () => {
    expect(stage({ ...baseRow, fullName: null }, true)).toMatchObject({
      outcome: 'REJECT',
      reason: 'NAME_MISSING',
    });
    expect(stage({ ...baseRow, fullName: null }, false)).toMatchObject({
      outcome: 'REJECT',
      reason: 'CODE_MISSING',
    });
    expect(stage({ ...baseRow, fullName: 'Named Person' }, false)).toMatchObject({
      outcome: 'REJECT',
      reason: 'CODE_MISSING',
    });
  });

  it('marks codeless named rows CREATE / AUTO_CODE_ON_COMMIT only when enabled for import', () => {
    const staged = stage({ ...baseRow, fullName: 'Named Person' }, true);
    expect(staged.outcome).toBe('CREATE');
    expect(staged.reason).toBe('AUTO_CODE_ON_COMMIT');
    expect(staged.employeeCode).toBeNull();
    expect(staged.data.fullName).toBe('Named Person');
    expect(staged.data.employeeCode).toBeNull();
    expect(staged.data.locationId).toBe(mapping.locationId);
  });
});
