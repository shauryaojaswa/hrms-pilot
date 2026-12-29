// Generates founder-demo workbooks modelled on the user's uploaded reference files:
//  - Eligibility Registers.xlsx (7 entity sheets + NAPS/NATS apprentice sheets, quirks preserved)
//  - Salary Structure.xlsx (banded Fixed_Gross header + component row + Value/Y/N legend rows)
//  - Attendance December 2026 (built from deterministic S.N employee codes)
// All people/identifiers are SYNTHETIC — no real Aadhaar/PAN/UAN/names/bank accounts used.
const fs = require('node:fs');
const path = require('node:path');
const xlsxPath = (() => {
  for (const p of ['/tmp/qa-deps/node_modules/write-excel-file/node', 'E:/worktrees/hrms-algo-fixes/node_modules/write-excel-file/node', 'write-excel-file/node']) {
    try { return require(p); } catch {}
  }
  throw new Error('write-excel-file not found');
})();
const writeXlsxFile = xlsxPath.default || xlsxPath;

const FIRST = ['Aarav','Vivaan','Aditya','Vihaan','Arjun','Sai','Reyansh','Ayaan','Krishna','Ishaan','Rohan','Karthik','Rahul','Vikram','Nikhil','Varun','Siddharth','Akash','Manoj','Suresh','Kiran','Deepak','Rakesh','Sunil','Anil','Gopal','Hemant','Imran','Farhan','Zoya','Ananya','Diya','Meera','Priya','Kavya','Nisha','Pooja','Sneha','Divya','Kavita','Neha','Ritu','Shreya','Tara','Uma','Vaishnavi'];
const LAST = ['Sharma','Verma','Patel','Rao','Reddy','Nair','Menon','Kulkarni','Desai','Joshi','Mehta','Shah','Iyer','Chopra','Kapoor','Malhotra','Bhat','Shetty','Pai','Kamath','Khan','Ali','Ansari','Dubey','Tiwari','Pandey','Mishra','Yadav','Singh','Gupta','Bose','Das','Ghosh','Sen','Chatterjee','Roy','Kaur','Gill','Sidhu','Dhillon'];

const empName = (i) => FIRST[i % FIRST.length] + ' ' + LAST[Math.floor(i / FIRST.length) % LAST.length] + ' ' + LAST[(i * 7 + 3) % LAST.length];
const fatherName = (i) => FIRST[(i * 3 + 5) % FIRST.length] + ' ' + LAST[(i * 5 + 1) % LAST.length];
const panFor = (i) => 'QZK' + String.fromCharCode(65 + (i % 26)) + String.fromCharCode(65 + ((i * 7) % 26)) + String(1200 + i).padStart(4, '0') + 'R';
const uanFor = (i) => '99' + String(1000000000 + i).padStart(10, '0');
const acctFor = (i) => String(55010000000 + i);
const ifscFor = (i) => 'HDFC000000' + String((i % 9) + 1);
const mobileFor = (i) => '98' + String(10000000 + i).slice(-8);
const excelSerial = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
const pad2 = (n) => String(n).padStart(2, '0');

