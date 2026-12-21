'use client';

import { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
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
import {
  cleanUpper,
  errorMessage,
  statutoryPreview,
  validateRequired,
  validateStateCode,
  type LegalEntity,
  type WorkLocation,
} from '../_components/reference';

const PATH = '/v1/work-locations';

interface FormState {
  entityId: string;
  name: string;
  stateCode: string;
  localBody: string;
}

const BLANK: FormState = { entityId: '', name: '', stateCode: '', localBody: '' };

export default function WorkLocationsPage() {
  const toast = useToast();
  const { items, loading, error, reload } = useReferenceList<WorkLocation>(PATH);
  const entities = useReferenceList<LegalEntity>('/v1/legal-entities');

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<WorkLocation | null>(null);
  const [form, setForm] = useState<FormState>(BLANK);
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [saving, setSaving] = useState(false);

  const entityName = (id: string) => entities.items.find((entity) => entity.id === id)?.name ?? id;
  const notes = statutoryPreview(form.stateCode, form.localBody);

  const openCreate = () => {
    setEditing(null);
    setForm({ ...BLANK, entityId: entities.items[0]?.id ?? '' });
    setErrors({});
    setOpen(true);
  };

  const openEdit = (location: WorkLocation) => {
    setEditing(location);
    setForm({
      entityId: location.entityId ?? '',
      name: location.name ?? '',
      stateCode: location.stateCode ?? '',
      localBody: location.localBody ?? '',
    });
    setErrors({});
    setOpen(true);
  };

  const save = async () => {
    const next: Partial<Record<keyof FormState, string>> = {};
    if (!form.entityId) next.entityId = 'Choose the legal entity this location belongs to.';
    const nameError = validateRequired(form.name, 'Name');
    if (nameError) next.name = nameError;
    const stateError = validateStateCode(form.stateCode);
    if (stateError) next.stateCode = stateError;
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const body = {
      entityId: form.entityId,
      name: form.name.trim(),
      stateCode: form.stateCode.trim().toUpperCase(),
      localBody: cleanUpper(form.localBody) ?? null,
    };

    setSaving(true);
    try {
      if (editing) await api.patch<WorkLocation>(`${PATH}/${editing.id}`, body);
      else await api.post<WorkLocation>(PATH, body);
      toast.push(editing ? 'Work location updated.' : 'Work location created.', 'success');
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
        title="Work locations"
        description="Offices and plants. The two-letter state code decides which PT and LWF rules payroll applies."
        action={<Button onClick={openCreate} disabled={entities.loading}>New work location</Button>}
      />

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No work locations yet"
          description="A location carries the state code, so it must exist before employees can be added."
          action={<Button onClick={openCreate} disabled={entities.loading}>New work location</Button>}
        />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Legal entity</TH>
                <TH>State</TH>
                <TH>Local body</TH>
                <TH>Statutory flags</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {items.map((location) => {
                const flags = Object.entries(location.statutory ?? {}).filter(([, value]) => value === true);
                return (
                  <TR key={location.id}>
                    <TD className="font-medium">{location.name}</TD>
                    <TD className="text-xs">{entityName(location.entityId)}</TD>
                    <TD><Badge tone="info">{location.stateCode}</Badge></TD>
                    <TD className="mono text-xs">{location.localBody || '—'}</TD>
                    <TD className="text-xs">
                      {flags.length > 0 ? flags.map(([key]) => <Badge key={key}>{key}</Badge>) : <span className="text-[var(--muted)]">—</span>}
                    </TD>
                    <TD>
                      <Button variant="secondary" size="sm" onClick={() => openEdit(location)}>Edit</Button>
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </div>
      )}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={editing ? `Edit ${editing.name}` : 'New work location'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void save()} loading={saving}>Save</Button>
          </>
        }
      >
        {entities.error ? (
          <div className="mb-3"><ErrorBanner message={entities.error} onRetry={entities.reload} /></div>
        ) : null}
        <Select
          label="Legal entity"
          value={form.entityId}
          error={errors.entityId}
          options={[
            { value: '', label: entities.loading ? 'Loading entities…' : 'Select legal entity…' },
            ...entities.items.map((entity) => ({ value: entity.id, label: entity.name })),
          ]}
          onChange={(event) => setForm({ ...form, entityId: event.target.value })}
        />
        <Field
          label="Name"
          value={form.name}
          error={errors.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
          placeholder="Chennai plant"
        />
        <div className="grid-2">
          <Field
            label="State code"
            value={form.stateCode}
            error={errors.stateCode}
            onChange={(event) => setForm({ ...form, stateCode: event.target.value.toUpperCase() })}
            placeholder="TN"
            maxLength={2}
            hint="Two letters the payroll engine knows: MH, KA, TN…"
          />
          <Field
            label="Local body (optional)"
            value={form.localBody}
            onChange={(event) => setForm({ ...form, localBody: event.target.value.toUpperCase() })}
            placeholder="GCC"
            maxLength={12}
            hint="GCC for Greater Chennai Corporation"
          />
        </div>

        {form.stateCode.trim().length === 2 ? (
          <div className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3 text-xs">
            <div className="mb-1 font-medium">Statutory rules that follow from this state</div>
            {notes.length > 0 ? (
              <ul className="list-disc space-y-1 pl-4">
                {notes.map((note) => <li key={note}>{note}</li>)}
              </ul>
            ) : (
              <p className="text-[var(--muted)]">
                No preview for this state yet. The payroll rule pack is still the source of truth.
              </p>
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
