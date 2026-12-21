/**
 * @hrms/letters — the offer letter.
 *
 * A sibling of @hrms/payslip, not a second document type inside it (design
 * §3.3). The model is the letter's CONTENT, the renderer is a deterministic
 * PDF, and the signature is a tamper-evident record that says in words what
 * it is and what it is not.
 */
export {
  canonicalJson,
  contentDigest,
  linesOfKind,
  paiseOf,
  sumLines,
  type LetterKind,
  type OfferLetterCompany,
  type OfferLetterContent,
  type OfferLetterEmployee,
  type OfferLetterLine,
  type OfferLetterSalary,
} from './model.js';
export {
  computeLetterSignature,
  letterSignature,
  verifyLetterSignature,
  LETTER_SIGNATURE_DISCLAIMER,
  LETTER_SIGNATURE_LABEL,
  LETTER_SIGNATURE_METHOD,
  type LetterSignature,
  type LetterSignatureInput,
} from './signature.js';
export { offerLetterFileName, renderOfferLetterPdf } from './pdf.js';
