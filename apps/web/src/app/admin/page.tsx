'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Pagination } from '@/components/ui/Pagination';
import { RolePicker } from '@/components/ui/RolePicker';
import { SearchInput } from '@/components/ui/FilterBar';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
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

interface Employee { id: string; employeeCode: string; fullName: string; }
interface LegalEntity { id: string; name: string; }

const FLAG_DESCRIPTIONS: Record<string, string> = {
  bank_payment: 'The bank has confirmed the file layout: a bank file may be sent. Off until a bank validates the format.',
  statutory_filing: 'The portal has confirmed the file layout: a statutory filing may be made.',
  rate_limits: 'Per-bucket overrides for the rate limiter (JSON map of bucket -> requests per minute).',
};

const PAGE_SIZE = 20;

export default function AdminPage() {
  const toast = useToast();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [flags, setFlags] = useState<Record<string, unknown>>({});
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [entities, setEntities] = useState<LegalEntity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ userId: '', email: '', fullName: '', roles: ['hr.view'] as string[], employeeId: '', entityId: '' });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [editRoles, setEditRoles] = useState<string[]>([]);
  const [editSaving, setEditSaving] = useState(false);

  const [confirming, setConfirming] = useState<AdminUser | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [flagConfirm, setFlagConfirm] = useState<{ key: string; value: boolean } | null>(null);
  const [flagBusy, setFlagBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const [u, f] = await Promise.all([
        api.get<AdminUser[]>('/v1/admin/users'),
        api.get<Record<string, unknown>>('/v1/admin/feature-flags'),
      ]);
      setUsers(u);
      setFlags(f);
      // Scope pickers: names, not uuids. A failure here only means the
      // optional scope select is empty - it must not hide the user list.
      api.get<any>('/v1/employees?page=1&pageSize=200').then((r) => setEmployees(r?.items ?? [])).catch(() => setEmployees([]));
      api.get<any>('/v1/legal-entities').then((r) => setEntities(r?.items ?? r ?? [])).catch(() => setEntities([]));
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

  useEffect(() => { void load(); /* initial */ }, []);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return users;
    return users.filter((u) =>
      [u.fullName, u.email ?? '', u.roles.join(' '), u.employeeId ?? '', u.entityId ?? ''].some((value) =>
        value.toLowerCase().includes(needle),
      ),
    );
  }, [users, search]);

  const paged = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  useEffect(() => { setPage(1); }, [search]);

  const openBind = () => {
    setForm({ userId: '', email: '', fullName: '', roles: ['hr.view'], employeeId: '', entityId: '' });
    setFormError(null);
    setOpen(true);
  };

  const bind = async () => {
    if (!form.userId.trim() || !form.fullName.trim()) {
      setFormError('The user id from the identity provider and a full name are required.');
      return;
    }
    if (form.roles.length === 0) {
      setFormError('Choose at least one role.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      await api.post('/v1/admin/users', {
        userId: form.userId.trim(),
        email: form.email.trim() || null,
        fullName: form.fullName.trim(),
        roles: form.roles,
        employeeId: form.employeeId || null,
        entityId: form.entityId || null,
      });
      toast.push('User bound.', 'success');
      setOpen(false);
      await load();
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : 'Bind failed');
    } finally {
      setSaving(false);
    }
  };

  const saveRoles = async () => {
    if (!editing) return;
    setEditSaving(true);
    try {
      await api.patch(`/v1/admin/users/${editing.userId}`, { roles: editRoles });
      toast.push('Role updated.', 'success');
      setEditing(null);
      await load();
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Update failed', 'error');
    } finally {
      setEditSaving(false);
    }
  };

  const setStatus = async () => {
    if (!confirming) return;
    const next = confirming.status === 'DISABLED' ? 'ACTIVE' : 'DISABLED';
    setConfirmBusy(true);
    try {
      await api.patch(`/v1/admin/users/${confirming.userId}`, { status: next });
      toast.push(next === 'DISABLED' ? 'User deactivated.' : 'User reactivated.', 'success');
      setConfirming(null);
      await load();
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Update failed', 'error');
    } finally {
      setConfirmBusy(false);
    }
  };

  const setFlag = async () => {
    if (!flagConfirm) return;
    setFlagBusy(true);
    try {
      const next = await api.patch<Record<string, unknown>>('/v1/admin/feature-flags', { flags: { [flagConfirm.key]: flagConfirm.value } });
      setFlags(next);
      toast.push('Feature flag updated.', 'success');
      setFlagConfirm(null);
    } catch (reason) {
      toast.push(reason instanceof Error ? reason.message : 'Update failed', 'error');
    } finally {
      setFlagBusy(false);
    }
  };

  if (forbidden) {
    return (
      <div>
        <h1 className="text-xl font-semibold">Tenant administration</h1>
        <p className="mt-2 text-sm text-[var(--danger)]">
          You do not have permission to administer this tenant. This page needs hr.write on an
          unrestricted account. Ask a tenant administrator, or use the screens your role allows.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Tenant administration</h1>
        <p className="mt-1 text-sm text-[var(--muted)]">
          Bind an external identity (the identity provider creates the account; here you record the binding, the roles and the scope). A user with hr.write and no employee or entity scope is unrestricted - that is what a tenant administrator is in this product, which has no dedicated tenant-admin role.
        </p>
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}

      <div className="flex flex-wrap items-end justify-between gap-2">
        <SearchInput
          value={search}
          onChange={setSearch}
          label="Search users"
          placeholder="Name, email, role or scope"
          className="w-full sm:w-72"
        />
        <Button onClick={openBind}>Bind user</Button>
      </div>

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-5 w-full" />)}
        </div>
      ) : users.length === 0 ? (
        <EmptyState title="No users bound" description="Bind the first user to start granting access." />
      ) : filtered.length === 0 ? (
        <EmptyState title="No users match" description={`No user matches "${search}".`} action={<Button variant="secondary" size="sm" onClick={() => setSearch('')}>Clear search</Button>} />
      ) : (
        <>
          <Card flush>
            <Table>
              <THead>
                <TR>
                  <TH>User</TH>
                  <TH>Email</TH>
                  <TH>Roles</TH>
                  <TH>Scope</TH>
                  <TH>Status</TH>
                  <TH><span className="sr-only">Actions</span></TH>
                </TR>
              </THead>
              <TBody>
                {paged.map((u) => (
                  <TR key={u.userId}>
                    <TD className="font-medium">
                      {u.fullName}
                      <span className="block mono text-[10px] text-[var(--muted)]">{u.userId.slice(0, 8)}…</span>
                    </TD>
                    <TD className="text-xs">{u.email || '—'}</TD>
                    <TD className="text-xs">
                    <div className="flex flex-wrap gap-1">
                      {u.roles.length > 0 ? u.roles.map((role) => (
                        <span key={role} className="rounded-full border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 text-[11px]">{role}</span>
                      )) : <span className="text-[var(--muted)]">—</span>}
                    </div>
                  </TD>
                    <TD className="text-xs">
                      {u.employeeId
                        ? `employee ${employees.find((e) => e.id === u.employeeId)?.fullName ?? u.employeeId}`
                        : u.entityId
                          ? `entity ${entities.find((e) => e.id === u.entityId)?.name ?? u.entityId}`
                          : 'unrestricted'}
                    </TD>
                    <TD><StatusBadge status={u.status} /></TD>
                    <TD>
                      <div className="flex flex-wrap gap-2">
                        <Button variant="secondary" size="sm" onClick={() => { setEditing(u); setEditRoles(u.roles); }}>Role</Button>
                        <Button variant="secondary" size="sm" onClick={() => setConfirming(u)}>
                          {u.status === 'DISABLED' ? 'Reactivate' : 'Deactivate / revoke access'}
                        </Button>
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
          <Pagination page={page} pageSize={PAGE_SIZE} total={filtered.length} onPage={setPage} />
        </>
      )}

      <div>
        <h2 className="text-lg font-semibold">Feature flags</h2>
        <p className="text-sm text-[var(--muted)]">Per-tenant switches. A flag nobody understands is a switch nobody dares to touch - each one is described below, and a switch that changes the tenant asks first. Last-changed metadata is not provided by the API.</p>
        <Card flush className="mt-3">
          <Table>
            <THead>
              <TR><TH>Flag</TH><TH>Value</TH><TH>What it does</TH><TH><span className="sr-only">Actions</span></TH></TR>
            </THead>
            <TBody>
              {Object.keys({ ...FLAG_DESCRIPTIONS, ...flags }).map((key) => (
                <TR key={key}>
                  <TD className="font-medium">{key}</TD>
                  <TD className="text-xs">{String(flags[key] ?? false)}</TD>
                  <TD className="text-xs">{FLAG_DESCRIPTIONS[key] ?? 'Tenant-specific flag.'}</TD>
                  <TD>
                    {typeof flags[key] === 'boolean' || flags[key] === undefined ? (
                      <Button variant="secondary" size="sm" onClick={() => setFlagConfirm({ key, value: !(flags[key] === true) })}>
                        {flags[key] === true ? 'Turn off' : 'Turn on'}
                      </Button>
                    ) : null}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      </div>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Bind user"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void bind()} loading={saving}>Bind</Button>
          </>
        }
      >
        <Field label="User id (Cognito sub)" value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })} placeholder="uuid" />
        <Field label="Full name" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
        <Field label="Email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <RolePicker value={form.roles} onChange={(roles) => setForm({ ...form, roles })} />
        <Select
          label="Employee scope (optional)"
          value={form.employeeId}
          onChange={(e) => setForm({ ...form, employeeId: e.target.value })}
          options={[
            { value: '', label: 'No employee scope' },
            ...employees.map((e) => ({ value: e.id, label: `${e.fullName} (${e.employeeCode})` })),
          ]}
        />
        <Select
          label="Entity scope (optional)"
          value={form.entityId}
          onChange={(e) => setForm({ ...form, entityId: e.target.value })}
          options={[
            { value: '', label: 'No entity scope' },
            ...entities.map((e) => ({ value: e.id, label: e.name })),
          ]}
        />
        {formError ? <ErrorBanner message={formError} /> : null}
      </Modal>

      <Modal
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={`Roles for ${editing?.fullName ?? 'this user'}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
            <Button loading={editSaving} onClick={() => void saveRoles()}>Save roles</Button>
          </>
        }
      >
        <RolePicker value={editRoles} onChange={setEditRoles} />
      </Modal>

      <ConfirmDialog
        open={confirming !== null}
        title={confirming?.status === 'DISABLED' ? `Reactivate ${confirming?.fullName}?` : `Deactivate ${confirming?.fullName}?`}
        message={confirming?.status === 'DISABLED'
          ? 'The user can use the product again with the roles they already have.'
          : 'The user keeps their record but cannot use the product until an administrator reactivates them. This revokes product access (session access) and is the safe alternative to deleting access.'}
        confirmLabel={confirming?.status === 'DISABLED' ? 'Reactivate' : 'Deactivate'}
        loading={confirmBusy}
        onConfirm={() => void setStatus()}
        onCancel={() => setConfirming(null)}
      />

      <ConfirmDialog
        open={flagConfirm !== null}
        title={`${flagConfirm?.value ? 'Turn on' : 'Turn off'} ${flagConfirm?.key ?? ''}?`}
        message={`${FLAG_DESCRIPTIONS[flagConfirm?.key ?? ''] ?? 'This tenant-wide flag changes behaviour for everyone.'} It applies to the whole tenant immediately.`}
        confirmLabel={flagConfirm?.value ? 'Turn on' : 'Turn off'}
        loading={flagBusy}
        onConfirm={() => void setFlag()}
        onCancel={() => setFlagConfirm(null)}
      />
    </div>
  );
}
