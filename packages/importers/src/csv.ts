// Minimal, dependency-free CSV parser. Handles quoted fields and CRLF.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;
  const input = text.replace(/^\uFEFF/, '');
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (atFieldStart && ch === '"') {
      inQuotes = true;
      atFieldStart = false;
      i++;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      atFieldStart = true;
      i++;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      atFieldStart = true;
      i++;
      continue;
    }
    if (ch === '\r') {
      i++;
      continue;
    }
    field += ch;
    atFieldStart = false;
    i++;
  }
  if (field !== '' || row.length > 0 || atFieldStart === false) {
    row.push(field);
    rows.push(row);
  }
  // drop trailing empty rows
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c.trim() === '')) rows.pop();
  return rows;
}

export function toObjects(rows: string[][]): { headers: string[]; records: Record<string, string>[] } {
  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0]!.map((h) => h.trim());
  const records = rows.slice(1).map((r) => {
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => {
      // Own data property keeps '__proto__' headers as data, never prototype mutation.
      Object.defineProperty(rec, h, {
        value: (r[idx] ?? '').trim(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    return rec;
  });
  return { headers, records };
}

export function col(rec: Record<string, string>, ...names: string[]): string {
  for (const n of names) {
    // case-insensitive
    const key = Object.keys(rec).find((k) => k.toLowerCase() === n.toLowerCase());
    if (key && rec[key] !== undefined && rec[key] !== '') return rec[key]!;
  }
  return '';
}

/**
 * The header that matched, not the value.
 *
 * A caller needs it to tell a rupee column from a paise one: the same field
 * can be spelled "Declared Rent" (rupees) or "hra_monthly_rent_paisa" (already
 * paise), and reading the second as if it were the first is a hundredfold
 * error.
 */
export function colKey(rec: Record<string, string>, ...names: string[]): string {
  for (const n of names) {
    const key = Object.keys(rec).find((k) => k.toLowerCase() === n.toLowerCase());
    if (key && rec[key] !== undefined && rec[key] !== '') return key;
  }
  return '';
}
