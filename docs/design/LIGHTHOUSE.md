# Lighthouse (mobile, throttled)

Base URL: http://localhost:3001
Generated: 2026-12-22T10:45:14.776Z

| Route | Performance | Accessibility | Best practices | CLS | Shell-route JS (bytes) |
|---|---:|---:|---:|---:|---:|
| / | 57 | 100 | 96 | 0.0414 | 144717 |
| /payroll | 57 | 100 | 96 | 0.0000 | 157512 |
| /self | 76 | 100 | 96 | 0.0000 | 158659 |

Budgets: performance >= 90, accessibility >= 95, best-practices >= 90, CLS < 0.02, shell-route JS <= 180000 bytes gzipped.

## Budget failures

- /: performance 57 < 90
- /: CLS 0.04135856516187005 >= 0.02
- /payroll: performance 57 < 90
- /self: performance 76 < 90