function rowTruman(idx) {
  const i = idx; const code = 'PRG' + String(i + 1).padStart(3, '0');
  const dt = (y, m, d) => ({ value: new Date(Date.UTC(y, m, d)), type: Date, format: 'yyyy-mm-dd' });
  const dob = idx % 2 === 0 ? dt(1985 + (idx % 12), idx % 12, (idx % 26) + 1) : `${pad2((idx % 27) + 1)}-0${(idx % 8) + 1}-199${idx % 8}`;
  const doj = idx % 2 === 0 ? dt(2020 + (idx % 5), (idx * 3) % 12, (idx % 20) + 1) : `${pad2((idx % 25) + 1)}-0${(idx % 8) + 1}-202${idx % 5}`;
  return [code, `PF${String(700000 + idx)}`, empName(i), fatherName(i), dob, doj, null, idx % 2 === 0 ? 'M' : 'F', uanFor(i), acctFor(i), ifscFor(i), null, panFor(i), null, mobileFor(i), 'Yes', null, 'Pragati Truman Division', null, `Plot ${10 + idx}, Peenya Industrial Area, Bengaluru`];
}
function rowStandard(idx) {
  const i = idx; const code = 'PRG' + String(i + 1).padStart(3, '0');
  return [`PRG${String(i + 1).padStart(3, '0')}`, idx % 3 === 0 ? `PF${String(710000 + idx)}` : null, empName(i), fatherName(i), `${pad2((idx % 27) + 1)}-${pad2((idx % 11) + 1)}-199${idx % 9}`, `${pad2((idx % 25) + 1)}-${pad2((idx % 10) + 1)}-202${idx % 5}`, null, idx % 3 === 0 ? 'F' : 'M', uanFor(i), acctFor(i), ifscFor(i), null, panFor(i), null, mobileFor(i), idx % 2 === 0 ? 'Yes' : null, null, 'Pragati Workforce'];
}
function rowMeeMee(idx) {
  const i = idx;
  const dobSerial = excelSerial(1991 + (idx % 10), (idx % 12) + 1, (idx % 26) + 1);
  const r = rowStandard(idx);
  r[4] = dobSerial; r[5] = `${pad2((idx % 26) + 1)}.${pad2((idx % 11) + 1)}.2022`; r[17] = 'Pragati MEE Division';
  return r;
}
function rowPernod(idx) {
  const i = idx; const code = 'PRG' + String(i + 1).padStart(3, '0');
  const base = [`PRG${String(i + 1).padStart(3, '0')}`, null, empName(i), fatherName(i), { value: new Date(Date.UTC(1987 + (idx % 12), idx % 12, (idx % 26) + 1)), type: Date, format: 'yyyy-mm-dd' }, '15-06-2021', null, idx % 2 === 0 ? 'M' : 'F', uanFor(i), acctFor(i), ifscFor(i), null, panFor(i), null, mobileFor(i), 'Yes', null, 'Pragati Pernod Division'];
  // Real file's trailing duplicate helper block: SN | PF No | null | Aadhar Card No | null | code
  return [...base, code, null, null, null, null, code];
}
function rowApprentice(idx, isNats, codeOverride) {
  const code = codeOverride || ('PRG' + String(idx + 1).padStart(3, '0'));
  return [code, isNats ? `CN-NATS-${idx}` : `CN-NAPS-${idx}`, empName(idx), `STU-${4000 + idx}`, isNats ? 11000 : 9000, isNats ? 'Diploma' : 'B.Com', `20-${pad2((idx % 8) + 1)}-200${idx % 5}`, isNats ? '12.02.2025' : '10.01.2026', idx % 2 === 0 ? 'F' : 'M', null, panFor(idx), null, mobileFor(idx), `apprentice.${code.toLowerCase()}@pragati-synthetic.invalid`];
}

// Clean indices are sequential across sheets so PRG001..PRG104 map deterministically.
const PLAN = [];
let idx = 0;
const addClean = (n, kind) => { for (let k = 0; k < n; k++) PLAN.push({ idx: idx++, kind, code: 'PRG' + String(idx + 1).padStart(3, '0') }); };
addClean(40, 'Truman');     // PRG001..PRG040 (idx 0..39) — adjust code uses global idx in helper
PLAN.length = 0; idx = 0;
addClean(40, 'Truman');
addClean(14, 'WC');
addClean(20, 'MEE MEE');
addClean(25, 'Pernod');
addClean(10, 'Panzer');
addClean(2, 'NAPS');
addClean(1, 'NATS');
// Reassign sequential codes PRG001..PRG113 matching clean list position for certainty:
PLAN.forEach((p, k) => { p.code = 'PRG' + String(k + 1).padStart(3, '0'); p.position = k + 1; });

const H_TRUMAN = ['S.N','PF Account No','Name of Employee','Father Name','DOB','DOJ','DOL','Gender','UAN No','Bank Account No','IFSC Code','Aadhar Card No','Pan No','Other Documents','Mobile No','KYC Status','ESIC N0','Entity',null,'Address'];
const H_STD = ['SN','PF Account No','Name of Employee','Father Name','DOB','DOJ','DOL','Gender','UAN No','Bank Account No','IFSC Code','Aadhar Card No','Pan No','Other Documents','Mobile No','KYC Status','ESIC N0','Entity'];
const H_PANZER = [...H_STD, 'S.N', 'PF No'];
const H_PERNOD = ['S.N','PF Account No','Name of Employee','Father Name','DOB','DOJ','DOL','Gender','UAN No','Bank Account No','IFSC Code','Aadhar Card No','Pan No','Other Documents','Mobile No','KYC Status','ESIC N0','Entity','S.N','PF No',null,'Aadhar Card No','Mobile No',null];
const H_NAPS = ['SN','Contract No','Name of Employee','Student ID','Stipend','Qualification','DOB','DOJ','Gender','Aadhar Card No','Pan No','Other Documents','Mobile No','Email'];
const H_NATS = ['SN','Contract Id','Name of Employee','Student ID','Stipend','Designation','DOB','DOJ','Gender','Aadhar Card No','Pan No','Other Documents','Mobile No','Email','Pass'];

