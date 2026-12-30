'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { useToast } from '@/hooks/useToast';
import { api, ApiError } from '@/lib/api';
import { CompanyFieldsForm } from './CompanyFields';
import { errorMessage } from './errors';
import { customDefinitions, initialCustomValues, isEmptyFieldValue, withDefaults } from './fields';
import { GENDER_OPTIONS, STATUS_OPTIONS } from './options';
import type {
  CustomFieldValue,
  CustomFieldValues,
  Department,
  Designation,
  Employee,
  EmployeeFormValues,
  FieldDefinition,
  StatutoryFlags,
  WorkLocation,
} from './types';
import { Checkbox, TextArea } from './ui';
import { customErrorKey, validateEmployeeForm } from './validation';
import { rupeesToPaise } from './money';

export interface EmployeeFormProps {
  mode: 'create' | 'edit';
  employeeId?: string;
  initial?: Employee | null;
  locations: WorkLocation[];
  departments: Department[];
  designations: Designation[];
  referenceError?: string | null;
  /** The company's field set, from GET /v1/employee-fields. */
  definitions?: FieldDefinition[];
  definitionsError?: string | null;
  onRetryDefinitions?: () => void;
  onSaved: (employee: Employee) => void;
  /** Open an employee that already holds the code a create collided with. */
  onOpenExisting?: (employeeId: string) => void;
  onCancel?: () => void;
}

function emptyValues(): EmployeeFormValues {
  return {
    employeeCode: '',
    fullName: '',
    email: '',
    mobile: '',
    dateOfBirth: '',
    // Not specified: a draft must not invent a gender, and a full save may
    // leave it out - the API accepts null and payroll does not require it.
    gender: '',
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
    customFields: {},
  };
}

