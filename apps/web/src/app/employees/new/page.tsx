'use client';

import { useRouter } from 'next/navigation';
import { EmployeeForm } from '../_components/EmployeeForm';
import { useReferenceData } from '../_components/reference';
import { PageHeader } from '@/components/ui/PageHeader';

export default function NewEmployeePage() {
  const router = useRouter();
  const references = useReferenceData();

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
        onSaved={(employee) => router.push(`/employees/${employee.id}`)}
      />
    </div>
  );
}
