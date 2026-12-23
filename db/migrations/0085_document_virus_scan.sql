-- 0085_document_virus_scan.sql
--
-- Record HONESTLY whether an uploaded file was scanned for malware.
--
-- O6 asks for a virus-scan seam with a refusing default and says: never claim
-- a scan that did not happen. `virus_scan_status` is `NOT_SCANNED` by default
-- and for every row uploaded before this migration: nothing historical is
-- relabelled as clean.
--
-- EXPAND only: two nullable/defaulted columns, no data rewritten.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE employee_documents
  ADD COLUMN virus_scan_status text NOT NULL DEFAULT 'NOT_SCANNED'
  CHECK (virus_scan_status IN ('NOT_SCANNED', 'CLEAN', 'INFECTED')),
  ADD COLUMN virus_scan_engine text;

COMMENT ON COLUMN employee_documents.virus_scan_status IS
  'CLEAN only when a real scanner answered clean (clamd stream: OK). NOT_SCANNED when no scanner ran - the default. INFECTED is never stored on an uploaded row (an infected upload is refused before the bytes are stored).';
COMMENT ON COLUMN employee_documents.virus_scan_engine IS
  'The engine name that produced virus_scan_status (for example clamd), or none.';

RESET lock_timeout;
RESET statement_timeout;