function buildRowsFor(kind) {
  const items = PLAN.filter((p) => p.kind === kind);
  if (kind === 'Truman') {
    const title = new Array(H_TRUMAN.length).fill(null);
    title[0] = 'EPF Code'; title[8] = 'Name of Establishment'; title[10] = 'Pragati Industrial Services Pvt Ltd';
    const rows = [title, H_TRUMAN];
    for (const p of items) {
      const r = rowTruman(p.position);
      r[0] = p.code; r[2] = empName(p.idx); r[3] = fatherName(p.idx); r[8] = uanFor(p.idx); r[9] = acctFor(p.idx); r[10] = ifscFor(p.idx); r[12] = panFor(p.idx); r[14] = mobileFor(p.idx);
      rows.push(r);
    }
    return { sheet: 'Truman', data: rows };
  }
  if (kind === 'WC' || kind === 'MEE MEE') {
    const rows = [kind === 'MEE MEE' ? [...H_STD] : [...H_STD]];
    for (const p of items) {
      const r = kind === 'MEE MEE' ? rowMeeMee(p.position) : rowStandard(p.position);
      r[0] = p.code; r[2] = empName(p.idx); r[3] = fatherName(p.idx); r[8] = uanFor(p.idx); r[9] = acctFor(p.idx); r[10] = ifscFor(p.idx); r[12] = panFor(p.idx); r[14] = mobileFor(p.idx);
      rows.push(r);
    }
    return { sheet: kind, data: rows };
  }
  if (kind === 'Panzer') {
    const rows = [[...H_PANZER]];
    for (const p of items) {
      const r = new Array(H_PANZER.length).fill(null);
      r[0] = p.code; r[2] = empName(p.idx); r[3] = fatherName(p.idx); r[4] = '1994-08-20'; r[5] = '2023-03-15'; r[7] = p.position % 2 ? 'M' : 'F';
      r[8] = uanFor(p.idx); r[9] = acctFor(p.idx); r[10] = ifscFor(p.idx); r[12] = panFor(p.idx); r[14] = mobileFor(p.idx); r[17] = 'Panzer Unit';
      rows.push(r);
    }
    // 3 sparse rows like real Panzer: only S.N + Name populated -> parser holds/rejects, never creates garbage
    rows.push(['SPARSE-01', null, 'Sparse Placeholder One', ...new Array(H_PANZER.length - 3).fill(null)]);
    rows.push(['SPARSE-02', null, 'Sparse Placeholder Two', ...new Array(H_PANZER.length - 3).fill(null)]);
    rows.push(['SPARSE-03', null, 'Sparse Placeholder Three', ...new Array(H_PANZER.length - 3).fill(null)]);
    return { sheet: 'Panzer', data: rows };
  }
  if (kind === 'Pernod') {
    // Corrupted column C header in the real file was an Excel date -> date/serial object tests HEADER_REPAIRED
    const hdr = [...H_PERNOD]; hdr[2] = { value: new Date(Date.UTC(1899, 11, 31, 12, 1)), type: Date, format: 'yyyy-mm-dd' };
    const rows = [hdr];
    for (const p of items) {
      const r = rowPernod(p.position);
      r[0] = p.code; r[2] = empName(p.idx); r[3] = fatherName(p.idx); r[8] = uanFor(p.idx); r[9] = acctFor(p.idx); r[10] = ifscFor(p.idx); r[12] = panFor(p.idx); r[14] = mobileFor(p.idx);
      r[18] = p.code; r[21] = null; r[24 - 1] = p.code;
      rows.push(r);
    }
    return { sheet: 'Pernod', data: rows };
  }
  if (kind === 'NAPS') {
    const rows = [H_NAPS];
    items.forEach((p, k) => { const r = rowApprentice(p.idx, false, p.code); rows.push(r); });
    return { sheet: 'NAPS', data: rows };
  }
  if (kind === 'NATS') {
    const rows = [H_NATS];
    items.forEach((p) => { const r = rowApprentice(p.idx, true, p.code); r.push('synthetic-do-not-use-123'); rows.push(r); });
    return { sheet: 'NATS', data: rows };
  }
  throw new Error('unknown kind ' + kind);
}

