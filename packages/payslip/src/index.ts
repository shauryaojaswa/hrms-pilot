/**
 * @hrms/payslip — renders a PayrollResult as a payslip document.
 *
 *   const model = buildPayslipModel(input);
 *   const html  = renderPayslipHtml(model);
 *   const text  = renderPayslipText(model);
 *   const pdf   = await renderPayslipPdf(model);
 *
 * The model keeps money as integer paise; renderers format through @hrms/money
 * so Indian digit grouping is correct and no float ever reaches a payslip.
 *
 * The PDF may also be PROTECTED: `renderPayslipPdfEncrypted` writes the same
 * document with the PDF standard security handler around it, and
 * `readEncryptedPdfText` reads it back with the password.
 */
export type { PayslipInput, PayslipLine, PayslipModel } from './model.js';
export { buildPayslipModel } from './model.js';
export { escapeHtml, renderPayslipHtml } from './html.js';
export { formatIndianWords, renderPayslipText } from './text.js';
export {
  DEFAULT_PROTECTION_PERMISSIONS,
  payslipFileName,
  renderPayslipPdf,
  renderPayslipPdfEncrypted,
  renderProtectedPayslipPdf,
} from './pdf.js';
export type { PayslipProtection, ProtectedPayslipPdf } from './pdf.js';
export { extractPdfText, pdfText } from './pdf-text.js';
export {
  encryptedPdfOpens,
  ownerPasswordOpens,
  passwordOpens,
  readEncryptedPdfText,
  readSecurityDictionary,
} from './security.js';
export type { StandardSecurity } from './security.js';
