-- 0066_invite_pending_auth.sql
-- The pending authorisation request may carry an invite.
--
-- WHY
--
-- The invite code must never travel in a URL: a URL is written to access
-- logs, referrers, browser history and chat apps, and a code in a URL is a
-- bearer credential that escapes every control the product puts around it.
--
-- So the employee types the code ONCE, into a form. The API validates it and
-- then attaches it - as a HASH - to the pending authorisation request that
-- the sign-in flow already keeps server side. The browser only ever holds
-- the random OAuth `state`; the code itself stays in this table, which the
-- state protects, exactly like the PKCE verifier.
--
-- The callback then finishes the redemption: the identity has come back from
-- Cognito, and the invite says which employee and which tenant this identity
-- is being bound to.
--
-- EXPAND
--
-- A nullable column, added without a default and without a rewrite: an
-- existing pending request simply has no invite, which is exactly what an
-- ordinary sign-in is.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE oauth_auth_requests
  ADD COLUMN invite_code_hash text;

RESET lock_timeout;
RESET statement_timeout;
