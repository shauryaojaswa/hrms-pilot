'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { roleLabel } from '@/components/layout/nav';
import {
  CLIENT_PRESET_DESCRIPTIONS,
  CLIENT_PRESET_LABELS,
  presetLabelForRoles,
} from '@/lib/client-presets';
import {
  createClientLogin,
  listClientLogins,
  resetClientLoginPassword,
  setClientLoginEnabled,
  type ClientPortalLoginItem,
  type ClientRolePreset,
  type CreatedClientLogin,
} from '@/lib/session.client';

const PORTAL_URL = 'https://hrlance.in/login';

const ROLE_PRESET_OPTIONS: Array<{ value: ClientRolePreset; label: string }> = [
  { value: 'HR_EDITOR', label: CLIENT_PRESET_LABELS.HR_EDITOR },
  { value: 'PAYROLL_PREPARER', label: CLIENT_PRESET_LABELS.PAYROLL_PREPARER },
  { value: 'COMPANY_OPERATOR', label: CLIENT_PRESET_LABELS.COMPANY_OPERATOR },
];

function presetLabel(value: string): string {
  return CLIENT_PRESET_LABELS[value as ClientRolePreset] ?? value;
}

function permissionsSummary(roles: string[]): string {
  const presetName = presetLabelForRoles(roles);
  if (presetName) return presetName;
  return roles.map(roleLabel).join(', ');
}

function randomIndex(max: number): number {
  const buf = new Uint32Array(1);
  window.crypto.getRandomValues(buf);
  return buf[0]! % max;
}

/** 16-char password guaranteed to contain upper, lower, digit and symbol. */
export function generateBrowserPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%';
  const all = `${upper}${lower}${digits}${symbols}`;
  const from = (set: string) => set[randomIndex(set.length)]!;
  const chars = [from(upper), from(lower), from(digits), from(symbols)];
  while (chars.length < 16) chars.push(from(all));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fall through to the textarea copy fallback
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
  } finally {
    document.body.removeChild(area);
  }
}

