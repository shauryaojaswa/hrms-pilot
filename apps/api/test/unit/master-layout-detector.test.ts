/**
 * Auto-layout engine tests: header aliases, parenthetical hints, safe fuzzy
 * matching, group headers, header-row detection across sheets/rows, row
 * classification (instruction / footer / repeated header / blank / data),
 * identifier and date robustness, and all-India state resolution.
 *
 * Pure tests (no DB, no HTTP).
 */
import { describe, expect, it } from 'vitest';
import { classifyCell, type WorkbookCell } from '@hrms/importers';
import {
  MASTER_TEMPLATE_COLUMNS,
  classifyMasterRowKind,
  extractMasterRow,
  findBestMasterHeaderInSheet,
  findMasterHeaderRow,
  planMasterHeader,
  resolveStateCode,
} from '../../src/employee-imports/master-template-import.js';

function rowOf(values: unknown[]): WorkbookCell[] {
  return values.map((v) => classifyCell(v));
}

const USER_16_HEADERS = [
  'Emp Code', "Employee's Name", "Father's Name", 'DOB', 'Gender', 'Address', 'City', 'State',
  'Aadhaar No', 'Pan No', 'Bank Account no', 'IFSC Code', 'bank Name', 'UAN', 'ESIC', 'Mobile',
];

const USER_16_DATA = [
  'ONB0001', 'Ananya Synthetic', 'Rohan Synthetic', '1992-04-11', 'F', 'Flat 12, MG Road',
  'Bengaluru', 'Karnataka', '234567890123', 'QZKAA3101R', '660100000001', 'HDFC0001234',
  'HDFC Bank', '992000000001', '5400100001', '9822000001',
];

