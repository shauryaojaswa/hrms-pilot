// Cloud-portable dynamic salary/TDS/attendance builder for actual committed codes.
const fs = require('fs');
const path = require('path');
const writeXlsxFile = (() => {
  const m = (() => { try { return require('write-excel-file/node'); } catch { return require('/tmp/qa-deps/node_modules/write-excel-file/node'); } })();
  return m.default || m;
})();
const OUT_DIR = process.env.QA_WORKDIR || path.join(process.cwd(), 'qa-work');
fs.mkdirSync(OUT_DIR, { recursive: true });

module.exports = async function buildForCreatedCodes(p, createdCodes) {
  const id = p.id.toLowerCase();
  const expectedBasic = {};
  const withFixed = p.id !== 'C3';
  const SH = p.id === 'C2' || p.id === 'C4'
    ? ['Update Emp code', 'Basic + DA', 'HRA', 'Mobile', 'TA', 'Washing Allowance', 'Statutory_ Bonus', 'Fixed Inhand']
    : ['Emp Code', 'Basic + DA', 'HRA', 'Mobile', 'TA', 'Washing Allowance', 'Statutory_ Bonus'].concat(withFixed ? ['Fixed Inhand'] : []);
  const srows = [SH];
  createdCodes.forEach((code, i) => {
    // Senior band every 4th person so projected YTD tax crosses slab thresholds; rest regular band
    const basic = i % 4 === 0 ? (120000 + ((i * 977) % 70000)) : (12000 + ((i * 677) % 25000));
    expectedBasic[code] = String(BigInt(Math.round(basic * 100)));
    const row = [code, Number(expectedBasic[code]) / 100, Number(expectedBasic[code]) * 0.5 / 100, 400, 600, 100, 0];
    if (withFixed) row.push(999999);
    srows.push(row);
  });
  const salFile = path.join(OUT_DIR, `${id}-sal-live.xlsx`);
  const salSheets = p.salSheetUi
    ? [{ sheet: 'Decoy Cover', data: [['Summary Cover Sheet — not salary rows'], ['Month', 'December 2026'], ['Rows', createdCodes.length]] }, { sheet: p.salSheetUi, data: srows }]
    : [{ sheet: 'Salary Register', data: srows }];
  fs.writeFileSync(salFile, await writeXlsxFile(salSheets).toBuffer());

  const tHead = 'Employee Code,Regime,Financial Year,Section 80C,Section 80D,Children Count,Declared Rent,HRA City';
  const tLines = [tHead];
  createdCodes.forEach((code, i) => {
    if (i % 2 === 0) tLines.push(`${code},NEW,2026-27,,,${i % 3},,`);
    else tLines.push(`${code},OLD,2026-27,150000,25000,${i % 3},15000,Mumbai`);
  });

  const head = ['employee_code', 'date', 'status', 'worked_minutes', 'ot_minutes'];
  const arows = [head];
  createdCodes.forEach((code, i) => {
    for (let d = 1; d <= 31; d++) {
      const abs = ((i * 5 + d * 7) % 31) === 0;
      arows.push([code, `2026-12-${String(d).padStart(2, '0')}`, abs ? 'ABSENT' : 'PRESENT', abs ? 0 : 480, (d === 10 && i % 2 === 0) ? 30 : 0]);
    }
  });
  const ghostRows = (p.id === 'C3' || p.id === 'C4') ? 2 : 0;
  for (let g = 0; g < ghostRows; g++) arows.push([`GHOST-UNKNOWN-${p.id}-${g}`, '2026-12-05', 'PRESENT', 480, 0]);
  const attFile = path.join(OUT_DIR, `${id}-att-live.xlsx`);
  fs.writeFileSync(attFile, await writeXlsxFile([
    { sheet: 'Attendance Rows', data: arows },
    { sheet: 'Attendance Summary (Reference)', data: [['Summary Reference — not uploaded rows']] },
  ]).toBuffer());

  return { salFile, tdsCsv: tLines.join('\n'), attFile, expectedBasic, expectedCodes: [...createdCodes] };
};
