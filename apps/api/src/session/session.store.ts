/**
 * Server-side session storage.
 *
 * The browser holds an opaque session id in an HttpOnly cookie; the row
 * behind that id holds the tenant context. Two rules shape this design:
 *
 *   1. A session id IS the credential. Whoever presents the id is the user,
 *      so the app role may read exactly the row it names and nothing else.
 *      The database enforces that with row-level security: the SELECT policy
 *      is `session_id = app_current_session() AND tenant_id =
 *      app_current_tenant()`, and with no identity setting in the transaction
 *      every statement sees zero rows. A session row belongs to its tenant:
 *      it is visible, and deletable, only from inside that tenant's context.
 *      The one exception is the credential exchange — the sign-in flow
 *      resolves a session by its id before it knows any tenant — and it is a
 *      narrow function (`app_session_tenant`) that answers only "which
 *      tenant owns this id".
 *
 *   2. The store is in Postgres, not in process memory, because the API runs
 *      as more than one task behind the load balancer. An in-process store
 *      makes every second request after a login fail with a 401, and it
 *      loses every session on a deploy.
 *
 * The interface is kept separate from the Postgres implementation so the
 * service can be unit-tested without a database.
 */
import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

export interface SessionRow {
  id: string;
  tenantId: string;
  userId: string;
  roles: string[];
  createdAt: number;
  expiresAt: number;
}

/**
 * What a session carries: a tenant, a user and a role list.
 *
 * It does NOT carry a principal kind, and it cannot: a session names a
 * tenant and a user, and that is all. WHICH KIND of principal a request is
 * (a tenant user, or an employee acting on their own record) is decided per
 * request by the guard for that route, and the employee a self-service
 * request acts on is resolved from the membership, inside the tenant - never
 * from the session row and never from the request.
 */
export type SessionIdentity = Pick<TenantContext, 'tenantId' | 'userId' | 'roles'>;

/**
 * Raised when a session is requested for a company that is not ACTIVE
 * (CLOSED after Delete company, or SUSPENDED). Closing a company revokes its
 * live sessions; this is the second lock: even a fresh Cognito sign-in of a
 * former client login must never mint a session for a closed company, and an
 * existing session row is ignored by `read` as soon as the company is closed.
 */
export class TenantNotActiveError extends Error {
  readonly code = 'TENANT_NOT_ACTIVE';
  constructor(readonly tenantStatus: string) {
    super(`company is not active (${tenantStatus})`);
    this.name = 'TenantNotActiveError';
  }
}

/** Everything the session service needs from storage. */
export interface SessionStore {
  create(ctx: SessionIdentity, id: string, expiresAt: number): Promise<SessionRow>;
  read(id: string): Promise<SessionRow | null>;
  destroy(id: string): Promise<void>;
  /** Records a pending authorisation request; the state is single use. */
  putAuthRequest(
    state: string,
    codeVerifier: string,
    expiresAt: number,
    inviteCodeHash?: string | null,
  ): Promise<void>;
  /** Returns the verifier exactly once, or null when the state is unknown. */
  takeAuthRequest(state: string): Promise<string | null>;
  /**
   * Takes the request AND the invite it carries, exactly once.
   *
   * OPTIONAL on purpose: an in-memory store does not have to implement it,
   * and a sign-in that carries no invite simply gets no invite back. The
   * Postgres store implements it, and it is what lets an employee redeem an
   * invite without the code ever travelling in a URL.
   */
  takeAuthRequestDetail?(
    state: string,
  ): Promise<{ codeVerifier: string; inviteCodeHash: string | null } | null>;
}

/**
 * The injection token for the store. It is a symbol, not the interface: an
 * interface has no runtime value, so it cannot be a Nest injection token.
 */
export const SESSION_STORE = Symbol('SESSION_STORE');

interface SessionDbRow {
  session_id: string;
  tenant_id: string;
  user_id: string;
  roles: unknown;
  created_at: Date;
  expires_at: Date;
}

function toSessionRow(row: SessionDbRow): SessionRow {
  const roles = Array.isArray(row.roles) ? (row.roles as unknown[]).map(String) : [];
  return {
    id: row.session_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    roles,
    createdAt: row.created_at.getTime(),
    expiresAt: row.expires_at.getTime(),
  };
}