function salarySpecFor(code) {
  // Realistic bands; deterministic from numeric suffix so local preview == runner preview
  const n = Number(code.replace(/\D/g, '')) || 1;
  if (n <= 12) {
    // Senior CXO band: Basic 1.5L–1.9L, OLD for even (with 80C -> TDS > 0), NEW for odd
    const basic = 150000 + ((n * 2300) % 45000);
    return { basic, hra: 60000, mobile: 2000, ta: 3200, wash: 500, bonus: 0, regime: n % 2 === 0 ? 'OLD' : 'NEW' };
  }
  if (n <= 52) {
    const basic = 40000 + ((n * 977) % 30000);
    return { basic, hra: 16000, mobile: 500, ta: 1600, wash: 200, bonus: 0, regime: n % 3 === 0 ? 'OLD' : 'NEW' };
  }
  const basic = 16000 + ((n * 683) % 8500);
  return { basic, hra: 6000, mobile: 300, ta: 800, wash: 100, bonus: 0, regime: 'NEW' };
}

function salaryWorkbookSheets() {
  // Exact header structure of uploaded Salary Structure.xlsx (band row 1, component row 2, legend rows 3-4, note row 6)
  const fixedCols = ['Basic + DA', 'HRA', 'Mobile', 'TA', 'Washing Allowance', 'Statutory_ Bonus'];
  const r1 = [null, 'Fixed_Gross', ...fixedCols.slice(1).map(() => null)];
  const r2 = ['Emp_Code', ...fixedCols];
  const r3 = [null, ...fixedCols.map(() => 'Value')];
  const r4 = [null, null, null, null, null, null, null];
  const r6 = [null, '*Create Componant', null, null, null, null, null];
  const rows = [r1, r2, r3, r4, new Array(7).fill(null), r6];
  for (const p of PLAN) {
    const s = salarySpecFor(p.code);
    rows.push([p.code, s.basic, s.hra, s.mobile, s.ta, s.wash, s.bonus]);
  }
  return [{ sheet: 'Salary Structure', data: rows }];
}

function attendanceSheetFor(codes) {
  const rows = [['employee_code', 'date', 'status', 'worked_minutes', 'ot_minutes']];
  codes.forEach((code, idx) => {
    const n = Number(String(code).replace(/\D/g, '')) || idx;
    for (let d = 1; d <= 31; d++) {
      const sunday = (d % 7) === 0;
      const lop = !sunday && ((n * 3 + d * 5) % 37 === 0); // sparse real LOP days (~0-2 per emp)
      rows.push([code, `2026-12-${String(d).padStart(2, '0')}`, lop ? 'ABSENT' : 'PRESENT', lop ? 0 : 480, (!lop && d % 9 === 0) ? 60 : 0]);
    }
  });
  return rows;
}

function tdsCsv() {
  const lines = ['Employee Code,Regime,Financial Year,Section 80C,Section 80D,Children Count,Declared Rent,HRA City'];
  for (const p of PLAN) {
    const s = salarySpecFor(p.code);
    const c80 = s.regime === 'OLD' ? (s.basic >= 100000 ? '150000' : '100000') : '';
    lines.push(`${p.code},${s.regime},2026-27,${c80},,,,`);
  }
  return lines.join('\n');
}

async function writeLocalFiles(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const empSheets = ['Truman', 'WC', 'MEE MEE', 'Pernod', 'Panzer', 'NAPS', 'NATS'].map(buildRowsFor);
  await writeXlsxFile(empSheets).toFile(path.join(dir, '1-Eligibility-Registers-Demo.xlsx'));
  await writeXlsxFile(salaryWorkbookSheets()).toFile(path.join(dir, '2-Salary-Structure-Demo.xlsx'));
  await writeXlsxFile([{ sheet: 'Attendance Rows', data: attendanceSheetFor(PLAN.map((p) => p.code)) }]).toFile(path.join(dir, '3-Attendance-December-2026-Demo.xlsx'));
  fs.writeFileSync(path.join(dir, '4-TDS-Declarations-Dec-2026-Demo.csv'), tdsCsv(), 'utf8');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ expectedCleanCodes: PLAN.map((p) => p.code), expectedCleanCount: PLAN.length, sparseCodes: ['SPARSE-01', 'SPARSE-02', 'SPARSE-03'] }, null, 2));
  return PLAN;
}

module.exports = { writeLocalFiles, buildRowsFor, salaryWorkbookSheets, attendanceSheetFor, tdsCsv, salarySpecFor, PLAN };

if (require.main === module) {
  const dir = process.argv[2] || 'C:/Users/ojaswa/Documents/Founder-Demo-Files';
  writeLocalFiles(dir).then((p) => console.log('WROTE_FILES to', dir, 'clean codes:', p.length));
}
