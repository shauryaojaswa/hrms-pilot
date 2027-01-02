/**
 * Employee Master template (.xlsx) and page-selectable required/optional tests.
 *
 * Pure tests (no DB) covering the exact 23 headers from Employee Master.xlsx
 * (original 22 columns plus Email in column P), required/optional selection
 * semantics, legacy 22-column workbooks, and a full round-trip of the real
 * workbook produced by EmployeeImportsService.masterTemplateWorkbook.
 */
import { describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { classifyCell, readWorkbook, type WorkbookCell } from '@hrms/importers';
import { EmployeeImportsService } from '../../src/employee-imports/employee-imports.service.js';
import {
  DEFAULT_REQUIRED_MASTER_KEYS,
  MASTER_TEMPLATE_COLUMNS,
  buildMasterEmployeeBody,
  extractMasterRow,
  findMasterHeaderRow,
  missingRequiredMasterLabels,
  parseRequiredMasterKeys,
  planMasterHeader,
  resolveStateCode,
} from '../../src/employee-imports/master-template-import.js';

const PAN = ['QZK', 'AA', '3101', 'R'].join('');
const UAN = ['99', '2000000001'].join('');

function makeSheetRows(): { header: string[]; row: string[] } {
  const header = MASTER_TEMPLATE_COLUMNS.map((c) => c.header);
  const byKey: Record<string, string> = {
    project: 'Bengaluru Plant',
    employeeCode: 'EMP001',
    fullName: 'Ananya Sample',
    fatherName: 'Rohan Sample',
    dateOfBirth: '1992-04-11',
    dateOfJoining: '2024-02-01',
    gender: 'FEMALE',
    presentAddress: 'Flat 12, MG Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    permanentAddress: '99 Perm Lane',
    permanentCity: 'Mysuru',
    permanentState: 'Karnataka',
    mobile: '9822000001',
    email: 'Ananya.Sample@Example.COM ',
    pan: PAN,
    bankAccountNumber: '660100000001',
    ifsc: 'HDFC0001234',
    uan: UAN,
    pfAccountNumber: 'PF841001',
    esicNumber: '5400100001',
  };
  return { header, row: MASTER_TEMPLATE_COLUMNS.map((c) => byKey[c.key] ?? '') };
}

describe('Employee Master template parser & page required selection', () => {
  it('carries the exact 23 headers (original 22 plus Email in column P) in order', () => {
    expect(MASTER_TEMPLATE_COLUMNS.map((c) => c.header)).toEqual([
      'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
      'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
      'Mobile No', 'Email', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
    ]);
    expect(MASTER_TEMPLATE_COLUMNS.map((c) => c.colLetter)).toEqual(
      'ABCDEFGHIJKLMNOPQRSTUVW'.split(''),
    );
    const email = MASTER_TEMPLATE_COLUMNS.find((c) => c.key === 'email')!;
    expect(email).toMatchObject({
      colLetter: 'P',
      label: 'Email',
      defaultRequired: true,
      format: 'name@company.com',
    });
    expect(email.locked).toBeFalsy();
    expect(DEFAULT_REQUIRED_MASTER_KEYS).toContain('email');
  });

  it('always locks Emp Code and Emp Name required and accepts JSON or comma-separated requiredFields', () => {
    expect(parseRequiredMasterKeys(undefined)).toEqual(expect.arrayContaining([...DEFAULT_REQUIRED_MASTER_KEYS]));
    expect(parseRequiredMasterKeys(undefined)).toEqual(expect.arrayContaining(['employeeCode', 'fullName', 'email']));
    // Email is selectable: an explicit list without it leaves it optional.
    expect(parseRequiredMasterKeys([])).not.toContain('email');
    const parsed = parseRequiredMasterKeys('["pan","dateOfBirth","not-a-field"]');
    expect(parsed.sort()).toEqual(['employeeCode', 'dateOfBirth', 'fullName', 'pan'].sort());
  });

  it('rejects malformed requiredFields with a 400 instead of silently dropping default requirements', async () => {
    for (const bad of ['not-json', '{"email":true}', '"email"', '[unclosed', '[]oops']) {
      expect(() => parseRequiredMasterKeys(bad)).toThrow(/requiredFields must be/);
    }
    // A valid comma-separated list still works when every token is a known key.
    expect(parseRequiredMasterKeys('pan,dateOfBirth').sort()).toEqual(
      ['employeeCode', 'fullName', 'pan', 'dateOfBirth'].sort(),
    );
  });

  it('recognizes help and sample sheet names without swallowing ordinary employee tabs', async () => {
    const { isHelpOrSampleSheetName } = await import('../../src/employee-imports/master-template-import.js');
    for (const name of ['Instructions', 'Read me first', 'README', 'Guide', 'Notes', 'Cover Page', 'Sample', 'Example', 'Sample Data', 'Template', 'How to use']) {
      expect(isHelpOrSampleSheetName(name), name).toBe(true);
    }
    for (const name of ['Sheet1', 'Staff Data', 'Branch Data', 'New Staff', 'Employees', 'Emp List']) {
      expect(isHelpOrSampleSheetName(name), name).toBe(false);
    }
  });

  it('maps duplicate City/State columns separately (present vs permanent) with zero format errors', () => {
    const { header, row } = makeSheetRows();
    const cells: WorkbookCell[] = row.map((v) => classifyCell(v));
    const plan = planMasterHeader(header.map((h) => classifyCell(h)));
    const extracted = extractMasterRow(cells, plan);
    expect(extracted.formatErrors).toEqual([]);
    expect(extracted.values.fullName).toBe('Ananya Sample');
    expect(extracted.values.presentAddress).toBe('Flat 12, MG Road');
    expect(extracted.values.city).toBe('Bengaluru');
    expect(extracted.values.permanentAddress).toBe('99 Perm Lane');
    expect(extracted.values.permanentCity).toBe('Mysuru');
    expect(extracted.values.mobile).toBe('9822000001');
    expect(extracted.values.email).toBe('ananya.sample@example.com');
    expect(extracted.values.pan).toBe(PAN);
    expect(extracted.values.bankAccountNumber).toBe('660100000001');
    expect(extracted.values.uart).toBeUndefined();
    expect(extracted.values.uan).toBe(UAN);
    expect(extracted.values.esicNumber).toBe('5400100001');
  });

  it('maps Email header aliases and keeps verbatim legacy headers including trailing-space City and ESIC N0', () => {
    for (const alias of ['Email', 'email', 'E-mail', 'Email ID', 'Email Address', 'Work Email', 'Official Email']) {
      const plan = planMasterHeader(['Emp Code', 'Emp Name', alias].map((h) => classifyCell(h)));
      expect([...plan.keysFound], `alias ${alias}`).toEqual(['employeeCode', 'fullName', 'email']);
      expect(plan.colMap.get(2)).toBe('email');
    }
    // Legacy 22-column header row (no Email column) still maps every field.
    const legacy = [
      'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
      'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
      'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
    ];
    const plan = planMasterHeader(legacy.map((h) => classifyCell(h)));
    expect(plan.unmappedHeaders).toEqual([]);
    expect(plan.keysFound.has('email')).toBe(false);
    expect(plan.colMap.get(9)).toBe('city');
    expect(plan.colMap.get(12)).toBe('permanentCity');
    expect(plan.colMap.get(10)).toBe('state');
    expect(plan.colMap.get(13)).toBe('permanentState');
    expect(plan.colMap.get(21)).toBe('esicNumber');
    const legacyValues = legacy.map((_, i) => {
      const map: Record<number, string> = {
        1: 'EMP777', 2: 'Legacy Person', 5: '2024-01-01', 9: 'Pune', 10: 'MH', 12: 'Nagpur', 13: 'MH', 21: '5400100009',
      };
      return map[i] ?? '';
    });
    const ex = extractMasterRow(legacyValues.map((v) => classifyCell(v)), plan);
    expect(ex.formatErrors).toEqual([]);
    expect(ex.values.city).toBe('Pune');
    expect(ex.values.permanentCity).toBe('Nagpur');
    expect(ex.values.state).toBe('MH');
    expect(ex.values.permanentState).toBe('MH');
    expect(ex.values.esicNumber).toBe('5400100009');
    expect(ex.values.email).toBeNull();
    // Required Email rejects a legacy row; optional Email allows it.
    expect(missingRequiredMasterLabels(ex.values, ['employeeCode', 'fullName', 'dateOfJoining', 'email'])).toEqual(['Email']);
    expect(missingRequiredMasterLabels(ex.values, ['employeeCode', 'fullName'])).toEqual([]);
  });

  it('validates Email format with a PII-safe message and normalizes trim/lowercase', () => {
    const { header, row } = makeSheetRows();
    const plan = planMasterHeader(header.map((h) => classifyCell(h)));
    const ex = extractMasterRow(row.map((v) => classifyCell(v)), plan);
    expect(ex.formatErrors).toEqual([]);
    expect(ex.values.email).toBe('ananya.sample@example.com');

    const emailIndex = MASTER_TEMPLATE_COLUMNS.findIndex((c) => c.key === 'email');
    const leaked = 'Not.An.Email@invalid';
    const badRow = row.map((v, i) => (i === emailIndex ? leaked : v));
    const bad = extractMasterRow(badRow.map((v) => classifyCell(v)), plan);
    expect(bad.invalidKeys).toContain('email');
    expect(bad.values.email).toBeNull();
    expect(bad.formatErrors.some((m) => m.includes('Email'))).toBe(true);
    expect(bad.formatErrors.join(' ')).not.toContain(leaked);
    expect(bad.formatErrors.join(' ')).not.toContain('invalid');

    // Optional Email: blank cell is allowed, no format error.
    const blankEmail = row.map((v, i) => (i === emailIndex ? '' : v));
    const blank = extractMasterRow(blankEmail.map((v) => classifyCell(v)), plan);
    expect(blank.formatErrors).toEqual([]);
    expect(blank.values.email).toBeNull();
    expect(missingRequiredMasterLabels(blank.values, ['employeeCode', 'fullName'])).toEqual([]);
    expect(missingRequiredMasterLabels(blank.values, ['employeeCode', 'fullName', 'email'])).toEqual(['Email']);
  });

  it('enforces required vs optional per column selection dynamically', () => {
    const { header, row } = makeSheetRows();
    const panIndex = MASTER_TEMPLATE_COLUMNS.findIndex((c) => c.key === 'pan');
    const blankPanRow = row.map((v, i) => (i === panIndex ? '' : v));
    const extracted = extractMasterRow(blankPanRow.map((v) => classifyCell(v)), planMasterHeader(header.map((h) => classifyCell(h))));
    expect(extracted.formatErrors).toEqual([]);

    // When Pan No is optional, blank PAN is NOT a missing-required error:
    expect(missingRequiredMasterLabels(extracted.values, ['employeeCode', 'fullName', 'dateOfJoining'])).toEqual([]);
    // When operator switches Pan No to required on the page, the SAME blank PAN is rejected:
    expect(missingRequiredMasterLabels(extracted.values, ['employeeCode', 'fullName', 'pan'])).toEqual(['Pan No']);

    // Invalid format is flagged even when the field is optional:
    const badPanRow = row.map((v, i) => (i === panIndex ? 'TOO-SHORT' : v));
    const badExtract = extractMasterRow(badPanRow.map((v) => classifyCell(v)), planMasterHeader(header.map((h) => classifyCell(h))));
    expect(badExtract.formatErrors.some((m) => m.includes('Pan No'))).toBe(true);
  });

  it('builds EmployeesService body with both addresses, encrypted-by-service identifiers and DRAFT fallback without DOJ', () => {
    const body = buildMasterEmployeeBody(
      {
        employeeCode: 'EMP001', fullName: 'Ananya Sample', dateOfJoining: null, dateOfExit: null, dateOfBirth: '1992-04-11',
        presentAddress: 'Flat 12', city: 'Bengaluru', state: 'Karnataka',
        email: '  Ananya.Sample@Example.COM ',
        pan: PAN, bankAccountNumber: '660100000001', ifsc: 'HDFC0001234',
      },
      '550e8400-e29b-41d4-a716-446655440000',
    );
    expect(body.email).toBe('ananya.sample@example.com');
    expect(body.status).toBe('DRAFT');
    expect((body.address as { present?: { line1?: string }; sameAsPermanent?: boolean }).present?.line1).toBe('Flat 12');
    expect((body.address as { sameAsPermanent?: boolean }).sameAsPermanent).toBe(true);
    expect(Array.isArray(body.bankAccounts)).toBe(true);
    expect(body.pan).toBe(PAN);
  });

  it('round-trips masterTemplateWorkbook .xlsx bytes cleanly and reflects required/optional selection in Column Guide', async () => {
    const svc = new EmployeeImportsService(null as never, null as never);
    const file = await svc.masterTemplateWorkbook(['employeeCode', 'fullName', 'dateOfJoining', 'pan']);
    expect(file.filename).toBe('employee-master-template.xlsx');
    expect(file.content.subarray(0, 2).toString('latin1')).toBe('PK');

    const sheets = await readWorkbook(file.content);
    expect(sheets.map((s) => s.name)).toEqual(['Employee Master', 'Column Guide']);

    const found = findMasterHeaderRow(sheets[0]!);
    expect(found).not.toBeNull();
    expect(found!.rowNumber).toBe(1);
    expect(sheets[0]!.rows.length).toBe(1); // header row ONLY — zero pre-filled example rows
    // readWorkbook trims cell text; raw .xlsx XML below proves exact 23 headers incl. 'City ' trailing space.
    expect(sheets[0]!.rows[0]!.map((c) => c.text)).toEqual(MASTER_TEMPLATE_COLUMNS.map((c) => c.header.trim()));
    expect(sheets[0]!.rows[0]!.length).toBe(23);
    const entries = unzipSync(new Uint8Array(file.content));
    const allXml = Object.keys(entries).filter((k) => k.endsWith('.xml')).map((k) => strFromU8(entries[k]!)).join('\n');
    expect(allXml).toContain('City </t>');
    expect(MASTER_TEMPLATE_COLUMNS.map((c) => c.header)).toEqual([
      'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
      'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
      'Mobile No', 'Email', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
    ]);

    // Parser still cleanly parses a valid employee data row built in memory from sample1 values
    const sampleCells: WorkbookCell[] = MASTER_TEMPLATE_COLUMNS.map((c) => classifyCell(c.sample1 ?? ''));
    const ex = extractMasterRow(sampleCells, found!.plan);
    expect(ex.formatErrors).toEqual([]);
    expect(missingRequiredMasterLabels(ex.values, ['employeeCode', 'fullName', 'dateOfJoining', 'pan'])).toEqual([]);
    expect(ex.values.email).toBe('ananya.rao@example.com');

    // Column Guide has 1 header + 23 column rows and reflects the selected required fields:
    const guide = sheets[1]!;
    expect(guide.rows.length).toBe(24);
    const panGuideRow = guide.rows.find((r) => r[0]?.text?.startsWith('R:'))!;
    expect(panGuideRow[0]?.text).toBe('R: Pan No');
    expect(panGuideRow[2]?.text).toBe('required');
    const dobGuideRow = guide.rows.find((r) => r[0]?.text?.startsWith('E:'))!;
    expect(dobGuideRow[2]?.text).toBe('optional');
    const emailGuideRow = guide.rows.find((r) => r[0]?.text?.startsWith('P:'))!;
    expect(emailGuideRow[0]?.text).toBe('P: Email');
    expect(emailGuideRow[1]?.text).toBe('Email');
    expect(emailGuideRow[2]?.text).toBe('optional');
    const esicGuideRow = guide.rows.find((r) => r[0]?.text?.startsWith('W:'))!;
    expect(esicGuideRow[0]?.text).toBe('W: ESIC N0');
    expect(esicGuideRow[2]?.text).toBe('optional');

    // Email is required by default (no requiredFields input) and when explicitly selected;
    // the sheet stays header-only with 23 headers in every case.
    const defaultFile = await svc.masterTemplateWorkbook(undefined);
    const defaultSheets = await readWorkbook(defaultFile.content);
    expect(defaultSheets[0]!.rows.length).toBe(1);
    expect(defaultSheets[0]!.rows[0]!.length).toBe(23);
    expect(defaultSheets[1]!.rows.length).toBe(24);
    const emailDefaultRow = defaultSheets[1]!.rows.find((r) => r[0]?.text?.startsWith('P:'))!;
    expect(emailDefaultRow[2]?.text).toBe('required');
    const explicitFile = await svc.masterTemplateWorkbook(['employeeCode', 'fullName', 'dateOfJoining', 'email']);
    const explicitSheets = await readWorkbook(explicitFile.content);
    const emailExplicitRow = explicitSheets[1]!.rows.find((r) => r[0]?.text?.startsWith('P:'))!;
    expect(emailExplicitRow[2]?.text).toBe('required');

    expect(resolveStateCode('Karnataka')).toBe('KA');
    expect(resolveStateCode('MH')).toBe('MH');
  });
});
