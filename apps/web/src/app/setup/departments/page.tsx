'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { useReferenceList } from '../_components/hooks';
import { PageHeader } from '@/components/ui/PageHeader';
import { errorMessage, validateRequired, type Department } from '../_components/reference';

const PATH = '/v1/departments';

export default function DepartmentsPage() {
  const toast = useToast();
  const { items, loading, error, reload } = useReferenceList<Department>(PATH);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Department | null>(null);
  const [name, setName] = useState('');
  const [parentId, setParentId] = useState('');
  const [errors, setErrors] = useState<{ name?: string; parentId?: string }>({});
  const [saving, setSaving] = useState(false);

  const nameOf = (id?: string | null) =>
    id ? items.find((department) => department.id === id)?.name ?? id : null;

  const openCreate = () => {
    setEditing(null);
    setName('');
    setParentId('');
    setErrors({});
    setOpen(true);
  };

  const openEdit = (department: Department) => {
    setEditing(department);
    setName(department.name ?? '');
    setParentId(department.parentId ?? '');
    setErrors({});
    setOpen(true);
  };

  const save = async () => {
    const next: { name?: string; parentId?: string } = {};
    const nameError = validateRequired(name, 'Name');
    if (nameError) next.name = nameError;
    if (editing && parentId === editing.id) next.parentId = 'A department cannot be its own parent.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const body = { name: name.trim(), parentId: parentId || null };
    setSaving(true);
    try {
      if (editing) await api.patch<Department>(`${PATH}/${editing.id}`, body);
      else await api.post<Department>(PATH, body);
      toast.push(editing ? 'Department updated.' : 'Department created.', 'success');
      setOpen(false);
      reload();
    } catch (reason: unknown) {
      toast.push(errorMessage(reason), 'error');
    } finally {
      setSaving(false);
    }
  };

  const parentOptions = [
    { value: '', label: 'No parent (top level)' },
    ...items
      .filter((department) => department.id !== editing?.id)
      .map((department) => ({ value: department.id, label: department.name })),
  ];

  return (
    <div>
      <PageHeader
        className="mb-4"
        title="Departments"
        description="The org tree attached to employee records. A department can sit under another."
        action={<Button onClick={openCreate}>New department</Button>}
      />

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No departments yet"
          description="Departments are optional on an employee, but they make payroll and attendance reports readable."
          action={<Button onClick={openCreate}>New department</Button>}
        />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Parent</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {items.map((department) => (
                <TR key={department.id}>
                  <TD className="font-medium">{department.name}</TD>
                  <TD className="text-xs text-[var(--muted)]">{nameOf(department.parentId) ?? 'Top level'}</TD>
                  <TD>
                    <Button variant="secondary" size="sm" onClick={() => openEdit(department)}>Edit</Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={editing ? `Edit ${editing.name}` : 'New department'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void save()} loading={saving}>Save</Button>
          </>
        }
      >
        <Field
          label="Name"
          value={name}
          error={errors.name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Engineering"
        />
        <Select
          label="Parent department"
          value={parentId}
          error={errors.parentId}
          options={parentOptions}
          onChange={(event) => setParentId(event.target.value)}
        />
      </Modal>
    </div>
  );
}