@Injectable()
export class PostgresSessionStore implements SessionStore {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async create(ctx: SessionIdentity, id: string, expiresAt: number): Promise<SessionRow> {
    // The INSERT policy requires the tenant in context, and the RETURNING
    // clause re-checks the SELECT policy, which requires the session id:
    // the caller has to be the identity it just created.
    const { rows } = await this.db.withTenantIdentity(ctx.tenantId, { sessionId: id }, async (client) => {
      // A closed (or suspended) company can never mint a session, whatever
      // identity provider token or invite the browser comes back with.
      const tenant = await client.query<{ status: string }>(
        `SELECT status FROM tenants WHERE id = $1`,
        [ctx.tenantId],
      );
      const status = tenant.rows[0]?.status;
      if (status !== 'ACTIVE') throw new TenantNotActiveError(status ?? 'MISSING');

      return client.query<SessionDbRow>(
        `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, to_timestamp($5::double precision / 1000))
         RETURNING session_id, tenant_id, user_id, roles, created_at, expires_at`,
        [id, ctx.tenantId, ctx.userId, JSON.stringify(ctx.roles ?? []), expiresAt],
      );
    });
    return toSessionRow(rows[0]!);
  }

  async read(id: string): Promise<SessionRow | null> {
    if (typeof id !== 'string' || id.length === 0) return null;
    // Which tenant owns this session id? At sign-in there is no tenant
    // context yet — the tenant IS what the session row says — so the
    // credential exchange goes through the one sanctioned function that
    // answers it. It answers that question and nothing else: no user, no
    // roles, no expiry.
    const tenantId = await this.sessionTenant(id);
    if (!tenantId) return null;
    // The ROW is then read inside that tenant's context, where the ordinary
    // policy — the session id AND the tenant — decides what is visible. The
    // context is set by the service that owns it (the tenant id is the
    // database's own answer, so it is a uuid and it is transaction-local).
    const { rows } = await this.db.withTenantIdentity(tenantId, { sessionId: id }, async (client) =>
      client.query<SessionDbRow>(
        `SELECT s.session_id, s.tenant_id, s.user_id, s.roles, s.created_at, s.expires_at
           FROM app_sessions s
           JOIN tenants t ON t.id = s.tenant_id
          WHERE s.session_id = $1
            AND s.expires_at > now()
            AND s.revoked_at IS NULL
            AND t.status = 'ACTIVE'`,
        [id],
      ),
    );
    const row = rows[0];
    return row ? toSessionRow(row) : null;
  }

  async destroy(id: string): Promise<void> {
    if (typeof id !== 'string' || id.length === 0) return;
    // The session is deleted inside its OWN tenant's context: the DELETE
    // policy checks the session id AND the tenant, so a session id presented
    // from an unrelated context deletes nothing at all.
    const tenantId = await this.sessionTenant(id);
    if (!tenantId) return;
    await this.db.withTenantIdentity(tenantId, { sessionId: id }, async (client) =>
      client.query(`DELETE FROM app_sessions WHERE session_id = $1`, [id]),
    );
  }

  /** The tenant that owns a session id — the sanctioned credential exchange. */
  private async sessionTenant(id: string): Promise<string | null> {
    const { rows } = await this.db.withIdentity({ sessionId: id }, (client) =>
      client.query<{ tenant_id: string | null }>(`SELECT app_session_tenant($1) AS tenant_id`, [id]),
    );
    return rows[0]?.tenant_id ?? null;
  }

  async putAuthRequest(
    state: string,
    codeVerifier: string,
    expiresAt: number,
    inviteCodeHash?: string | null,
  ): Promise<void> {
    await this.db.withIdentity({ oauthState: state }, async (client) =>
      client.query(
        `INSERT INTO oauth_auth_requests (state, code_verifier, expires_at, invite_code_hash)
         VALUES ($1, $2, to_timestamp($3::double precision / 1000), $4)
         ON CONFLICT (state) DO NOTHING`,
        [state, codeVerifier, expiresAt, inviteCodeHash ?? null],
      ),
    );
  }

  async takeAuthRequest(state: string): Promise<string | null> {
    const detail = await this.takeAuthRequestDetail(state);
    return detail?.codeVerifier ?? null;
  }

  /**
   * The request AND the invite it carries, taken exactly once.
   *
   * DELETE ... RETURNING is the single-use guarantee: two callbacks that race
   * for the same state cannot both get the verifier, and therefore only one
   * of them can redeem the invite.
   */
  async takeAuthRequestDetail(
    state: string,
  ): Promise<{ codeVerifier: string; inviteCodeHash: string | null } | null> {
    if (typeof state !== 'string' || state.length === 0) return null;
    const { rows } = await this.db.withIdentity({ oauthState: state }, async (client) =>
      client.query<{ code_verifier: string; invite_code_hash: string | null }>(
        `DELETE FROM oauth_auth_requests
          WHERE state = $1 AND expires_at > now()
          RETURNING code_verifier, invite_code_hash`,
        [state],
      ),
    );
    const row = rows[0];
    return row
      ? { codeVerifier: row.code_verifier, inviteCodeHash: row.invite_code_hash ?? null }
      : null;
  }
}
