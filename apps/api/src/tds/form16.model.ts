/**
 * THE TAX CERTIFICATE MODEL, HTML AND PDF.
 *
 * The certificate now lives in its own package, `@hrms/form16`, a sibling of
 * `@hrms/payslip` and `@hrms/letters` (one document type per package). This
 * file re-exports it so the API's existing imports keep their path.
 */
export * from '@hrms/form16';
