# ZizkaDB - the agent decision trail

**Status:** integrated as a DEVELOPMENT TOOL (in use from 22 Dec 2026). Not a
product feature, and it never will be the payroll's record.

Upstream: <https://github.com/ZIZKA-AI-SL/ZizkaDB> (AGPL-3.0 core, MIT MCP
server) - a compliance database for AI agents. Every decision an agent takes
becomes an event with a `parent_id` (the event that caused it), a SHA-256
checksum and a link in that agent's hash chain, so `verify_chain` proves that
nothing was edited, removed or reordered.

## 1. What it is for here

Our product has two different trails and they must not be confused:

| Trail | What it records | Where it lives |
|---|---|---|
| **The payroll trail** (`audit_log`) | what a HUMAN did to payroll: approved, locked, released, changed a salary version | our Postgres 17, hash-chained per tenant, `GET /v1/audit/verify` |
| **The agent trail** (ZizkaDB) | what an AGENT decided, and what caused that decision | a separate, self-hosted ZizkaDB service |

The agent trail exists because the programme now runs with agents in the loop -
lanes that build screens, a gate lane that measures, and a main agent that
integrates and deploys. Their decisions are real decisions about a payroll
system that handles money, and "why did the agent change that screen?" should
have an answer that cannot be edited afterwards.

It is also the substrate the product's own assistant will need (Phase E: an
assistant over our own trace data only, never inventing a statutory
conclusion). ZizkaDB gives that assistant exactly what it lacks: causal
lineage, a verifiable chain, human-review records, a suspend switch, a change
register, and GDPR erasure that leaves a tombstone so the chain still verifies.

## 2. What it is NOT

- **It is not our system of record.** Money stays bigint paise in Postgres 17
  with row-level security, tenant-safe foreign keys and the maker-checker
  constraints. Nothing in an agent's decision store may become a second source
  of truth for a rupee.
- **It is not the tenant's audit trail.** The tenant's audit trail is ours,
  scoped by tenant, with the 8-year payroll retention floor. ZizkaDB's records
  are about agents, not about employees.
- **It is not a replacement for Postgres, Qdrant or Redis.** ZizkaDB is
  Postgres itself, with its own schema, in its own container.
- **It is not a hosted service we may use.** See §3.

## 3. The two constraints that decide everything

**Licence.** The ZizkaDB core and its SDKs are AGPL-3.0. AGPL is copyleft:
linking an AGPL library into a product we distribute puts that product under
AGPL. Our pilot is a commercial product for a client, so:

- We do **not** install `zizkadb-sdk` (npm/PyPI) in this repository. The
  integration is `tools/agent-trail.mjs`, which speaks their **REST API** over
  HTTP. A network call is not a link: the licence obligations do not reach
  our code.
- Their **MCP server is MIT** and is run as a tool, outside the repository
  (`uvx zizkadb-mcp`, or `pip install zizkadb-mcp`).
- We do not vendor, modify or redistribute their code. We run the published
  container image.

**Residency.** Our client's payroll data stays in India (ap-south-1, Mumbai) -
that is a promise we make to the client and to ourselves. ZizkaDB's managed
cloud is in the EU, so:

- The hosted service is **not an option** for anything that touches our data.
- Self-hosting is the only acceptable deployment: in our own AWS account, in
  ap-south-1, if and when an agent trail becomes a product feature.
- The development instance on a laptop is a development instance. Nothing in it
  is a record of anything the client owns.

## 4. Running it

One container, no clone (upstream's quickstart):

```bash
docker run -d --name zizkadb \
  -e ENV=development \
  -p 127.0.0.1:8000:8000 \
  -p 127.0.0.1:3101:3001 \
  -v zizkadb_data:/data \
  ghcr.io/zizka-ai-sl/zizkadb:latest
```

- API: `http://localhost:8000` (health: `/health`; Swagger: `/swagger`)
- Dashboard: `http://localhost:3101` (port 3101 here, because 3001 is our web
  app's port in development)
- Development key: `zizkadb_dev_local` (auto-injected on localhost)

## 5. Using it

**From the command line** (this repository's tool - REST only, no SDK):

```bash
# a decision
ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs log \
  --agent build-agent --event tool_call --data '{"tool":"deploy","tag":"v1-20261222-289984e"}'

# a decision caused by an earlier one (the parent link is the whole point)
ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs log \
  --agent build-agent --event decision --data '{"outcome":"ship"}' --parent <event_id>

# prove nothing was edited, removed or reordered
ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs verify

# why did this happen
ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs why <event_id>

# list an agent's events
ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs list
```

The tool refuses (exit 1) when `ZIZKADB_HOST` is unset: a trail that silently
does not exist is worse than no trail. It also redacts anything that looks like
a credential before it is written, because an access record keeps the access
fact and never the secret.

**From the assistant** (MCP): the `zizkadb` MCP server is configured in the
GLOBAL OpenCode config (not in this repository) and exposes `why`,
`verify_chain`, `get_report`, `log_check`, `log_review`, `get_oversight`,
`agent_status`, `get_accuracy`, `get_changes` and `export_subject` - so the
assistant can answer "why did the build agent change that screen?" from the
same trail the dashboard shows.

## 6. What happened on 22 Dec 2026 (the first use)

The trail was started while the UI programme was closing: the orphan-run
reconciliation, the two shells, the four lanes and the gates were recorded as
events with parent links (a decision caused by a gate finding, caused by a
lane), and the chain was verified with `verify_chain`. The chain head is worth
storing somewhere else - that is how a chain proves it was not rewritten - and
the pilot's own `audit_log` chain remains the record the client audits.

## 7. When it becomes a product feature

Not before all of these are true:

1. The product ships an AI feature that makes decisions (today the payroll
   engine is deterministic and no LLM is in the payroll path - and must not be
   until the assistant works over our own trace data only).
2. The trail runs in OUR account (ap-south-1), not on a laptop and not in the
   EU.
3. The trail is per-tenant, with the tenant's own retention and erasure
   (DPDP), and the payroll's audit trail stays the only tenant-facing record.
4. A human reviews the assistant's decisions and that review is recorded.

Until then this is a development tool, and it is labelled as one.
