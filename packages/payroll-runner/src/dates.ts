/**
 * Calendar dates are not instants.
 *
 * Postgres `DATE` columns are calendar dates. node-postgres parses them into
 * JavaScript `Date` objects, which render as "Tue Dec 31 2019 05:30:00
 * GMT+0530 (India Standard Time)" under the local time zone. Two failures
 * follow, and both have happened: string comparisons produce "0 days in
 * service", and writing the value back makes Postgres fail with
 * `time zone "gmt+0530" not recognized`.
 *
 * Every process that reads payroll data must call this once at start-up.
 */
import pg from 'pg';

export function configurePgDateParsers(): void {
  // DATE stays the 'YYYY-MM-DD' string Postgres sent.
  pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
  // Timestamps ARE instants: keep the driver's Date handling.
  pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => new Date(value));
}
