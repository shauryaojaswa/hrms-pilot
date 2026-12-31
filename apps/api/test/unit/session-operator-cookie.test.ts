import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SessionService } from '../../src/session/session.service.js';
import type { SessionStore } from '../../src/session/session.store.js';

const ORIGINAL_SECRET = process.env.SESSION_SECRET;
const SECRET = 'operator-cookie-unit-secret-0123456789abcdef';
const OP_ID = '11111111-2222-4333-8444-555555555555';

beforeAll(() => {
  process.env.SESSION_SECRET = SECRET;
});

afterAll(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = ORIGINAL_SECRET;
});

describe('operator bootstrap cookie', () => {
  it('round-trips signed claims and resolves only via operator cookie helpers', async () => {
    const store = { read: vi.fn() } as unknown as SessionStore;
    const svc = new SessionService(store);
    const exp = Date.now() + 60_000;
    const value = svc.signOperatorCookie(OP_ID, 'cognito-sub-abc', exp);

    const parsed = svc.resolveOperatorCookie(`hrms_session=unrelated; hrms_operator=${value}`);
    expect(parsed).not.toBeNull();
    expect(parsed!.operatorId).toBe(OP_ID);
    expect(parsed!.sub).toBe('cognito-sub-abc');
    expect(parsed!.expiresAt).toBe(exp);

    // An operator cookie is NEVER a TenantContext session.
    const asSession = await svc.resolveFromCookie(`hrms_operator=${value}`);
    expect(asSession).toBeNull();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('rejects tampered signatures, tampered payloads, expiry and garbage', () => {
    const svc = new SessionService({} as unknown as SessionStore);
    const exp = Date.now() + 60_000;
    const value = svc.signOperatorCookie(OP_ID, 'sub-1', exp);
    const [payload, sig] = value.split('.') as [string, string];

    // Signature is HEX (64 hex chars). Hex decoding is case-insensitive, so swapping
    // 'a' -> 'A' does NOT change the decoded byte. Swap '0' <-> '1' instead: always a
    // different valid hex digit and therefore a different decoded byte, every run.
    const flippedSig = `${sig[0] === '0' ? '1' : '0'}${sig.slice(1)}`;
    expect(flippedSig).not.toBe(sig);
    expect(Buffer.from(flippedSig, 'hex')).not.toEqual(Buffer.from(sig, 'hex'));
    const badSig = `${payload}.${flippedSig}`;
    expect(svc.resolveOperatorCookie(`hrms_operator=${badSig}`)).toBeNull();

    // Re-encode different payload with old signature -> signature check fails.
    const forgedPayload = Buffer.from(
      JSON.stringify({ o: OP_ID, s: 'attacker-sub', e: exp + 999_999 }),
      'utf8',
    ).toString('base64url');
    expect(svc.resolveOperatorCookie(`hrms_operator=${forgedPayload}.${sig}`)).toBeNull();

    // Expired even if legitimately signed.
    const expired = svc.signOperatorCookie(OP_ID, 'sub-1', Date.now() - 10);
    expect(svc.resolveOperatorCookie(`hrms_operator=${expired}`)).toBeNull();

    expect(svc.resolveOperatorCookie(undefined)).toBeNull();
    expect(svc.resolveOperatorCookie('hrms_operator=')).toBeNull();
    expect(svc.resolveOperatorCookie('hrms_operator=a.b.c')).toBeNull();
  });
});