function fromEmployee(employee: Employee): EmployeeFormValues {
  const flags = employee.statutoryFlags ?? {};
  return {
    employeeCode: employee.employeeCode,
    fullName: employee.fullName,
    email: employee.email ?? '',
    mobile: employee.mobile ?? '',
    dateOfBirth: employee.dateOfBirth?.slice(0, 10) ?? '',
    gender: employee.gender ?? '',
    dateOfJoining: employee.dateOfJoining?.slice(0, 10) ?? '',
    dateOfExit: employee.dateOfExit?.slice(0, 10) ?? '',
    noticePeriodDays: employee.noticePeriodDays === undefined ? '' : String(employee.noticePeriodDays),
    status: employee.status,
    locationId: employee.locationId ?? '',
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
    customFields: {},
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

function statutoryFlags(values: EmployeeFormValues): StatutoryFlags {
  const flags: StatutoryFlags = {
    pf: values.pf,
    pfEps: values.pfEps,
    pfWageBasis: values.pfWageBasis,
    esi: values.esi,
    ptExempt: values.ptExempt,
    lwfExempt: values.lwfExempt,
    lwfSupervisory: values.lwfSupervisory,
    gratuityEligible: values.gratuityEligible,
  };
  if (values.pfVpfRate.trim()) flags.pfVpfRate = values.pfVpfRate.trim();
  if (values.ptExempt && values.ptExemptReason.trim())
    flags.ptExemptReason = values.ptExemptReason.trim();
  if (values.yearsOfService.trim()) flags.yearsOfService = values.yearsOfService.trim();
  if (values.bonusDaysWorkedInYear.trim())
    flags.bonusDaysWorkedInYear = Number(values.bonusDaysWorkedInYear);
  return flags;
}

/**
 * The company's values, converted to what the API stores.
 *
 * A field that was filled is sent as its typed value (money as integer paise,
 * a number as a number). A field the employee HAD and the user cleared is sent
 * as `null` - the API reads that as a removal - so an edit can empty a field
 * without deleting the key by hand. A boolean is sent when it is true, when it
 * was true before (unchecking is a change), or when the company requires it
 * (the API refuses a required field with no value, and `false` is a value).
 */
function customFieldsPayload(
  definitions: FieldDefinition[],
  values: CustomFieldValues,
  initialValues: CustomFieldValues,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const definition of definitions) {
    if (!definition.active || definition.isSystem) continue;
    const key = definition.fieldKey;
    const value = values[key];
    const hadValue = !isEmptyFieldValue(initialValues[key]);
    if (definition.dataType === 'BOOLEAN') {
      if (value === true) out[key] = true;
      else if (hadValue) out[key] = false;
      else if (definition.requiredToSave) out[key] = false;
      continue;
    }
    if (isEmptyFieldValue(value)) {
      if (hadValue) out[key] = null;
      continue;
    }
    switch (definition.dataType) {
      case 'NUMBER':
        out[key] = Number(value);
        break;
      case 'MONEY': {
        const paise = rupeesToPaise(String(value));
        if (paise !== null) out[key] = paise;
        break;
      }
      default:
        out[key] = value;
    }
  }
  return out;
}

/**
 * The create/patch body.
 *
 * For a DRAFT, only what was filled is sent: an empty date is `null` (or left
 * out where the API does not accept null on a patch), never today's date, a
 * default gender or the first location. The API already lets a draft be a
 * name and a code; the form must not add anything to that.
 */
function toPayload(
  values: EmployeeFormValues,
  intent: 'save' | 'draft',
  customFields: Record<string, unknown>,
): Record<string, unknown> {
  const draft = intent === 'draft';
  const payload: Record<string, unknown> = {
    employeeCode: values.employeeCode.trim(),
    fullName: values.fullName.trim(),
    status: draft ? 'DRAFT' : values.status,
  };

  if (draft) {
    payload.dateOfBirth = values.dateOfBirth || null;
    payload.gender = values.gender || null;
    // A patch refuses a null joining date, so an empty one is simply left out.
    if (values.dateOfJoining) payload.dateOfJoining = values.dateOfJoining;
    if (values.dateOfExit) payload.dateOfExit = values.dateOfExit;
    if (values.noticePeriodDays.trim())
      payload.noticePeriodDays = Number(values.noticePeriodDays.trim());
    payload.locationId = values.locationId || null;
    if (values.departmentId) payload.departmentId = values.departmentId;
    if (values.designationId) payload.designationId = values.designationId;
  } else {
    payload.dateOfBirth = values.dateOfBirth;
    payload.gender = values.gender || null;
    payload.dateOfJoining = values.dateOfJoining;
    payload.dateOfExit = values.dateOfExit || null;
    payload.noticePeriodDays =
      values.noticePeriodDays.trim() === '' ? null : Number(values.noticePeriodDays.trim());
    payload.locationId = values.locationId;
    payload.departmentId = values.departmentId || null;
    payload.designationId = values.designationId || null;
    payload.statutoryFlags = statutoryFlags(values);
  }

  // Contact details are typed columns on the employee (not custom fields).
  // An empty value clears it: null is how the API stores "not recorded"
  // (emailColumn() trims and maps empty/null to NULL; mobile accepts null).
  const email = (values.email ?? '').trim();
  payload.email = email.length > 0 ? email : null;
  const mobile = (values.mobile ?? '').trim();
  payload.mobile = mobile.length > 0 ? mobile : null;

  if (Object.keys(customFields).length > 0) payload.customFields = customFields;
  return payload;
}

export function EmployeeForm({
  mode,
  employeeId,
  initial,
  locations,
  departments,
  designations,
  referenceError,
  definitions = [],
  definitionsError,
  onRetryDefinitions,
  onSaved,
  onOpenExisting,
  onCancel,
}: EmployeeFormProps) {
  const toast = useToast();
  const [values, setValues] = useState<EmployeeFormValues>(() => ({
    ...(initial ? fromEmployee(initial) : emptyValues()),
    // The company's values live in the same form state as the typed ones:
    // validation and the payload must read ONE map, never two.
    customFields: initialCustomValues(definitions, initial?.customFields),
  }));
  // What the employee already had, so a cleared field can be sent as null
  // instead of being silently kept.
  const initialCustom = useRef<CustomFieldValues>(
    initialCustomValues(definitions, initial?.customFields),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState<'save' | 'draft' | null>(null);
  const [duplicate, setDuplicate] = useState<{ code: string } | null>(null);
  const [duplicateLookup, setDuplicateLookup] = useState<{ loading: boolean; message: string | null }>(
    { loading: false, message: null },
  );

  // The field set arrives after the first render. The employee's stored values
  // win over a definition default, and a key already on screen is never
  // overwritten by either.
  useEffect(() => {
    if (definitions.length === 0) return;
    initialCustom.current = initialCustomValues(definitions, initial?.customFields);
    setValues((previous) => {
      const merged = { ...previous.customFields };
      for (const [key, value] of Object.entries(initialCustom.current)) {
        if (!(key in merged)) merged[key] = value;
      }
      return { ...previous, customFields: withDefaults(definitions, merged) };
    });
  }, [definitions, initial]);

  const update = <K extends keyof EmployeeFormValues>(key: K, value: EmployeeFormValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const updateCustom = (fieldKey: string, value: CustomFieldValue) => {
    setValues((prev) => ({
      ...prev,
      customFields: { ...prev.customFields, [fieldKey]: value },
    }));
    setErrors((prev) => {
      const key = customErrorKey(fieldKey);
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const save = async (intent: 'save' | 'draft') => {
    setServerError(null);
    const nextErrors = validateEmployeeForm(values, { intent, definitions });
    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      document.getElementById(firstError)?.focus();
      return;
    }

    setSaving(intent);
    try {
      const payload = toPayload(
        values,
        intent,
        customFieldsPayload(definitions, values.customFields, initialCustom.current),
      );
      const saved =
        mode === 'create'
          ? await api.post<Employee>('/v1/employees', payload)
          : await api.patch<Employee>(`/v1/employees/${employeeId}`, payload);
      toast.push(
        intent === 'draft' ? 'Draft saved' : mode === 'create' ? 'Employee created' : 'Employee updated',
        'success',
      );
      onSaved(saved);
    } catch (error) {
      // A duplicate employee code is a 409 from the unique index. It is not
      // an anonymous "conflict": the code the person typed names the employee
      // that already has it, and the dialog offers to open that record.
      if (mode === 'create' && error instanceof ApiError && error.status === 409) {
        setDuplicate({ code: values.employeeCode.trim() });
        setDuplicateLookup({ loading: false, message: null });
      } else {
        setServerError(errorMessage(error));
      }
    } finally {
      setSaving(null);
    }
  };

  const openExisting = async () => {
    if (!duplicate) return;
    setDuplicateLookup({ loading: true, message: null });
    try {
      const res = await api.get<{ items: Employee[] }>(
        `/v1/employees?search=${encodeURIComponent(duplicate.code)}&pageSize=200`,
      );
      const wanted = duplicate.code.trim().toLowerCase();
      const match = (res.items ?? []).find(
        (employee) => employee.employeeCode.trim().toLowerCase() === wanted,
      );
      if (match && onOpenExisting) {
        setDuplicate(null);
        onOpenExisting(match.id);
      } else {
        setDuplicateLookup({
          loading: false,
          message:
            'No employee with that exact code was found in this company. Check the code and try again.',
        });
      }
    } catch {
      setDuplicateLookup({
        loading: false,
        message:
          'The employee list could not be searched. Open the Employees page and look for the code there.',
      });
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
  const hasCompanyFields = customDefinitions(definitions).length > 0;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save('save');
      }}
      noValidate
      className="space-y-4"
    >
      {serverError && <ErrorBanner message={serverError} />}
      {referenceError && (
        <div className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-4 py-3 text-sm text-[var(--warning-text)]">
          {referenceError}
        </div>
      )}
      {definitionsError && (
        <Alert
          tone="warning"
          action={
            onRetryDefinitions ? (
              <Button size="sm" variant="secondary" onClick={onRetryDefinitions}>
                Retry
              </Button>
            ) : undefined
          }
        >
          {definitionsError} You can still save the standard fields.
        </Alert>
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
            id="email"
            label="Email"
            type="email"
            value={values.email}
            onChange={(e) => update('email', e.target.value)}
            error={errors.email}
            placeholder="asha@example.com"
            hint="Where payslips and letters are sent."
            autoComplete="email"
          />
          <Field
            id="mobile"
            label="Phone number"
            type="tel"
            value={values.mobile}
            onChange={(e) => update('mobile', e.target.value)}
            error={errors.mobile}
            placeholder="+91 98765 43210"
            autoComplete="tel"
            inputMode="tel"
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
            options={[{ value: '', label: 'Not specified' }, ...GENDER_OPTIONS.map((o) => ({ ...o }))]}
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

      {hasCompanyFields && (
        <Card
          title="Company fields"
          subtitle="Defined by your company for every employee"
        >
          <CompanyFieldsForm
            definitions={definitions}
            values={values.customFields}
            errors={errors}
            onChange={updateCustom}
          />
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" loading={saving === 'save'} disabled={saving === 'draft'}>
          {mode === 'create' ? 'Create employee' : 'Save changes'}
        </Button>
        {(mode === 'create' || values.status === 'DRAFT') && (
          <Button
            type="button"
            variant="secondary"
            loading={saving === 'draft'}
            disabled={saving === 'save'}
            onClick={() => void save('draft')}
          >
            Save as draft
          </Button>
        )}
        {onCancel && (
          <Button type="button" variant="secondary" onClick={onCancel} disabled={saving !== null}>
            Cancel
          </Button>
        )}
      </div>

      <Modal
        open={duplicate !== null}
        onClose={() => setDuplicate(null)}
        title="Employee code already exists"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDuplicate(null)}>
              Keep editing
            </Button>
            <Button onClick={() => void openExisting()} loading={duplicateLookup.loading}>
              Open existing employee
            </Button>
          </>
        }
      >
        <p className="text-sm">
          An employee with the code{' '}
          <span className="mono font-medium">{duplicate?.code}</span> already exists in this
          company, so nothing was saved.
        </p>
        {duplicateLookup.message && (
          <p className="mt-2 text-sm text-[var(--muted)]">{duplicateLookup.message}</p>
        )}
      </Modal>
    </form>
  );
}
