'use client';

import { useRouter } from 'next/navigation';
import { EmployeeForm } from '../_components/EmployeeForm';
import { useFieldDefinitions } from '../_components/fields';
import { useReferenceData } from '../_components/reference';
import { PageHeader } from '@/components/ui/PageHeader';

export default function NewEmployeePage() {
  const router = useRouter();
  const references = useReferenceData();
  const fields = useFieldDefinitions();

  return (
    <div className="space-y-4">
      <PageHeader
        title="New employee"
        subtitle="Create the employee master record"
        backHref="/employees"
        backLabel="Employees"
      />
      <EmployeeForm
        mode="create"
        locations={references.locations}
        departments={references.departments}
        designations={references.designations}
        referenceError={references.error}
        definitions={fields.definitions}
        definitionsError={fields.error}
        onRetryDefinitions={fields.reload}
        onSaved={(employee) => router.push(`/employees/${employee.id}`)}
        onOpenExisting={(employeeId) => router.push(`/employees/${employeeId}`)}
      />
    </div>
  );
}
