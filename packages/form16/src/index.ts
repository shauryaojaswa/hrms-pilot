/**
 * @hrms/form16 — the tax certificate (Form 16 / Form 130).
 *
 * A sibling of @hrms/payslip and @hrms/letters, not a second document type
 * inside either: the model is the certificate's CONTENT, the HTML renderer is
 * print-ready, and the PDF renderer is deterministic (pinned creation date,
 * uncompressed streams, embedded Noto font) so the same model produces the
 * same bytes.
 *
 * The certificate is a record, not a statutory filing: both renderings say
 * UNVERIFIED at the top and print a signature PLACEHOLDER that states in
 * words that it is not a digital signature.
 */
export type {
  Form16Claim,
  Form16Employee,
  Form16Employer,
  Form16FileFormat,
  Form16LedgerSource,
  Form16Model,
  Form16Quarter,
  Form16Signature,
} from './model.js';
export { form16FileName, renderForm16Html, safeFileName } from './model.js';
export { renderForm16Pdf } from './pdf.js';
