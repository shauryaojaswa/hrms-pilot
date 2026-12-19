'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { api, ApiError } from '@/lib/api';

interface AdminUser {
  userId: string;
  email: string | null;
  fullName: string;
  status: string;
  roles: string[];
  employeeId: string | null;
  entityId: string | null;
}

const FLAG_DESCRIPTIONS: Record<string, string> = {
  bank_payment: 'The bank has confirmed the file layout: a bank file may be sent. Off until a bank validates the format.',
  statutory_filing: 'The portal has confirmed the file layout: a statutory filing may be made.',
  rate_limits: 'Per-bucket overrides for the rate limiter (JSON map of bucket -> requests per minute).',
};

export default function AdminPage() {
  const toast = useToast();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [flags, setFlags] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ userId: '', email: '', fullName: '', roles: 'hr.view', employeeId: '', entityId: '' });
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const u = await api.get<AdminUser[]>('/v1/admin/users');
      setUsers(u);
      const f = await api.get<Record<string, unknown>>('/v1/admin/feature-flags');
      setFlags(f);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 403) {
        setForbidden(true);
      } else {
        setError(reason instanceof Error ? reason.message : 'Failed to load');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const bind = async () => {
    setSaving(true);
    try {
      await api.post('/v1/admin/users', {
        userId: form.userId.trim(),
        email: form.email.trim() || null,
        fullName: form.fullName.trim(),
        roles: form.roles.split(',').map((s) => s.trim()).filter(Boolean),
        employeeId: form.employeeId.trim() || null,
        entityId: form.entityId.trim() || null,
      });
      toast.push('User bound.', 'success');
      setOpen(false);
      setForm({ userId: '', email: '', fullName: '', roles: 'hr.view', employeeId: '', entityId: '' });
      await load();
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Bind failed', 'error');
    } finally {
      setSaving(false);
    }
  };

  const changeRole = async (u: AdminUser, roles: string) => {
    try {
      await api.patch(`/v1/admin/users/${u.userId}`, { roles: roles.split(',').map((s) => s.trim()).filter(Boolean) });
      toast.push('Role updated.', 'success');
      await load();
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Update failed', 'error');
    }
  };

  const toggleStatus = async (u: AdminUser) => {
    const next = u.status === 'DISABLED' ? 'ACTIVE' : 'DISABLED';
    try {
      await api.patch(`/v1/admin/users/${u.userId}`, { status: next });
      toast.push(next === 'DISABLED' ? 'User deactivated.' : 'User reactivated.', 'success');
      await load();
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Update failed', 'error');
    }
  };

  const toggleFlag = async (key: string, value: boolean) => {
    try {
      const next = await api.patch<Record<string, unknown>>('/v1/admin/feature-flags', { flags: { [key]: value } });
      setFlags(next);
      toast.push('Feature flag updated.', 'success');
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Update failed', 'error');
    }
  };

  if (forbidden) {
    return (
      <div>
        <h1 className="text-xl font-semibold">Tenant administration</h1>
        <p className="mt-2 text-sm text-red-600">You do not have permission to administer this tenant. (hr.write on an unrestricted account is required.)</p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-xl font-semibold">Tenant administration</h1>
      <p className="mt-1 text-sm text-[var(--muted)]">
        Bind an external identity (the identity provider creates the account; here you record the binding, the roles and the scope). A user with hr.write and no employee or entity scope is unrestricted - that is what a tenant administrator is in this product, which has no dedicated tenant-admin role.
      </p>

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={load} /></div> : null}

      <div className="mt-4 flex justify-end">
        <Button onClick={() => setOpen(true)}>Bind user</Button>
      </div>

      {loading ? (
        <div className="card space-y-3 p-5 mt-4">
          {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-5 w-full" />)}
        </div>
      ) : users.length === 0 ? (
        <div className="mt-4"><EmptyState title="No users bound" description="Bind the first user to start granting access." action={<Button onClick={() => setOpen(true)}>Bind user</Button>} /></div>
      ) : (
        <div className="card p-0 mt-4">
          <Table>
            <THead>
              <TR>
                <TH>User</TH>
                <TH>Email</TH>
                <TH>Roles</TH>
                <TH>Scope</TH>
                <TH>Status</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {users.map((u) => (
                <TR key={u.userId}>
                  <TD className="font-medium">{u.fullName}</TD>
                  <TD className="text-xs">{u.email || '—'}</TD>
                  <TD className="text-xs">{u.roles.join(', ') || '—'}</TD>
                  <TD className="text-xs">{u.employeeId ? `employee ${u.employeeId}` : u.entityId ? `entity ${u.entityId}` : 'unrestricted'}</TD>
                  <TD className="text-xs">
                    <span className={u.status === 'DISABLED' ? 'text-red-600 font-semibold' : 'text-green-600'}>{u.status}</span>
                  </TD>
                  <TD className="space-x-2">
                    <Button variant="secondary" size="sm" onClick={() => {
                      const r = window.prompt('New roles (comma separated)', u.roles.join(', '));
                      if (r !== null) void changeRole(u, r);
                    }}>Role</Button>
                    <Button variant="secondary" size="sm" onClick={() => void toggleStatus(u)}>
                      {u.status === 'DISABLED' ? 'Reactivate' : 'Deactivate'}
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      <div className="mt-8">
        <h2 className="text-lg font-semibold">Feature flags</h2>
        <p className="text-sm text-[var(--muted)]">Per-tenant switches. A flag nobody understands is a switch nobody dares to touch - each one is described below.</p>
        <div className="card p-0 mt-3">
          <Table>
            <THead>
              <TR><TH>Flag</TH><TH>Value</TH><TH>What it does</TH><TH /></TR>
            </THead>
            <TBody>
              {Object.keys({ ...FLAG_DESCRIPTIONS, ...flags }).map((key) => (
                <TR key={key}>
                  <TD className="font-medium">{key}</TD>
                  <TD className="text-xs">{String(flags[key] ?? false)}</TD>
                  <TD className="text-xs">{FLAG_DESCRIPTIONS[key] ?? 'Tenant-specific flag.'}</TD>
                  <TD>
                    {typeof flags[key] === 'boolean' || flags[key] === undefined ? (
                      <Button variant="secondary" size="sm" onClick={() => void toggleFlag(key, !(flags[key] === true))}>
                        {flags[key] === true ? 'Turn off' : 'Turn on'}
                      </Button>
                    ) : null}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title="Bind user"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void bind()} loading={saving}>Bind</Button>
          </>
        }>
        <Field label="User id (Cognito sub)" value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })} placeholder="uuid" />
        <Field label="Full name" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
        <Field label="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <Field label="Roles (comma separated)" value={form.roles} onChange={(e) => setForm({ ...form, roles: e.target.value })} />
        <Field label="Employee id (optional scope)" value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })} />
        <Field label="Entity id (optional scope)" value={form.entityId} onChange={(e) => setForm({ ...form, entityId: e.target.value })} />
      </Modal>
    </div>
  );
}
