/**
 * Verified clean-room payroll algorithm library (V2, integer paise + ppm).
 *
 * These modules are original TypeScript implementations derived from public
 * vendor documentation and Indian primary law (Gazette rules, EPFO/ESIC/ITD
 * publications). They are pure: no I/O, no clock, no floats, no Date-object
 * timezone dependence (civil calendar arithmetic lives in `civil.ts`).
 *
 * The existing engine (`compute.ts`, `period.ts`, `wages.ts`, `arrears.ts`)
 * integrates the relevant helpers; this barrel makes the full verified surface
 * importable for tests and future pack-gated call sites.
 */
export * from './rational.js';
export * from './civil.js';
export * from './proration.js';
export * from './pf.js';
export * from './ecr.js';
export * from './deduction-waterfall.js';
export * from './tds.js';
export * from './monthly-tds.js';
export * from './arrears-relief.js';
export * from './perquisites.js';
export * from './retirement.js';
export * from './gross-up.js';
export * from './compliance-dates.js';
export * from './wages-v2.js';
export * from './operational.js';
