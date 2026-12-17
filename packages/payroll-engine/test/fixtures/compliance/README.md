# Compliance fixtures

These files are **our own reconstructions** of the official layouts documented in
`docs/compliance/FILE-FORMAT-VALIDATION.md`. They are NOT copied from any
third-party source and are not authoritative.

Before any real filing, re-check every fixture against the official source
(portal template / bank relationship manager) — layouts change. Confidence for
each is recorded in the validation report.

File list:
- `ecr_official_layout.txt` — EPFO ECR (11 fields, `#~#`, no header/trailer).
- `esi_mc_official_layout.tsv` — ESIC MC (6 columns; real file must be `.xls`).
- `icici_bulk_layout.csv` — ICICI bulk transfer CSV columns per spec snippet.
- `form138_feed_note.txt` — note on Form 138 fixed-width requirement.