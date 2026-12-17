/**
 * Server-side session storage.
 *
 * The browser holds an opaque session id in an HttpOnly cookie; the row
 * behind that id holds the tenant context. Two rules shape this design:
 *
 *   1. A session id IS the credential. Whoever presents the id is the user,
 *      so the app role may read exactly the row it names and nothing else.
 *      The database enforces that with row-level security: the SELECT policy
 *      is `session_id = app_current_session()`, and with no identity setting
 *      in the transaction every statement sees zero rows.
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

/** Everything the session service needs from storage. */
export interface SessionStore {
  create(ctx: TenantContext, id: string, expiresAt: number): Promise<SessionRow>;
  read(id: string): Promise<SessionRow | null>;
  destroy(id: string): Promise<void>;
  /** Records a pending authorisation request; the state is single use. */
  putAuthRequest(state: string, codeVerifier: string, expiresAt: number): Promise<void>;
  /** Returns the verifier exactly once, or null when the state is unknown. */
  takeAuthRequest(state: string): Promise<string | null>;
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

  async create(ctx: TenantContext, id: string, expiresAt: number): Promise<SessionRow> {
    // The INSERT policy requires the tenant in context, and the RETURNING
    // clause re-checks the SELECT policy, which requires the session id:
    // the caller has to be the identity it just created.
    const { rows } = await this.db.withTenantIdentity(
      ctx.tenantId,
      { sessionId: id },
      async (client) =>
        client.query<SessionDbRow>(
          `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
           VALUES ($1, $2, $3, $4::jsonb, to_timestamp($5::double precision / 1000))
           RETURNING session_id, tenant_id, user_id, roles, created_at, expires_at`,
          [id, ctx.tenantId, ctx.userId, JSON.stringify(ctx.roles ?? []), expiresAt],
        ),
    );
    return toSessionRow(rows[0]!);
  }

  async read(id: string): Promise<SessionRow | null> {
    if (typeof id !== 'string' || id.length === 0) return null;
    const { rows } = await this.db.withIdentity({ sessionId: id }, async (client) =>
      client.query<SessionDbRow>(
        `SELECT session_id, tenant_id, user_id, roles, created_at, expires_at
           FROM app_sessions
          WHERE session_id = $1
            AND expires_at > now()
            AND revoked_at IS NULL`,
        [id],
      ),
    );
    const row = rows[0];
    return row ? toSessionRow(row) : null;
  }

  async destroy(id: string): Promise<void> {
    if (typeof id !== 'string' || id.length === 0) return;
    await this.db.withIdentity({ sessionId: id }, async (client) =>
      client.query(`DELETE FROM app_sessions WHERE session_id = $1`, [id]),
    );
  }

  async putAuthRequest(state: string, codeVerifier: string, expiresAt: number): Promise<void> {
    await this.db.withIdentity({ oauthState: state }, async (client) =>
      client.query(
        `INSERT INTO oauth_auth_requests (state, code_verifier, expires_at)
         VALUES ($1, $2, to_timestamp($3::double precision / 1000))
         ON CONFLICT (state) DO NOTHING`,
        [state, codeVerifier, expiresAt],
      ),
    );
  }

  async takeAuthRequest(state: string): Promise<string | null> {
    if (typeof state !== 'string' || state.length === 0) return null;
    // DELETE ... RETURNING is the single-use guarantee: two callbacks that
    // race for the same state cannot both get the verifier.
    const { rows } = await this.db.withIdentity({ oauthState: state }, async (client) =>
      client.query<{ code_verifier: string }>(
        `DELETE FROM oauth_auth_requests
          WHERE state = $1 AND expires_at > now()
          RETURNING code_verifier`,
        [state],
      ),
    );
    return rows[0]?.code_verifier ?? null;
  }
}
