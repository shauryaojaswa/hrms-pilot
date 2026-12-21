'use client';

import { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { useReferenceList } from '../_components/hooks';
import { PageHeader } from '@/components/ui/PageHeader';
import { errorMessage, validateRequired, type Designation } from '../_components/reference';

const PATH = '/v1/designations';

export default function DesignationsPage() {
  const toast = useToast();
  const { items, loading, error, reload } = useReferenceList<Designation>(PATH);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Designation | null>(null);
  const [name, setName] = useState('');
  const [isSupervisory, setIsSupervisory] = useState(false);
  const [isManagerial, setIsManagerial] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setIsSupervisory(false);
    setIsManagerial(false);
    setNameError(undefined);
    setOpen(true);
  };

  const openEdit = (designation: Designation) => {
    setEditing(designation);
    setName(designation.name ?? '');
    setIsSupervisory(Boolean(designation.isSupervisory));
    setIsManagerial(Boolean(designation.isManagerial));
    setNameError(undefined);
    setOpen(true);
  };

  const save = async () => {
    const nameProblem = validateRequired(name, 'Name');
    setNameError(nameProblem ?? undefined);
    if (nameProblem) return;

    const body = { name: name.trim(), isSupervisory, isManagerial };
    setSaving(true);
    try {
      if (editing) await api.patch<Designation>(`${PATH}/${editing.id}`, body);
      else await api.post<Designation>(PATH, body);
      toast.push(editing ? 'Designation updated.' : 'Designation created.', 'success');
      setOpen(false);
      reload();
    } catch (reason: unknown) {
      toast.push(errorMessage(reason), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <PageHeader
        className="mb-4"
        title="Designations"
        description="Job titles. The supervisory and managerial flags feed the LWF exclusion rules in several states."
        action={<Button onClick={openCreate}>New designation</Button>}
      />

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No designations yet"
          description="Add the job titles your employees hold."
          action={<Button onClick={openCreate}>New designation</Button>}
        />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Flags</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {items.map((designation) => (
                <TR key={designation.id}>
                  <TD className="font-medium">{designation.name}</TD>
                  <TD className="text-xs">
                    {designation.isSupervisory ? <Badge tone="info">Supervisory</Badge> : null}{' '}
                    {designation.isManagerial ? <Badge tone="warning">Managerial</Badge> : null}{' '}
                    {!designation.isSupervisory && !designation.isManagerial ? (
                      <span className="text-[var(--muted)]">—</span>
                    ) : null}
                  </TD>
                  <TD>
                    <Button variant="secondary" size="sm" onClick={() => openEdit(designation)}>Edit</Button>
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
        title={editing ? `Edit ${editing.name}` : 'New designation'}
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
          error={nameError}
          onChange={(event) => setName(event.target.value)}
          placeholder="Senior Engineer"
        />
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={isSupervisory} onChange={(event) => setIsSupervisory(event.target.checked)} />
            Supervisory
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={isManagerial} onChange={(event) => setIsManagerial(event.target.checked)} />
            Managerial
          </label>
          <p className="text-xs text-[var(--muted)]">
            Several states exclude managerial and supervisory staff from LWF (for example Maharashtra above
            ₹3,500/month, Tamil Nadu above ₹15,000/month).
          </p>
        </div>
      </Modal>
    </div>
  );
}