describe('planMasterHeader: aliases, hints, fuzzy safety, group headers', () => {
  it('maps the exact 16 headers from the real onboarding file: 15 keys, only "bank Name" unmapped', () => {
    const plan = planMasterHeader(rowOf(USER_16_HEADERS));
    expect(plan.keysFound.has('employeeCode')).toBe(true);
    expect(plan.keysFound.has('fullName')).toBe(true);
    expect(plan.keysFound.has('fatherName')).toBe(true);
    expect(plan.keysFound.has('dateOfBirth')).toBe(true);
    expect(plan.keysFound.has('gender')).toBe(true);
    expect(plan.keysFound.has('presentAddress')).toBe(true);
    expect(plan.keysFound.has('city')).toBe(true);
    expect(plan.keysFound.has('state')).toBe(true);
    expect(plan.keysFound.has('aadhaar')).toBe(true);
    expect(plan.keysFound.has('pan')).toBe(true);
    expect(plan.keysFound.has('bankAccountNumber')).toBe(true);
    expect(plan.keysFound.has('ifsc')).toBe(true);
    expect(plan.keysFound.has('uan')).toBe(true);
    expect(plan.keysFound.has('esicNumber')).toBe(true);
    expect(plan.keysFound.has('mobile')).toBe(true);
    expect(plan.keysFound.size).toBe(15);
    expect(plan.unmappedHeaders).toEqual(['bank Name']);
    // Index-level: Aadhaar No -> aadhaar, bank Name -> never bankAccountNumber.
    expect(plan.colMap.get(0)).toBe('employeeCode');
    expect(plan.colMap.get(1)).toBe('fullName');
    expect(plan.colMap.get(8)).toBe('aadhaar');
    expect(plan.colMap.get(10)).toBe('bankAccountNumber');
    expect(plan.colMap.get(12)).toBeUndefined();
    expect(plan.colMap.get(15)).toBe('mobile');
  });

  it('keeps Bank Name / Bank Branch / Bank unmapped — never bankAccountNumber', () => {
    for (const label of ['Bank Name', 'Bank Branch', 'Bank', 'bank Name', 'Bank branch name']) {
      const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', label]));
      expect(plan.keysFound.has('bankAccountNumber'), `label ${label}`).toBe(false);
      expect(plan.unmappedHeaders, `label ${label}`).toEqual([label]);
    }
  });

  it('maps employee and address aliases generously', () => {
    const cases: Array<[string, string]> = [
      ['Emp ID', 'employeeCode'],
      ['Employee ID', 'employeeCode'],
      ['Employee No', 'employeeCode'],
      ['Staff Code', 'employeeCode'],
      ['EmployeeCode', 'employeeCode'],
      ["Employee's Name", 'fullName'],
      ['Employees Name', 'fullName'],
      ['Full Name', 'fullName'],
      ['EmployeeName', 'fullName'],
      ["Father's Name", 'fatherName'],
      ['Fathers Name', 'fatherName'],
      ['Birth Date', 'dateOfBirth'],
      ['Born On', 'dateOfBirth'],
      ['Joining Date', 'dateOfJoining'],
      ['Join Date', 'dateOfJoining'],
      ['Date Joined', 'dateOfJoining'],
      ['Exit Date', 'dateOfExit'],
      ['Relieving Date', 'dateOfExit'],
      ['Date of Separation', 'dateOfExit'],
      ['Last Working Day', 'dateOfExit'],
      ['LWD', 'dateOfExit'],
      ['Current Address', 'presentAddress'],
      ['Local Address', 'presentAddress'],
      ['Residential Address', 'presentAddress'],
      ['Correspondence Address', 'presentAddress'],
      ['Permanent Address', 'permanentAddress'],
      ['Perm Address', 'permanentAddress'],
      ['Present City', 'city'],
      ['Work City', 'city'],
      ['Permanent City', 'permanentCity'],
      ['Present State', 'state'],
      ['Work State', 'state'],
      ['Permanent State', 'permanentState'],
      ['Mobile Number', 'mobile'],
      ['Phone Number', 'mobile'],
      ['Contact No', 'mobile'],
      ['Contact Number', 'mobile'],
      ['Personal Mobile', 'mobile'],
      ['Personal Email', 'email'],
      ['Mail', 'email'],
      ['Mail ID', 'email'],
      ['Official Email ID', 'email'],
      ['PAN Number', 'pan'],
      ['PAN Card Number', 'pan'],
      ['Income Tax PAN', 'pan'],
      ['Aadhaar No', 'aadhaar'],
      ['Aadhar No', 'aadhaar'],
      ['Aadhaar Number', 'aadhaar'],
      ['Aadhar Card Number', 'aadhaar'],
      ['UID', 'aadhaar'],
      ['UIDAI', 'aadhaar'],
      ['A/C No', 'bankAccountNumber'],
      ['AC Number', 'bankAccountNumber'],
      ['Bank A/C No', 'bankAccountNumber'],
      ['Bank Account', 'bankAccountNumber'],
      ['Salary Account No', 'bankAccountNumber'],
      ['Savings Account No', 'bankAccountNumber'],
      ['IFS Code', 'ifsc'],
      ['UAN Number', 'uan'],
      ['PF UAN', 'uan'],
      ['ESIC IP Number', 'esicNumber'],
      ['ESI No', 'esicNumber'],
      ['ESI IP Number', 'esicNumber'],
      ['EPF Account Number', 'pfAccountNumber'],
      ['PF Member ID', 'pfAccountNumber'],
    ];
    for (const [label, key] of cases) {
      // One label per fresh plan so aliases of already-claimed keys (e.g. a
      // second employeeCode spelling) have a free target key.
      const plan = planMasterHeader(rowOf([label]));
      expect(plan.colMap.get(0), `label ${label}`).toBe(key);
      expect(plan.unmappedHeaders, `label ${label}`).toEqual([]);
    }
  });

  it('explicit Permanent Address maps permanentAddress (never presentAddress) and both can coexist', () => {
    const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'Permanent Address', 'Current Address']));
    expect(plan.colMap.get(2)).toBe('permanentAddress');
    expect(plan.colMap.get(3)).toBe('presentAddress');
  });

  it('keeps duplicate plain City/State positional: first present, second permanent', () => {
    const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'City', 'State', 'City', 'State']));
    expect(plan.colMap.get(2)).toBe('city');
    expect(plan.colMap.get(3)).toBe('state');
    expect(plan.colMap.get(4)).toBe('permanentCity');
    expect(plan.colMap.get(5)).toBe('permanentState');
  });

  it('reordered City/State columns use the group header row (Permanent vs Present) instead of position', () => {
    const header = rowOf(['Emp Code', 'Emp Name', 'City', 'State', 'City', 'State']);
    // Permanent pair comes FIRST, present pair second — position alone would swap them.
    const group = rowOf(['', '', 'Permanent Address', '', 'Present Address', '']);
    const plan = planMasterHeader(header, group);
    expect(plan.colMap.get(2)).toBe('permanentCity');
    expect(plan.colMap.get(3)).toBe('permanentState');
    expect(plan.colMap.get(4)).toBe('city');
    expect(plan.colMap.get(5)).toBe('state');
  });

  it('group header via "Work" / "Current" wording also resolves the pair', () => {
    const header = rowOf(['Emp Code', 'Emp Name', 'State', 'City', 'State', 'City']);
    const group = rowOf(['', '', 'Permanent', '', 'Current Address', '']);
    const plan = planMasterHeader(header, group);
    expect(plan.colMap.get(2)).toBe('permanentState');
    expect(plan.colMap.get(3)).toBe('permanentCity');
    expect(plan.colMap.get(4)).toBe('state');
    expect(plan.colMap.get(5)).toBe('city');
  });

  it('strips trailing parenthetical / bracket hints before mapping', () => {
    const plan = planMasterHeader(rowOf([
      'Emp Code (HR)', 'Emp Name [full]', 'DOB (DD/MM/YYYY)', 'DOJ (YYYY-MM-DD)',
      'Mobile (10 digits)', 'Email (official)',
    ]));
    expect(plan.colMap.get(0)).toBe('employeeCode');
    expect(plan.colMap.get(1)).toBe('fullName');
    expect(plan.colMap.get(2)).toBe('dateOfBirth');
    expect(plan.colMap.get(3)).toBe('dateOfJoining');
    expect(plan.colMap.get(4)).toBe('mobile');
    expect(plan.colMap.get(5)).toBe('email');
    expect(plan.unmappedHeaders).toEqual([]);
  });

  it('date / statutory / short codes require exact aliases: DOJ never fuzzy-maps to DOB or DOL', () => {
    // Exact
    expect(planMasterHeader(rowOf(['DOJ'])).colMap.get(0)).toBe('dateOfJoining');
    expect(planMasterHeader(rowOf(['DOB'])).colMap.get(0)).toBe('dateOfBirth');
    expect(planMasterHeader(rowOf(['DOL'])).colMap.get(0)).toBe('dateOfExit');
    // One-edit typos of DOJ/DOB/DOL must NEVER fuzzy-map to a date column.
    for (const typo of ['DOX', 'D0J', 'DOJX', 'DAJ', 'DOLX']) {
      const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', typo]));
      expect(plan.colMap.get(2), `typo ${typo}`).toBeUndefined();
      expect(plan.unmappedHeaders, `typo ${typo}`).toEqual([typo]);
    }
    // Statutory identifiers are exact too.
    const panTypo = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'PANX']));
    expect(panTypo.keysFound.has('pan')).toBe(false);
    const esicTypo = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'ESICX']));
    expect(esicTypo.keysFound.has('esicNumber')).toBe(false);
    const ifscTypo = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'IFSX']));
    expect(ifscTypo.keysFound.has('ifsc')).toBe(false);
  });

  it('safe fuzzy fallback maps realistic long-name typos and leaves random text unmapped', () => {
    for (const typo of ['Employe Name', 'Employye Name', 'Employee Nam']) {
      const plan = planMasterHeader(rowOf(['Emp Code', typo]));
      expect(plan.colMap.get(1), `typo ${typo}`).toBe('fullName');
    }
    for (const junk of ['Department', 'Remarks', 'Cost Center', 'Designation', 'Location Name', 'Random Text']) {
      const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', junk]));
      expect(plan.colMap.get(2), `junk ${junk}`).toBeUndefined();
      expect(plan.unmappedHeaders, `junk ${junk}`).toEqual([junk]);
    }
    // Fuzzy never steals a key already mapped by exact pass.
    const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'Employe Name']));
    expect(plan.colMap.get(1)).toBe('fullName');
    expect(plan.colMap.get(2)).toBeUndefined();
    expect(plan.unmappedHeaders).toEqual(['Employe Name']);
  });
});

