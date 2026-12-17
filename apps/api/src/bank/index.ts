/**
 * Bank file builder registry.
 *
 * Every bank layout is a separate pure builder; this module only orders the
 * lines deterministically, dispatches on the requested format, and computes the
 * two cross-check values the bank and the operator use:
 *   • control total = exact sum of line amounts (paise)
 *   • file hash     = SHA-256 of the exact file bytes
 */
import {
  controlTotal,
  orderedLines,
  sha256Hex,
  type BankFileInput,
  type BankFormat,
  type BuiltBankFile,
} from './bank-types.js';
import { buildAxisFile } from './axis.js';
import { buildCsvFile } from './csv.js';
import { buildHdfcFile } from './hdfc.js';
import { buildIciciFile } from './icici.js';
import { buildSbiFile } from './sbi.js';

export * from './bank-types.js';
export { buildAxisFile } from './axis.js';
export { buildCsvFile } from './csv.js';
export { buildHdfcFile } from './hdfc.js';
export { buildIciciFile } from './icici.js';
export { buildSbiFile } from './sbi.js';

function assertNever(value: never): never {
  throw new Error(`unsupported bank format: ${String(value)}`);
}

export function buildBankFile(format: BankFormat, input: BankFileInput): BuiltBankFile {
  const lines = orderedLines(input.lines);
  const ordered: BankFileInput = { ...input, lines };

  let content: string;
  switch (format) {
    case 'HDFC':
      content = buildHdfcFile(ordered);
      break;
    case 'ICICI':
      content = buildIciciFile(ordered);
      break;
    case 'SBI':
      content = buildSbiFile(ordered);
      break;
    case 'AXIS':
      content = buildAxisFile(ordered);
      break;
    case 'CSV':
      content = buildCsvFile(ordered);
      break;
    default:
      return assertNever(format);
  }

  return {
    format,
    content,
    controlTotalPaisa: controlTotal(lines),
    lineCount: lines.length,
    fileHash: sha256Hex(content),
  };
}
