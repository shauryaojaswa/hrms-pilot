/**
 * THE EMPLOYEE ACCOUNT, AS THE ADMINISTRATOR SEES IT.
 *
 * The administrator has to be able to answer three questions about a person
 * who cannot sign in:
 *
 *   1. is this employee linked to an account at all?
 *   2. has an invite been sent, and is it still usable?
 *   3. what happens if they redeem it - which employee do they become?
 *
 * The answer to (3) is the whole point of the invite: it names ONE employee,
 * and the redeemer never chooses. So the state below says which employee the
 * invite binds, every time, and never says "any employee".
 *
 * A plain module with no React in it, so the rules can be pinned by a test
 * without a browser.
 */

export interface InviteView {
  id: string;
  employeeId: string;
  status: 'PENDING' | 'REDEEMED' | 'REVOKED' | string;
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedBy: string | null;
  revokedAt: string | null;
}

export interface EmployeeAccountView {
  employeeId: string;
  boundUserId: string | null;
  boundEmail: string | null;
  boundAt: string | null;
  invites: InviteView[];
  outstanding: number;
}

/** The states an invite can be in, and what each one means here. */
export type InviteState = 'REDEEMED' | 'EXPIRED' | 'REVOKED' | 'PENDING';

/**
 * The state of one invite.
 *
 * An expired invite is not the same as a revoked one and not the same as a
 * used one: an expired one simply ran out, a revoked one was withdrawn by
 * an administrator, and a used one was redeemed. The screen says which.
 */
export function inviteState(invite: InviteView, now: Date = new Date()): InviteState {
  if (invite.status === 'REDEEMED') return 'REDEEMED';
  if (invite.status === 'REVOKED') return 'REVOKED';
  if (new Date(invite.expiresAt).getTime() <= now.getTime()) return 'EXPIRED';
  return 'PENDING';
}

/** The line the administrator reads for one invite. */
export function inviteStateLine(invite: InviteView, now: Date = new Date()): string {
  switch (inviteState(invite, now)) {
    case 'REDEEMED':
      return `Redeemed${invite.redeemedAt ? ` on ${invite.redeemedAt}` : ''} - the account is linked to this employee record.`;
    case 'REVOKED':
      return `Revoked${invite.revokedAt ? ` on ${invite.revokedAt}` : ''} - this code will not work.`;
    case 'EXPIRED':
      return `Expired on ${invite.expiresAt} - this code will not work. Issue a new one.`;
    default:
      return `Outstanding until ${invite.expiresAt} - one use, and it binds this employee record only.`;
  }
}

/**
 * The line for the account itself.
 *
 * It says plainly that the binding is to THIS employee, because that is
 * what the redeemer's account becomes.
 */
export function accountStateLine(account: EmployeeAccountView | null | undefined): string {
  if (!account) return 'No account information.';
  if (account.boundUserId) {
    return (
      `Linked to an account (${account.boundEmail ?? account.boundUserId}` +
      `${account.boundAt ? `, since ${account.boundAt}` : ''}). ` +
      'That account acts on this employee record only.'
    );
  }
  if (account.outstanding > 0) {
    return (
      `No account yet. ${account.outstanding} invite code${account.outstanding === 1 ? '' : 's'} ` +
      'outstanding - send one, or ask for the employee to sign up and redeem it.'
    );
  }
  return 'No account yet, and no outstanding invite. Issue an invite code to let this employee sign in.';
}
