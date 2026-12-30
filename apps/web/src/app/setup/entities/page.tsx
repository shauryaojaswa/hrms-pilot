'use client';

import { useState } from 'react';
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
import {
  clean,
  cleanUpper,
  errorMessage,
  validateGstin,
  validatePan,
  validateTan,
  validateRequired,
  type LegalEntity,
} from '../_components/reference';

const PATH = '/v1/legal-entities';

interface FormState {
  name: string;
  addressText: string;
  gstin: string;
  pan: string;
  tan: string;
  pfCode: string;
  esiCode: string;
}

const BLANK: FormState = { name: '', addressText: '', gstin: '', pan: '', tan: '', pfCode: '', esiCode: '' };

export default function LegalEntitiesPage() {
  const toast = useToast();
  const { items, loading, error, reload } = useReferenceList<LegalEntity>(PATH);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<LegalEntity | null>(null);
  const [form, setForm] = useState<FormState>(BLANK);
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [saving, setSaving] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setForm(BLANK);
    setErrors({});
    setOpen(true);
  };

  const openEdit = (entity: LegalEntity) => {
    setEditing(entity);
    setForm({
      name: entity.name ?? '',
      addressText: (entity.addressLines ?? []).join('\n'),
      gstin: entity.gstin ?? '',
      pan: entity.pan ?? '',
      tan: entity.tan ?? '',
      pfCode: entity.pfCode ?? '',
      esiCode: entity.esiCode ?? '',
    });
    setErrors({});
    setOpen(true);
  };

  const save = async () => {
    const next: Partial<Record<keyof FormState, string>> = {};
    const nameError = validateRequired(form.name, 'Name');
    if (nameError) next.name = nameError;
    const gstinError = validateGstin(form.gstin);
    if (gstinError) next.gstin = gstinError;
    const panError = validatePan(form.pan);
    if (panError) next.pan = panError;
    const tanError = validateTan(form.tan);
    if (tanError) next.tan = tanError;
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const body = {
      name: form.name.trim(),
      addressLines: form.addressText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      gstin: cleanUpper(form.gstin) ?? null,
      pan: cleanUpper(form.pan) ?? null,
      tan: cleanUpper(form.tan) ?? null,
      pfCode: clean(form.pfCode) ?? null,
      esiCode: clean(form.esiCode) ?? null,
    };

    setSaving(true);
    try {
      // The frozen contract documents GET/POST; editing uses the conventional
      // PATCH on the same resource and reports a clear toast if it is absent.
      if (editing) await api.patch<LegalEntity>(`${PATH}/${editing.id}`, body);
      else await api.post<LegalEntity>(PATH, body);
      toast.push(editing ? 'Legal entity updated.' : 'Legal entity created.', 'success');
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
        title="Legal entities"
        description="The statutory employer behind every work location, PF code and ESI code."
        action={<Button onClick={openCreate}>New legal entity</Button>}
      />

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No legal entities yet"
          description="Create the employer entity first: locations, employees and statutory registrations hang off it."
          action={<Button onClick={openCreate}>New legal entity</Button>}
        />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>GSTIN</TH>
                <TH>PAN</TH>
                <TH>TAN</TH>
                <TH>PF code</TH>
                <TH>ESI code</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {items.map((entity) => (
                <TR key={entity.id}>
                  <TD className="font-medium">
                    {entity.name}
                    {entity.addressLines && entity.addressLines.length > 0 ? (
                      <div className="mt-0.5 max-w-xs text-xs font-normal text-[var(--muted)]">
                        {entity.addressLines.join(', ')}
                      </div>
                    ) : null}
                  </TD>
                  <TD className="mono text-xs">{entity.gstin || '—'}</TD>
                  <TD className="mono text-xs">{entity.pan || '—'}</TD>
                  <TD className="mono text-xs">{entity.tan || '—'}</TD>
                  <TD className="mono text-xs">{entity.pfCode || '—'}</TD>
                  <TD className="mono text-xs">{entity.esiCode || '—'}</TD>
                  <TD>
                    <Button variant="secondary" size="sm" onClick={() => openEdit(entity)}>Edit</Button>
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
        title={editing ? `Edit ${editing.name}` : 'New legal entity'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void save()} loading={saving}>Save</Button>
          </>
        }
      >
        <Field
          label="Name"
          value={form.name}
          error={errors.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
          placeholder="Acme Manufacturing Pvt Ltd"
        />
        <Field
          label="Address"
          hint="One address line per row. Used on offer letters and payslips; leave blank to clear."
        >
          <textarea
            className="input"
            rows={3}
            value={form.addressText}
            onChange={(event) => setForm({ ...form, addressText: event.target.value })}
            placeholder={'#42, 1st Main Road\nBengaluru, Karnataka 560001'}
          />
        </Field>
        <div className="grid-2">
          <Field
            label="GSTIN"
            value={form.gstin}
            error={errors.gstin}
            onChange={(event) => setForm({ ...form, gstin: event.target.value.toUpperCase() })}
            placeholder="27ABCDE1234F1Z5"
            maxLength={15}
          />
          <Field
            label="PAN"
            value={form.pan}
            error={errors.pan}
            onChange={(event) => setForm({ ...form, pan: event.target.value.toUpperCase() })}
            placeholder="ABCDE1234F"
            maxLength={10}
          />
          <Field
            label="TAN"
            value={form.tan}
            error={errors.tan}
            onChange={(event) => setForm({ ...form, tan: event.target.value.toUpperCase() })}
            placeholder="PNEA12345C"
            maxLength={10}
            hint="The employer's Tax Account Number, printed on the tax certificate (Form 16 / Form 130)."
          />
          <Field
            label="PF code"
            value={form.pfCode}
            onChange={(event) => setForm({ ...form, pfCode: event.target.value })}
            placeholder="MH/MUM/12345"
          />
          <Field
            label="ESI code"
            value={form.esiCode}
            onChange={(event) => setForm({ ...form, esiCode: event.target.value })}
            placeholder="31000000000000"
          />
        </div>
      </Modal>
    </div>
  );
}
