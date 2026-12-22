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
  WEEKDAY_NAMES,
  errorMessage,
  validateNonNegativeInteger,
  validateRequired,
  type Shift,
  type WorkLocation,
} from '../_components/reference';

const PATH = '/v1/shifts';

interface FormState {
  locationId: string;
  name: string;
  startTime: string;
  endTime: string;
  crossesMidnight: boolean;
  breakMinutes: string;
  graceMinutes: string;
  halfDayMinutes: string;
  fullDayMinutes: string;
  otAfterMinutes: string;
  otEnabled: boolean;
  weeklyOffs: number[];
}

const BLANK: FormState = {
  locationId: '',
  name: '',
  startTime: '09:00',
  endTime: '18:00',
  crossesMidnight: false,
  breakMinutes: '60',
  graceMinutes: '10',
  halfDayMinutes: '240',
  fullDayMinutes: '480',
  otAfterMinutes: '480',
  otEnabled: false,
  weeklyOffs: [0],
};

const time = (value?: string | null) => (value ? value.slice(0, 5) : '');
const integer = (value: string) => (value.trim() === '' ? 0 : Number(value));

export default function ShiftsPage() {
  const toast = useToast();
  const { items, loading, error, reload } = useReferenceList<Shift>(PATH);
  const locations = useReferenceList<WorkLocation>('/v1/work-locations');

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Shift | null>(null);
  const [form, setForm] = useState<FormState>(BLANK);
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [saving, setSaving] = useState(false);

  const locationName = (id?: string | null) =>
    id ? locations.items.find((location) => location.id === id)?.name ?? id : 'All locations';

  const openCreate = () => {
    setEditing(null);
    setForm(BLANK);
    setErrors({});
    setOpen(true);
  };

  const openEdit = (shift: Shift) => {
    setEditing(shift);
    setForm({
      locationId: shift.locationId ?? '',
      name: shift.name ?? '',
      startTime: time(shift.startTime) || '09:00',
      endTime: time(shift.endTime) || '18:00',
      crossesMidnight: Boolean(shift.crossesMidnight),
      breakMinutes: String(shift.breakMinutes ?? 0),
      graceMinutes: String(shift.graceMinutes ?? 0),
      halfDayMinutes: String(shift.halfDayMinutes ?? 0),
      fullDayMinutes: String(shift.fullDayMinutes ?? 0),
      otAfterMinutes: String(shift.otAfterMinutes ?? 0),
      otEnabled: Boolean(shift.otEnabled),
      weeklyOffs: Array.isArray(shift.weeklyOffs) ? shift.weeklyOffs : [],
    });
    setErrors({});
    setOpen(true);
  };

  const save = async () => {
    const next: Partial<Record<keyof FormState, string>> = {};
    const nameError = validateRequired(form.name, 'Name');
    if (nameError) next.name = nameError;
    if (!form.startTime) next.startTime = 'Start time is required.';
    if (!form.endTime) next.endTime = 'End time is required.';
    const halfError = validateNonNegativeInteger(form.halfDayMinutes, 'Half-day minutes');
    if (halfError) next.halfDayMinutes = halfError;
    const fullError = validateNonNegativeInteger(form.fullDayMinutes, 'Full-day minutes');
    if (fullError) next.fullDayMinutes = fullError;
    if (!fullError && integer(form.fullDayMinutes) === 0) next.fullDayMinutes = 'Full-day minutes must be greater than 0.';
    if (!halfError && !fullError && integer(form.halfDayMinutes) > integer(form.fullDayMinutes)) {
      next.halfDayMinutes = 'Half-day minutes cannot exceed full-day minutes.';
    }
    const breakError = validateNonNegativeInteger(form.breakMinutes || '0', 'Break minutes');
    if (breakError) next.breakMinutes = breakError;
    const graceError = validateNonNegativeInteger(form.graceMinutes || '0', 'Grace minutes');
    if (graceError) next.graceMinutes = graceError;
    const otError = validateNonNegativeInteger(form.otAfterMinutes || '0', 'OT after minutes');
    if (otError) next.otAfterMinutes = otError;
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const body = {
      locationId: form.locationId || null,
      name: form.name.trim(),
      startTime: form.startTime,
      endTime: form.endTime,
      crossesMidnight: form.crossesMidnight,
      breakMinutes: integer(form.breakMinutes),
      graceMinutes: integer(form.graceMinutes),
      halfDayMinutes: integer(form.halfDayMinutes),
      fullDayMinutes: integer(form.fullDayMinutes),
      otAfterMinutes: integer(form.otAfterMinutes),
      otEnabled: form.otEnabled,
      weeklyOffs: [...form.weeklyOffs].sort((a, b) => a - b),
    };

    setSaving(true);
    try {
      if (editing) await api.patch<Shift>(`${PATH}/${editing.id}`, body);
      else await api.post<Shift>(PATH, body);
      toast.push(editing ? 'Shift updated.' : 'Shift created.', 'success');
      setOpen(false);
      reload();
    } catch (reason: unknown) {
      toast.push(errorMessage(reason), 'error');
    } finally {
      setSaving(false);
    }
  };

  const nightHint =
    form.startTime && form.endTime && form.endTime < form.startTime && !form.crossesMidnight;

  return (
    <div>
      <PageHeader
        className="mb-4"
        title="Shifts"
        description="Working hours that decide a present day, a half day and overtime when punches are turned into attendance."
        action={<Button onClick={openCreate}>New shift</Button>}
      />

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="No shifts yet"
          description="Define at least one shift before punches can be turned into day statuses."
          action={<Button onClick={openCreate}>New shift</Button>}
        />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Location</TH>
                <TH>Hours</TH>
                <TH>Break / grace</TH>
                <TH>Half / full day</TH>
                <TH>OT</TH>
                <TH>Weekly offs</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {items.map((shift) => (
                <TR key={shift.id}>
                  <TD className="font-medium">{shift.name}</TD>
                  <TD className="text-xs">{locationName(shift.locationId)}</TD>
                  <TD className="tabular-nums text-xs">
                    {time(shift.startTime)}–{time(shift.endTime)}
                    {shift.crossesMidnight ? <span className="ml-1"><Badge tone="warning">+1 day</Badge></span> : null}
                  </TD>
                  <TD className="tabular-nums text-xs">{shift.breakMinutes ?? 0}m / {shift.graceMinutes ?? 0}m</TD>
                  <TD className="tabular-nums text-xs">{shift.halfDayMinutes ?? 0}m / {shift.fullDayMinutes ?? 0}m</TD>
                  <TD className="text-xs">
                    {shift.otEnabled ? <Badge tone="success">Enabled</Badge> : <span className="text-[var(--muted)]">Off</span>}
                  </TD>
                  <TD className="text-xs">
                    {(shift.weeklyOffs ?? []).length > 0
                      ? (shift.weeklyOffs ?? []).map((day) => WEEKDAY_NAMES[day]?.slice(0, 3) ?? day).join(', ')
                      : '—'}
                  </TD>
                  <TD>
                    <Button variant="secondary" size="sm" onClick={() => openEdit(shift)}>Edit</Button>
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
        title={editing ? `Edit ${editing.name}` : 'New shift'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void save()} loading={saving}>Save</Button>
          </>
        }
      >
        <div className="max-h-[70vh] overflow-y-auto pr-1">
          {locations.error ? (
            <div className="mb-3"><ErrorBanner message={locations.error} onRetry={locations.reload} /></div>
          ) : null}
          <Field
            label="Name"
            value={form.name}
            error={errors.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            placeholder="General shift"
          />
          <Select
            label="Location (optional)"
            value={form.locationId}
            options={[
              { value: '', label: 'All locations' },
              ...locations.items.map((location) => ({ value: location.id, label: location.name })),
            ]}
            onChange={(event) => setForm({ ...form, locationId: event.target.value })}
          />
          <div className="grid-2">
            <Field
              label="Start time"
              type="time"
              value={form.startTime}
              error={errors.startTime}
              onChange={(event) => setForm({ ...form, startTime: event.target.value })}
            />
            <Field
              label="End time"
              type="time"
              value={form.endTime}
              error={errors.endTime}
              onChange={(event) => setForm({ ...form, endTime: event.target.value })}
            />
          </div>
          <label className="mb-3 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.crossesMidnight}
              onChange={(event) => setForm({ ...form, crossesMidnight: event.target.checked })}
            />
            Crosses midnight (night shift)
          </label>
          {nightHint ? (
            <p className="-mt-2 mb-3 text-xs text-[var(--warning)]">
              End time is before start time. Turn on “Crosses midnight” for a night shift.
            </p>
          ) : null}

          <div className="grid-2">
            <Field
              label="Break minutes"
              type="number"
              min={0}
              value={form.breakMinutes}
              error={errors.breakMinutes}
              onChange={(event) => setForm({ ...form, breakMinutes: event.target.value })}
            />
            <Field
              label="Grace minutes"
              type="number"
              min={0}
              value={form.graceMinutes}
              error={errors.graceMinutes}
              onChange={(event) => setForm({ ...form, graceMinutes: event.target.value })}
            />
            <Field
              label="Half-day minutes"
              type="number"
              min={0}
              value={form.halfDayMinutes}
              error={errors.halfDayMinutes}
              onChange={(event) => setForm({ ...form, halfDayMinutes: event.target.value })}
            />
            <Field
              label="Full-day minutes"
              type="number"
              min={1}
              value={form.fullDayMinutes}
              error={errors.fullDayMinutes}
              onChange={(event) => setForm({ ...form, fullDayMinutes: event.target.value })}
            />
            <Field
              label="OT after minutes"
              type="number"
              min={0}
              value={form.otAfterMinutes}
              error={errors.otAfterMinutes}
              onChange={(event) => setForm({ ...form, otAfterMinutes: event.target.value })}
            />
            <div className="mb-3 flex items-end pb-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.otEnabled}
                  onChange={(event) => setForm({ ...form, otEnabled: event.target.checked })}
                />
                Overtime enabled
              </label>
            </div>
          </div>

          <div className="mb-2">
            <span className="label">Weekly offs</span>
            <div className="flex flex-wrap gap-2">
              {WEEKDAY_NAMES.map((label, index) => {
                const checked = form.weeklyOffs.includes(index);
                return (
                  <label
                    key={label}
                    className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
                    style={{
                      borderColor: checked ? 'var(--accent)' : 'var(--border)',
                      background: checked ? 'var(--info-bg)' : 'var(--surface)',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          weeklyOffs: event.target.checked
                            ? [...form.weeklyOffs, index]
                            : form.weeklyOffs.filter((day) => day !== index),
                        })
                      }
                    />
                    {label.slice(0, 3)}
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}