function CredentialsBox({
  heading,
  loginId,
  password,
  company,
  preset,
  copyText,
  copyKey,
  copiedKey,
  onCopy,
}: {
  heading: string;
  loginId: string;
  password: string;
  company: string;
  preset?: string;
  copyText: string;
  copyKey: string;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  return (
    <div
      role="status"
      className="rounded-lg border-2 border-[var(--success-border)] bg-[var(--success-bg)] p-3.5 text-[var(--text)]"
      data-testid="client-credentials-box"
    >
      <p className="text-sm font-semibold text-[var(--success-text)]">{heading}</p>
      <dl className="mt-2 space-y-1 text-xs sm:text-sm">
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-medium">Login ID:</dt>
          <dd className="break-all font-mono">{loginId}</dd>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-medium">Password:</dt>
          <dd className="break-all font-mono">{password}</dd>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-medium">Portal URL:</dt>
          <dd className="font-mono">{PORTAL_URL}</dd>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-medium">Company:</dt>
          <dd>{company}</dd>
        </div>
        {preset ? (
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-medium">Permissions:</dt>
            <dd>{preset}</dd>
          </div>
        ) : null}
      </dl>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="mt-3"
        onClick={() => onCopy(copyKey, copyText)}
      >
        {copiedKey === copyKey ? 'Copied!' : copyKey === 'create' ? 'Copy login details' : 'Copy password details'}
      </Button>
      <span className="sr-only" aria-live="polite">
        {copiedKey === copyKey ? `Copied credentials for ${copyKey}` : ''}
      </span>
    </div>
  );
}

export function ClientPortalLoginsPanel({
  tenantId,
  name,
  onClose,
}: {
  tenantId: string;
  name: string;
  onClose: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rolePreset, setRolePreset] = useState<ClientRolePreset>('PAYROLL_PREPARER');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedClientLogin | null>(null);

  const [items, setItems] = useState<ClientPortalLoginItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [resetForUserId, setResetForUserId] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetSaving, setResetSaving] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetResult, setResetResult] = useState<{ userId: string; email: string; password: string } | null>(null);

  const [statusBusyId, setStatusBusyId] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadLogins = useCallback(async () => {
    setListLoading(true);
    setListError(null);
    try {
      const body = await listClientLogins(tenantId);
      setItems(body.items ?? []);
    } catch (reason: unknown) {
      setListError(reason instanceof Error ? reason.message : 'The client logins could not be read.');
    } finally {
      setListLoading(false);
    }
  }, [tenantId]);

  useEffect(() => {
    void loadLogins();
  }, [loadLogins]);

  // Lock background scrolling while the modal is open; restore on close.
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  const handleCopy = (key: string, text: string) => {
    void copyToClipboard(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    });
  };

  const submitCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creating) return;
    setCreateError(null);
    setCreating(true);
    try {
      const result = await createClientLogin(tenantId, {
        email: email.trim(),
        password: password || undefined,
        rolePreset,
      });
      setCreated(result);
      // Never leave the typed password sitting in the form input afterwards.
      setPassword('');
      await loadLogins();
    } catch (reason: unknown) {
      setCreateError(reason instanceof Error ? reason.message : 'The client login could not be created.');
    } finally {
      setCreating(false);
    }
  };

  const saveResetPassword = async (item: ClientPortalLoginItem) => {
    if (resetSaving) return;
    setResetSaving(true);
    setResetError(null);
    try {
      const result = await resetClientLoginPassword(tenantId, {
        userId: item.userId,
        password: resetPassword || undefined,
      });
      setResetResult({
        userId: item.userId,
        email: item.email ?? '',
        password: result.password,
      });
      setResetPassword('');
      setResetForUserId(null);
    } catch (reason: unknown) {
      setResetError(reason instanceof Error ? reason.message : 'The password could not be reset.');
    } finally {
      setResetSaving(false);
    }
  };

  const toggleEnabled = async (item: ClientPortalLoginItem) => {
    if (statusBusyId) return;
    const nextEnabled = item.status !== 'ACTIVE';
    setStatusBusyId(item.userId);
    setStatusError(null);
    try {
      await setClientLoginEnabled(tenantId, { userId: item.userId, enabled: nextEnabled });
      await loadLogins();
    } catch (reason: unknown) {
      setStatusError(reason instanceof Error ? reason.message : 'The status could not be changed.');
    } finally {
      setStatusBusyId(null);
    }
  };

  const createdCopyText = created
    ? `Login ID: ${created.loginId}\nPassword: ${created.password}\nPortal URL: ${PORTAL_URL}\nCompany: ${created.tenantName || name}`
    : '';

  const resetCopyText = resetResult
    ? `Login ID: ${resetResult.email}\nPassword: ${resetResult.password}\nPortal URL: ${PORTAL_URL}\nCompany: ${name}`
    : '';

  return (
    <Modal
      open
      onClose={onClose}
      title="Client Portal Logins"
      size="xl"
      footer={
        <Button
          type="button"
          variant="secondary"
          onClick={onClose}
          aria-label={`Close client portal logins for ${name}`}
        >
          Close
        </Button>
      }
    >
      <div className="space-y-5">
        <p className="text-xs font-medium text-[var(--muted)]">
          {`${name} — logins that can only open this company`}
        </p>
        <p className="text-sm text-[var(--text)]">
          {`Create a login ID and password for this client's own portal at ${PORTAL_URL}. They will only see ${name} — never the master company list or other companies.`}
        </p>

        {createError ? <ErrorBanner message={createError} /> : null}
        {created ? (
          <CredentialsBox
            heading="Credentials to share (copy and send to client)"
            loginId={created.loginId}
            password={created.password}
            company={created.tenantName || name}
            preset={presetLabel(created.preset)}
            copyText={createdCopyText}
            copyKey="create"
            copiedKey={copiedKey}
            onCopy={handleCopy}
          />
        ) : null}

        <form onSubmit={submitCreate} className="space-y-3 rounded-lg border border-[var(--border)] p-3.5">
          <div>
            <label htmlFor="client-portal-email" className="label">
              Login ID (email)
            </label>
            <input
              id="client-portal-email"
              type="email"
              required
              maxLength={200}
              autoComplete="off"
              className="input"
              placeholder="client.accounts@company.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>

          <div>
            <label htmlFor="client-portal-password" className="label">
              Password (you set or generate — shared only with this client)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="client-portal-password"
                type="text"
                maxLength={256}
                autoComplete="off"
                spellCheck={false}
                className="input flex-1 font-mono"
                placeholder="Leave blank to auto-generate"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setPassword(generateBrowserPassword())}
              >
                Generate password
              </Button>
            </div>
            <p className="mt-1 text-xs text-[var(--muted)]">
              At least 12 characters with uppercase, lowercase, number and symbol. Shown in plain text so you can read and copy it for the client.
            </p>
          </div>

          <Select
            label="Permission level"
            value={rolePreset}
            options={ROLE_PRESET_OPTIONS}
            aria-describedby="client-preset-help"
            onChange={(event) => setRolePreset(event.target.value as ClientRolePreset)}
          />
          <p id="client-preset-help" className="-mt-2 text-xs text-[var(--muted)]">
            {CLIENT_PRESET_DESCRIPTIONS[rolePreset]}
          </p>

          <Button type="submit" loading={creating}>
            Create client login
          </Button>
        </form>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-[var(--text)]">Existing client logins for this company</h3>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={listLoading}
              onClick={() => void loadLogins()}
            >
              Refresh list
            </Button>
          </div>

          {statusError ? <ErrorBanner message={statusError} /> : null}
          {listError ? <ErrorBanner message={listError} onRetry={() => void loadLogins()} /> : null}
          {resetError && resetForUserId === null ? <ErrorBanner message={resetError} /> : null}

          {resetResult ? (
            <CredentialsBox
              heading={`New password for ${resetResult.email || 'client login'} (share securely)`}
              loginId={resetResult.email}
              password={resetResult.password}
              company={name}
              copyText={resetCopyText}
              copyKey={`reset-${resetResult.userId}`}
              copiedKey={copiedKey}
              onCopy={handleCopy}
            />
          ) : null}

          {listLoading && items.length === 0 ? (
            <p className="text-xs text-[var(--muted)]" role="status">Loading client logins…</p>
          ) : items.length === 0 ? (
            <p className="text-xs text-[var(--muted)]">No client logins created for this company yet.</p>
          ) : (
            <Table label={`Existing client logins for ${name}`} density="compact">
              <THead>
                <TR>
                  <TH>Login ID</TH>
                  <TH>Permissions</TH>
                  <TH>Status</TH>
                  <TH align="right">Actions</TH>
                </TR>
              </THead>
              <TBody>
                {items.map((item) => {
                  const isActive = item.status === 'ACTIVE';
                  const resetting = resetForUserId === item.userId;
                  return (
                    <Fragment key={item.userId}>
                      <TR>
                        <TD className="font-mono text-xs break-all">{item.email}</TD>
                        <TD className="text-xs">{permissionsSummary(item.roles)}</TD>
                        <TD>
                          <StatusBadge status={item.status} />
                        </TD>
                        <TD align="right">
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              aria-label={`Reset password for ${item.email ?? item.userId}`}
                              disabled={resetSaving}
                              onClick={() => {
                                setResetForUserId(resetting ? null : item.userId);
                                setResetPassword('');
                                setResetError(null);
                              }}
                            >
                              Reset password
                            </Button>
                            <Button
                              type="button"
                              variant={isActive ? 'ghost' : 'secondary'}
                              size="sm"
                              aria-label={`${isActive ? 'Disable' : 'Enable'} login ${item.email ?? item.userId}`}
                              loading={statusBusyId === item.userId}
                              disabled={statusBusyId !== null}
                              onClick={() => void toggleEnabled(item)}
                            >
                              {isActive ? 'Disable' : 'Enable'}
                            </Button>
                          </div>
                        </TD>
                      </TR>
                      {resetting ? (
                        <TR>
                          <TD colSpan={4}>
                            <div className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3">
                              {resetError ? (
                                <div className="mb-2">
                                  <ErrorBanner message={resetError} />
                                </div>
                              ) : null}
                              <label htmlFor={`reset-password-${item.userId}`} className="label">
                                New password for {item.email}
                              </label>
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  id={`reset-password-${item.userId}`}
                                  type="text"
                                  autoComplete="off"
                                  className="input flex-1 font-mono"
                                  placeholder="Min 12 chars (upper, lower, number, symbol) — blank auto-generates"
                                  value={resetPassword}
                                  onChange={(event) => setResetPassword(event.target.value)}
                                />
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => setResetPassword(generateBrowserPassword())}
                                >
                                  Generate password
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  loading={resetSaving}
                                  onClick={() => void saveResetPassword(item)}
                                >
                                  Save new password
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={resetSaving}
                                  onClick={() => {
                                    setResetForUserId(null);
                                    setResetPassword('');
                                    setResetError(null);
                                  }}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          </TD>
                        </TR>
                      ) : null}
                    </Fragment>
                  );
                })}
              </TBody>
            </Table>
          )}
        </div>
      </div>
    </Modal>
  );
}