describe('findMasterHeaderRow: scans 30 rows, scores candidates, handles banners', () => {
  it('finds a header row below title banner rows (row 5) in a rearranged sheet', () => {
    const rows = [
      rowOf(['Acme Industries Pvt Ltd']),
      rowOf(['Employee Master Data — Confidential']),
      [],
      rowOf(['Please fill carefully']),
      rowOf(USER_16_HEADERS),
      rowOf(USER_16_DATA),
    ];
    const found = findMasterHeaderRow({ rows });
    expect(found).not.toBeNull();
    expect(found!.rowNumber).toBe(5);
    expect(found!.plan.keysFound.has('bankAccountNumber')).toBe(true);
    expect(findBestMasterHeaderInSheet({ rows })!.rowNumber).toBe(5);
  });

  it('scans up to 30 rows (header at row 24 is found)', () => {
    const rows: WorkbookCell[][] = [];
    for (let i = 0; i < 23; i++) rows.push([classifyCell(i % 3 === 0 ? `Note line ${i}` : null)]);
    rows.push(rowOf(USER_16_HEADERS));
    const found = findMasterHeaderRow({ rows });
    expect(found).not.toBeNull();
    expect(found!.rowNumber).toBe(24);
  });

  it('returns null when no row has both employeeCode and fullName', () => {
    const rows = [
      rowOf(['Employee Code only', 'DOB', 'DOJ']),
      rowOf(['Bank Name', 'Remarks']),
    ];
    expect(findMasterHeaderRow({ rows })).toBeNull();
  });

  it('picks the highest-scoring header row when a banner mentions one or two column words', () => {
    const rows = [
      rowOf(['Emp Code and Employee Name summary']),
      rowOf(['Emp Code', 'Emp Name', 'DOB', 'DOJ', 'Email']),
    ];
    const found = findMasterHeaderRow({ rows });
    expect(found!.rowNumber).toBe(2);
    expect(found!.plan.keysFound.size).toBe(5);
  });

  it('the 23-column template itself is still detected at row 1 with every key mapped', () => {
    const found = findMasterHeaderRow({ rows: [rowOf(MASTER_TEMPLATE_COLUMNS.map((c) => c.header))] });
    expect(found).not.toBeNull();
    expect(found!.rowNumber).toBe(1);
    expect(found!.plan.keysFound.size).toBe(MASTER_TEMPLATE_COLUMNS.length);
    expect(found!.plan.unmappedHeaders).toEqual([]);
  });
});

