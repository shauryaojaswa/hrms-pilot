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
 */
export type { PayslipInput, PayslipLine, PayslipModel } from './model.js';
export { buildPayslipModel } from './model.js';
export { escapeHtml, renderPayslipHtml } from './html.js';
export { formatIndianWords, renderPayslipText } from './text.js';
export { payslipFileName, renderPayslipPdf } from './pdf.js';
