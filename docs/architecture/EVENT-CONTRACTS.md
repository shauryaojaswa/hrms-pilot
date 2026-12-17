# Event Contracts

All domain events flow through the transactional outbox (`outbox` table). Producer writes the event row in the **same transaction** as the state change; a relay delivers it. No dual-writes.

## Common envelope
See `events/common-envelope.schema.json`. Fields:
`event_id` (uuid), `event_type`, `schema_version` (int, starts at 1), `occurred_at` (RFC3339), `tenant_id` (uuid), `aggregate_type`, `aggregate_id`, `trace_id`, `causation_id` (uuid or null), `payload`.

The outbox row stores `tenant_id`, `topic (=event_type)`, `payload` (the full envelope). Relay sets `delivered_at`.

## Compatibility policy
- **Additive only within a major `schema_version`.** New optional fields, new enum values allowed. Removals/renames/type changes require `schema_version` bump.
- Consumers MUST ignore unknown fields and tolerate missing optional fields.
- Consumers MUST be idempotent on `event_id` (dedup store in consumer or rely on downstream unique keys).
- Replay rules: events may be replayed from outbox history; consumers must produce the same end state. Side-effecting consumers (notification send) must dedup by `notification_id`/`event_id`.
- Ordering: per-tenant, per-topic by `occurred_at` then `event_id`; global order not guaranteed. Consumers needing order (e.g., salary changes) must sort by `occurred_at`/`valid_from`, not arrival.
- Money fields: JSON strings matching `^-?[0-9]+$` (paise), never numbers.

## Event catalog
| event_type | aggregate | trigger |
|---|---|---|
| payroll.run.computed | payroll_run | run reaches COMPUTED |
| payroll.run.approved | payroll_run | approval |
| payroll.run.locked | payroll_run | lock |
| payslip.generated | payroll_statement | PDF artifact written |
| bank_file.generated | disbursement_batch | bank file persisted |
| statutory_export.generated | statutory_export | export persisted |
| attendance.punch.ingested | attendance_punch | punch row inserted |
| attendance.day.computed | attendance_day | day upserted |
| employee.salary.changed | employee_salary_version | salary version inserted |
| rule_pack.published | rule_pack | pack published |
| notification.requested | notification | any module requesting notification |

Schemas: `events/<event_type>.schema.json` (dots as in name).