describe('classifyMasterRowKind: instruction, footer, repeated header, blank, data', () => {
  const plan = planMasterHeader(rowOf(USER_16_HEADERS));

  it('skips the real file instruction rows 2 and 3 as instruction (never data)', () => {
    const row2 = rowOf(['Auto/Manual', null, null, null, null, 'Permanent/present', null, null, null, null, null, null, null, null, null, null]);
    const row3 = rowOf([null, null, null, null, null, 'Tick if both are same', null, null, null, null, null, null, null, null, null, null]);
    expect(classifyMasterRowKind(row2, plan)).toBe('instruction');
    expect(classifyMasterRowKind(row3, plan)).toBe('instruction');
  });

  it('skips blank rows as empty (not instruction, not data)', () => {
    expect(classifyMasterRowKind(rowOf([]), plan)).toBe('empty');
    expect(classifyMasterRowKind(rowOf([null, '', '   ', null]), plan)).toBe('empty');
  });

  it('keeps a genuine employee named Manual with a real code as data', () => {
    const row = [...USER_16_DATA];
    row[1] = 'Manual';
    expect(classifyMasterRowKind(rowOf(row), plan)).toBe('data');
    const auto = [...USER_16_DATA];
    auto[0] = 'EMP123';
    auto[1] = 'Auto';
    expect(classifyMasterRowKind(rowOf(auto), plan)).toBe('data');
  });

  it('skips Auto/Manual / Manual / Auto / Automatic code hints when the name is empty', () => {
    for (const hint of ['Auto/Manual', 'AUTO/MANUAL', 'manual', 'Auto', 'automatic']) {
      const row = rowOf([hint, null, null, null, null, 'Some address fragment', null, null, null, null, null, null, null, null, null, null]);
      expect(classifyMasterRowKind(row, plan), `hint ${hint}`).toBe('instruction');
    }
  });

  it('skips format-hint subheader rows with date masks or (text)/number placeholders', () => {
    const dateMask = rowOf([null, null, null, 'DD/MM/YYYY', null, 'DD/MM/YYYY', 'YYYY-MM-DD', 'YYYY-MM-DD', null, null, null, null, null, null, null, null]);
    expect(classifyMasterRowKind(dateMask, plan)).toBe('instruction');
    const textHints = rowOf(['', null, null, null, null, '(text)', 'text', 'number', 'date format']);
    expect(classifyMasterRowKind(textHints, plan)).toBe('instruction');
  });

  it('classifies repeated header rows as header-repeat (same row or just the key labels)', () => {
    expect(classifyMasterRowKind(rowOf(USER_16_HEADERS), plan)).toBe('header-repeat');
    // A partial repeat that only carries the key column labels is still a header repeat.
    expect(classifyMasterRowKind(rowOf(['Emp Code', "Employee's Name", '', '']), plan)).toBe('header-repeat');
    // Signature match also works (passed by the service from the detected header row).
    const headerCells = rowOf(USER_16_HEADERS);
    const signature = headerCells.map((c) => (c.text ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).join('|');
    expect(classifyMasterRowKind(headerCells, plan, { headerSignature: signature })).toBe('header-repeat');
  });

  it('classifies Total / Grand Total / Sub Total footer rows as footer', () => {
    expect(classifyMasterRowKind(rowOf(['Total', 'Total']), plan)).toBe('footer');
    expect(classifyMasterRowKind(rowOf(['Grand Total', null, 'x']), plan)).toBe('footer');
    expect(classifyMasterRowKind(rowOf([null, 'Sub Total']), plan)).toBe('footer');
    expect(classifyMasterRowKind(rowOf(['Total Employees', '25']), plan)).toBe('footer');
    expect(classifyMasterRowKind(rowOf(['Total no. of employees']), plan)).toBe('footer');
  });

  it('keeps a row with a real code and missing name as data (so required-name error is reported)', () => {
    const row = [...USER_16_DATA];
    row[1] = '';
    expect(classifyMasterRowKind(rowOf(row), plan)).toBe('data');
  });

  it('skips note rows without a code but keeps genuine rows missing a code as data', () => {
    const note = rowOf([null, 'Note: Please upload bank proof and signed offer letter before payroll cut-off']);
    expect(classifyMasterRowKind(note, plan)).toBe('instruction');
    const please = rowOf([null, 'Please fill employee details below']);
    expect(classifyMasterRowKind(please, plan)).toBe('instruction');
    const longSpaced = rowOf([null, 'This is a long pasted     note with multiple spaces in the name cell that is clearly not a person']);
    expect(classifyMasterRowKind(longSpaced, plan)).toBe('instruction');
    const genuine = rowOf(['', 'Ravi Kumar', '', '', '', '', '', '', '', '', '', '', '', '', '', '9822000001']);
    expect(classifyMasterRowKind(genuine, plan)).toBe('data');
  });

  it('keeps a full data row as data', () => {
    expect(classifyMasterRowKind(rowOf(USER_16_DATA), plan)).toBe('data');
  });
});

describe('extractMasterRow: date / identifier robustness and PII safety', () => {
  const headers = ['Emp Code', 'Employee\'s Name', 'DOB', 'DOJ', 'DOL', 'Aadhaar No', 'Pan No', 'Bank Account no', 'IFSC Code', 'UAN', 'ESIC', 'Mobile', 'Email'];
  const plan = planMasterHeader(rowOf(headers));

  function extractRow(values: unknown[]) {
    return extractMasterRow(rowOf(values), plan);
  }

  it('strips spaces and hyphens from Aadhaar / bank account / UAN / ESIC strings', () => {
    const ex = extractRow([
      'EMP001', 'Sample Person', '1992-04-11', '2024-02-01', '', '2345 6789 0123', 'qzkaa3101r',
      '6601-0000-077', 'hdfc0001234', '99-2000-000001', '54-0010-0001', '+91 98220 00001', 'Sample@Example.com',
    ]);
    expect(ex.formatErrors).toEqual([]);
    expect(ex.values.aadhaar).toBe('234567890123');
    expect(ex.values.bankAccountNumber).toBe('66010000077');
    expect(ex.values.uan).toBe('992000000001');
    expect(ex.values.esicNumber).toBe('5400100001');
    expect(ex.values.mobile).toBe('9822000001');
    expect(ex.values.pan).toBe('QZKAA3101R');
    expect(ex.values.ifsc).toBe('HDFC0001234');
    expect(ex.values.email).toBe('sample@example.com');
  });

  it('keeps "No ESIC" as a blank placeholder (no error) and handles numeric cells', () => {
    const ex = extractRow([
      'EMP002', 'Sample Two', '', '', '', 234567890123, 'QZKAA3101R', 660100000001, 'HDFC0001234',
      992000000001, 'No ESIC', 9822000001, 'two@example.com',
    ]);
    expect(ex.formatErrors).toEqual([]);
    expect(ex.values.esicNumber).toBeNull();
    expect(ex.values.aadhaar).toBe('234567890123');
    expect(ex.values.bankAccountNumber).toBe('660100000001');
    expect(ex.values.uan).toBe('992000000001');
    expect(ex.values.mobile).toBe('9822000001');
  });

  it('parses Date objects, Excel serials and DD/MM/YYYY / DD-MMM-YYYY dates as DAY_FIRST', () => {
    const base: unknown[] = ['EMP003', 'Date Person', '', '', '', '', '', '', '', '', '', '', ''];
    const withDate = (dob: unknown, doj: unknown) => {
      const r = [...base];
      r[2] = dob;
      r[3] = doj;
      return extractRow(r);
    };
    expect(withDate(new Date(Date.UTC(1992, 3, 11)), '15/04/2026').values).toMatchObject({
      dateOfBirth: '1992-04-11',
      dateOfJoining: '2026-04-15',
    });
    expect(withDate('11-Apr-1992', '15-Apr-2026').values).toMatchObject({
      dateOfBirth: '1992-04-11',
      dateOfJoining: '2026-04-15',
    });
    // Excel serial: 2026-04-15 is serial 46127 (1900 date system check via round value).
    const serial = extractRow(['EMP004', 'Serial Person', 30000, '', '', '', '', '', '', '', '', '', '']);
    expect(serial.values.dateOfBirth).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(serial.formatErrors).toEqual([]);
  });

  it('reports invalid dates / identifiers without echoing the cell value', () => {
    const ex = extractRow([
      'EMP005', 'Bad Person', 'not-a-date', '', '', '1234', 'BAD-PAN', 'abc', 'HDFC0001234', '', '', '', '',
    ]);
    expect(ex.invalidKeys).toEqual(expect.arrayContaining(['dateOfBirth', 'pan', 'aadhaar', 'bankAccountNumber']));
    const text = ex.formatErrors.join(' ');
    for (const leaked of ['not-a-date', 'BAD-PAN', '1234', 'abc']) expect(text).not.toContain(leaked);
  });

  it('handles boolean/object raw identifier cells safely as invalid (never coerced to a value)', () => {
    const cells = rowOf(['EMP006', 'Bool Person', '', '', '', '', '', '', '', '', '', '', '']);
    const uanIdx = headers.indexOf('UAN');
    cells[uanIdx] = { raw: true, kind: 'BOOLEAN', text: 'true' };
    const ex = extractMasterRow(cells, plan);
    expect(ex.values.uan).toBeNull();
    expect(ex.invalidKeys).toContain('uan');
  });
});

describe('resolveStateCode: all 28 states + 8 union territories', () => {
  const states: Array<[string, string]> = [
    ['Andhra Pradesh', 'AP'], ['Arunachal Pradesh', 'AR'], ['Assam', 'AS'], ['Bihar', 'BR'],
    ['Chhattisgarh', 'CG'], ['Goa', 'GA'], ['Gujarat', 'GJ'], ['Haryana', 'HR'],
    ['Himachal Pradesh', 'HP'], ['Jharkhand', 'JH'], ['Karnataka', 'KA'], ['Kerala', 'KL'],
    ['Madhya Pradesh', 'MP'], ['Maharashtra', 'MH'], ['Manipur', 'MN'], ['Meghalaya', 'ML'],
    ['Mizoram', 'MZ'], ['Nagaland', 'NL'], ['Odisha', 'OD'], ['Punjab', 'PB'], ['Rajasthan', 'RJ'],
    ['Sikkim', 'SK'], ['Tamil Nadu', 'TN'], ['Telangana', 'TS'], ['Tripura', 'TR'],
    ['Uttar Pradesh', 'UP'], ['Uttarakhand', 'UK'], ['West Bengal', 'WB'],
    ['Andaman and Nicobar Islands', 'AN'], ['Chandigarh', 'CH'],
    ['Dadra and Nagar Haveli and Daman and Diu', 'DN'], ['Daman and Diu', 'DD'], ['Delhi', 'DL'],
    ['Jammu and Kashmir', 'JK'], ['Ladakh', 'LA'], ['Lakshadweep', 'LD'], ['Puducherry', 'PY'],
  ];
  it('maps every state and UT name (and common variants) to a 2-letter code', () => {
    for (const [name, code] of states) {
      expect(resolveStateCode(name), name).toBe(code);
      expect(code).toMatch(/^[A-Z]{2}$/);
    }
    const variants: Array<[string, string]> = [
      ['Orissa', 'OD'], ['Uttaranchal', 'UK'], ['Pondicherry', 'PY'], ['NCT of Delhi', 'DL'],
      ['New Delhi', 'DL'], ['Jammu & Kashmir', 'JK'], ['Dadra and Nagar Haveli', 'DN'],
      ['Tamilnadu', 'TN'], ['KA', 'KA'], ['mh', 'MH'],
    ];
    for (const [name, code] of variants) expect(resolveStateCode(name), name).toBe(code);
    expect(resolveStateCode('Atlantis')).toBeNull();
    expect(resolveStateCode('')).toBeNull();
    expect(resolveStateCode(null)).toBeNull();
  });
});

describe('rigorous-import regressions: dotted acronyms, footers/notes, placeholder & DOL dates', () => {
  it('maps dotted acronym headers such as D.O.L. to dateOfExit', () => {
    const plan = planMasterHeader(rowOf(['Emp Code', 'Emp Name', 'D.O.B.', 'D.O.J.', 'D.O.L.', 'P.A.N. No']));
    expect(plan.colMap.get(2)).toBe('dateOfBirth');
    expect(plan.colMap.get(3)).toBe('dateOfJoining');
    expect(plan.colMap.get(4)).toBe('dateOfExit');
    expect(plan.colMap.get(5)).toBe('pan');
    expect(plan.unmappedHeaders).toEqual([]);
  });

  const fullPlan = () => planMasterHeader(rowOf(MASTER_TEMPLATE_COLUMNS.map((c) => c.header)));

  it('skips trailing-colon footers, notes in the Emp Code cell, and format-hint rows without skipping real rows', () => {
    const plan = fullPlan();
    const row = (overrides: Record<number, unknown>): WorkbookCell[] => {
      const cells = new Array<unknown>(MASTER_TEMPLATE_COLUMNS.length).fill(null);
      for (const [k, v] of Object.entries(overrides)) cells[Number(k)] = v;
      return rowOf(cells);
    };
    expect(classifyMasterRowKind(row({ 1: 'Total:' }), plan)).toBe('footer');
    expect(classifyMasterRowKind(row({ 1: 'Grand Total :' }), plan)).toBe('footer');
    expect(classifyMasterRowKind(row({ 1: 'TOTAL EMPLOYEES:' }), plan)).toBe('footer');
    expect(classifyMasterRowKind(row({ 1: 'Note: Please check DOJ' }), plan)).toBe('instruction');
    expect(classifyMasterRowKind(row({ 1: '(Text)', 2: '(Text)', 4: 'DD/MM/YYYY', 5: 'DD/MM/YYYY', 14: '10 digits' }), plan)).toBe('instruction');
    // A real employee code and name are NEVER demoted to instruction.
    expect(classifyMasterRowKind(row({ 1: 'EMP009', 2: 'Real Person', 14: '9876543210' }), plan)).toBe('data');
  });

  it('treats a dash/N-A date cell as empty and flags DOL before DOJ without quoting values', () => {
    const plan = fullPlan();
    const base = MASTER_TEMPLATE_COLUMNS.map((c) => {
      const sample: Record<string, unknown> = { employeeCode: 'DT001', fullName: 'Date Person', dateOfBirth: '1990-05-15', dateOfJoining: '2024-06-01' };
      return sample[c.key] ?? null;
    });
    const cells = [...base];
    cells[4] = '-';
    const r1 = extractMasterRow(rowOf(cells), plan);
    expect(r1.values.dateOfBirth).toBeNull();
    expect(r1.formatErrors).toEqual([]);

    const badExit = [...base];
    badExit[6] = '2023-01-01';
    const r2 = extractMasterRow(rowOf(badExit), plan);
    expect(r2.values.dateOfExit).toBe('2023-01-01');
    expect(r2.invalidKeys).toContain('dateOfExit');
    expect(r2.formatErrors.some((m) => /DOL/.test(m) && !m.includes('2023-01-01'))).toBe(true);
  });
});
