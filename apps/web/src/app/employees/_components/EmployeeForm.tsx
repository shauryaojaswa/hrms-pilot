'use client';

import { useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { errorMessage } from './errors';
import { GENDER_OPTIONS, STATUS_OPTIONS } from './options';
import type {
  Department,
  Designation,
  Employee,
  EmployeeFormValues,
  StatutoryFlags,
  WorkLocation,
} from './types';
import { Checkbox, TextArea } from './ui';
import { validateEmployeeForm } from './validation';

export interface EmployeeFormProps {
  mode: 'create' | 'edit';
  employeeId?: string;
  initial?: Employee | null;
  locations: WorkLocation[];
  departments: Department[];
  designations: Designation[];
  referenceError?: string | null;
  onSaved: (employee: Employee) => void;
  onCancel?: () => void;
}

function emptyValues(): EmployeeFormValues {
  return {
    employeeCode: '',
    email: '',
    fullName: '',
    dateOfBirth: '',
    gender: 'MALE',
    dateOfJoining: '',
    dateOfExit: '',
    noticePeriodDays: '',
    status: 'DRAFT',
    locationId: '',
    departmentId: '',
    designationId: '',
    pf: true,
    pfEps: true,
    pfWageBasis: 'CEILING',
    pfVpfRate: '',
    esi: true,
    ptExempt: false,
    ptExemptReason: '',
    lwfExempt: false,
    lwfSupervisory: false,
    gratuityEligible: true,
    yearsOfService: '',
    bonusDaysWorkedInYear: '',
  };
}

function fromEmployee(employee: Employee): EmployeeFormValues {
  const flags = employee.statutoryFlags ?? {};
  return {
    employeeCode: employee.employeeCode,
    fullName: employee.fullName,
    dateOfBirth: employee.dateOfBirth?.slice(0, 10) ?? '',
    gender: employee.gender,
    dateOfJoining: employee.dateOfJoining?.slice(0, 10) ?? '',
    dateOfExit: employee.dateOfExit?.slice(0, 10) ?? '',
    noticePeriodDays: employee.noticePeriodDays === undefined ? '' : String(employee.noticePeriodDays),
    status: employee.status,
    locationId: employee.locationId,
    departmentId: employee.departmentId ?? '',
    designationId: employee.designationId ?? '',
    pf: flags.pf ?? false,
    pfEps: flags.pfEps ?? false,
    pfWageBasis: flags.pfWageBasis ?? 'CEILING',
    pfVpfRate: flags.pfVpfRate ?? '',
    esi: flags.esi ?? false,
    ptExempt: flags.ptExempt ?? false,
    ptExemptReason: flags.ptExemptReason ?? '',
    lwfExempt: flags.lwfExempt ?? false,
    lwfSupervisory: flags.lwfSupervisory ?? false,
    gratuityEligible: flags.gratuityEligible ?? false,
    yearsOfService: flags.yearsOfService ?? '',
    bonusDaysWorkedInYear:
      flags.bonusDaysWorkedInYear === undefined ? '' : String(flags.bonusDaysWorkedInYear),
  };
}

function withCurrent(
  options: { value: string; label: string }[],
  currentId: string,
  fallbackLabel: string,
): { value: string; label: string }[] {
  if (!currentId || options.some((o) => o.value === currentId)) return options;
  return [...options, { value: currentId, label: `${fallbackLabel} (${currentId.slice(0, 8)}…)` }];
}

function toPayload(values: EmployeeFormValues) {
  const statutoryFlags: StatutoryFlags = {
    pf: values.pf,
    pfEps: values.pfEps,
    pfWageBasis: values.pfWageBasis,
    esi: values.esi,
    ptExempt: values.ptExempt,
    lwfExempt: values.lwfExempt,
    lwfSupervisory: values.lwfSupervisory,
    gratuityEligible: values.gratuityEligible,
  };
  if (values.pfVpfRate.trim()) statutoryFlags.pfVpfRate = values.pfVpfRate.trim();
  if (values.ptExempt && values.ptExemptReason.trim())
    statutoryFlags.ptExemptReason = values.ptExemptReason.trim();
  if (values.yearsOfService.trim()) statutoryFlags.yearsOfService = values.yearsOfService.trim();
  if (values.bonusDaysWorkedInYear.trim())
    statutoryFlags.bonusDaysWorkedInYear = Number(values.bonusDaysWorkedInYear);

  return {
    employeeCode: values.employeeCode.trim(),
    fullName: values.fullName.trim(),
    dateOfBirth: values.dateOfBirth,
    gender: values.gender,
    dateOfJoining: values.dateOfJoining,
    dateOfExit: values.dateOfExit || null,
    noticePeriodDays: values.noticePeriodDays.trim() === '' ? null : Number(values.noticePeriodDays.trim()),
    status: values.status,
    locationId: values.locationId,
    departmentId: values.departmentId || null,
    designationId: values.designationId || null,
    statutoryFlags,
  };
}

export function EmployeeForm({
  mode,
  employeeId,
  initial,
  locations,
  departments,
  designations,
  referenceError,
  onSaved,
  onCancel,
}: EmployeeFormProps) {
  const toast = useToast();
  const [values, setValues] = useState<EmployeeFormValues>(() =>
    initial ? fromEmployee(initial) : emptyValues(),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const update = <K extends keyof EmployeeFormValues>(key: K, value: EmployeeFormValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setServerError(null);
    const nextErrors = validateEmployeeForm(values);
    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      document.getElementById(firstError)?.focus();
      return;
    }

    setSaving(true);
    try {
      const payload = toPayload(values);
      const saved =
        mode === 'create'
          ? await api.post<Employee>('/v1/employees', payload)
          : await api.patch<Employee>(`/v1/employees/${employeeId}`, payload);
      toast.push(mode === 'create' ? 'Employee created' : 'Employee updated', 'success');
      onSaved(saved);
    } catch (error) {
      setServerError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const locationOptions = withCurrent(
    [{ value: '', label: 'Select a location…' }, ...locations.map((l) => ({ value: l.id, label: `${l.name} (${l.stateCode})` }))],
    values.locationId,
    'Current location',
  );
  const departmentOptions = withCurrent(
    [{ value: '', label: 'No department' }, ...departments.map((d) => ({ value: d.id, label: d.name }))],
    values.departmentId,
    'Current department',
  );
  const designationOptions = withCurrent(
    [{ value: '', label: 'No designation' }, ...designations.map((d) => ({ value: d.id, label: d.name }))],
    values.designationId,
    'Current designation',
  );

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {serverError && <ErrorBanner message={serverError} />}
      {referenceError && (
        <div className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-4 py-3 text-sm text-[var(--warning-text)]">
          {referenceError}
        </div>
      )}

      <Card title="Personal" subtitle="Identity and employment dates">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          <Field
            id="employeeCode"
            label="Employee code"
            value={values.employeeCode}
            onChange={(e) => update('employeeCode', e.target.value)}
            error={errors.employeeCode}
            placeholder="EMP-001"
            autoComplete="off"
          />
          <Field
            id="fullName"
            label="Full name"
            value={values.fullName}
            onChange={(e) => update('fullName', e.target.value)}
            error={errors.fullName}
            placeholder="Asha Sharma"
          />
          <Field
            id="dateOfBirth"
            label="Date of birth"
            type="date"
            max={new Date().toISOString().slice(0, 10)}
            value={values.dateOfBirth}
            onChange={(e) => update('dateOfBirth', e.target.value)}
            error={errors.dateOfBirth}
          />
          <Select
            id="gender"
            label="Gender"
            options={GENDER_OPTIONS.map((o) => ({ ...o }))}
            value={values.gender}
            onChange={(e) => update('gender', e.target.value as EmployeeFormValues['gender'])}
            error={errors.gender}
          />
          <Field
            id="dateOfJoining"
            label="Date of joining"
            type="date"
            value={values.dateOfJoining}
            onChange={(e) => update('dateOfJoining', e.target.value)}
            error={errors.dateOfJoining}
          />
          <Field
            id="dateOfExit"
            label="Date of exit"
            type="date"
            value={values.dateOfExit}
            onChange={(e) => update('dateOfExit', e.target.value)}
            error={errors.dateOfExit}
            hint="Leave blank while employed."
          />
          <Field
            id="noticePeriodDays"
            label="Notice period (days)"
            type="number"
            min={0}
            max={365}
            step={1}
            value={values.noticePeriodDays}
            onChange={(e) => update('noticePeriodDays', e.target.value)}
            error={errors.noticePeriodDays}
            hint="Contractual notice. Used as a reference at full-and-final settlement; notice pay is recorded on the run."
          />
          <Select
            id="status"
            label="Status"
            options={STATUS_OPTIONS.map((o) => ({ ...o }))}
            value={values.status}
            onChange={(e) => update('status', e.target.value as EmployeeFormValues['status'])}
            error={errors.status}
          />
        </div>
      </Card>

      <Card title="Work" subtitle="Where this employee sits">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          {locations.length > 0 ? (
            <Select
              id="locationId"
              label="Work location"
              options={locationOptions}
              value={values.locationId}
              onChange={(e) => update('locationId', e.target.value)}
              error={errors.locationId}
            />
          ) : (
            // A required reference that cannot be loaded is a reason to
            // block the field, not to accept a hand-typed uuid: a typo there
            // becomes bad master data that payroll then uses.
            <div className="mb-3">
              <Select
                id="locationId"
                label="Work location"
                options={[{ value: '', label: 'Reference list unavailable' }]}
                value=""
                disabled
                onChange={() => {}}
              />
              <Alert
                tone="warning"
                action={<Button size="sm" variant="secondary" onClick={() => window.location.reload()}>Retry</Button>}
              >
                The work-location list could not be loaded, so a location cannot be chosen safely.
                Retry, or ask an administrator to check the API.
              </Alert>
            </div>
          )}
          {departments.length > 0 ? (
            <Select
              id="departmentId"
              label="Department"
              options={departmentOptions}
              value={values.departmentId}
              onChange={(e) => update('departmentId', e.target.value)}
              error={errors.departmentId}
            />
          ) : (
            <Select
              id="departmentId"
              label="Department (optional)"
              options={[{ value: values.departmentId || '', label: values.departmentId ? 'Current department (list unavailable)' : 'Reference list unavailable' }]}
              value={values.departmentId}
              disabled={!values.departmentId}
              onChange={(e) => update('departmentId', e.target.value)}
            />
          )}
          {designations.length > 0 ? (
            <Select
              id="designationId"
              label="Designation"
              options={designationOptions}
              value={values.designationId}
              onChange={(e) => update('designationId', e.target.value)}
              error={errors.designationId}
            />
          ) : (
            <Select
              id="designationId"
              label="Designation (optional)"
              options={[{ value: values.designationId || '', label: values.designationId ? 'Current designation (list unavailable)' : 'Reference list unavailable' }]}
              value={values.designationId}
              disabled={!values.designationId}
              onChange={(e) => update('designationId', e.target.value)}
            />
          )}
        </div>
      </Card>

      <Card title="Statutory" subtitle="Drives PF, ESI, PT, LWF, gratuity and bonus">
        <div className="grid grid-cols-1 gap-x-4 gap-y-3 md:grid-cols-2">
          <div className="space-y-3">
            <Checkbox
              id="pf"
              label="Provident fund (PF)"
              hint="Employee + employer PF at the statutory rate."
              checked={values.pf}
              onChange={(e) => update('pf', e.target.checked)}
            />
            <Checkbox
              id="pfEps"
              label="EPS (pension share)"
              hint="8.33% of the employer share goes to the pension fund."
              checked={values.pfEps}
              onChange={(e) => update('pfEps', e.target.checked)}
            />
            <Select
              id="pfWageBasis"
              label="PF wage basis"
              options={[
                { value: 'CEILING', label: 'Ceiling (statutory ₹15,000)' },
                { value: 'ACTUAL', label: 'Actual PF wages' },
              ]}
              value={values.pfWageBasis}
              onChange={(e) => update('pfWageBasis', e.target.value as EmployeeFormValues['pfWageBasis'])}
            />
            <Field
              id="pfVpfRate"
              label="VPF rate"
              value={values.pfVpfRate}
              onChange={(e) => update('pfVpfRate', e.target.value)}
              error={errors.pfVpfRate}
              hint="Fraction of PF wage, e.g. 0.12 = 12%."
              placeholder="0.12"
            />
            <Checkbox
              id="esi"
              label="ESI"
              hint="Applies only while gross is within the ESI wage limit."
              checked={values.esi}
              onChange={(e) => update('esi', e.target.checked)}
            />
          </div>

          <div className="space-y-3">
            <Checkbox
              id="ptExempt"
              label="Professional tax exempt"
              checked={values.ptExempt}
              onChange={(e) => update('ptExempt', e.target.checked)}
            />
            {values.ptExempt && (
              <TextArea
                id="ptExemptReason"
                label="PT exemption reason"
                rows={2}
                value={values.ptExemptReason}
                onChange={(e) => update('ptExemptReason', e.target.value)}
                error={errors.ptExemptReason}
                hint="e.g. person with disability, or state has no PT."
              />
            )}
            <Checkbox
              id="lwfExempt"
              label="LWF exempt"
              hint="Labour welfare fund is not deducted."
              checked={values.lwfExempt}
              onChange={(e) => update('lwfExempt', e.target.checked)}
            />
            <Checkbox
              id="lwfSupervisory"
              label="LWF supervisory"
              hint="Supervisory category where the state has a separate rate."
              checked={values.lwfSupervisory}
              onChange={(e) => update('lwfSupervisory', e.target.checked)}
            />
            <Checkbox
              id="gratuityEligible"
              label="Gratuity eligible"
              hint="Normally after 5 years of continuous service."
              checked={values.gratuityEligible}
              onChange={(e) => update('gratuityEligible', e.target.checked)}
            />
            <Field
              id="yearsOfService"
              label="Years of service"
              value={values.yearsOfService}
              onChange={(e) => update('yearsOfService', e.target.value)}
              error={errors.yearsOfService}
              hint="Used for gratuity at exit."
              placeholder="4.5"
            />
            <Field
              id="bonusDaysWorkedInYear"
              label="Bonus days worked in year"
              inputMode="numeric"
              value={values.bonusDaysWorkedInYear}
              onChange={(e) => update('bonusDaysWorkedInYear', e.target.value)}
              error={errors.bonusDaysWorkedInYear}
              hint="Statutory bonus eligibility days, 0–366."
              placeholder="365"
            />
          </div>
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" loading={saving}>
          {mode === 'create' ? 'Create employee' : 'Save changes'}
        </Button>
        {onCancel && (
          <Button type="button" variant="secondary" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
