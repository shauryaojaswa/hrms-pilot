import type {
  ComponentKind,
  ComponentSource,
  EmployeeStatus,
  ExemptionKind,
  Gender,
  RoundingPolicy,
  WageCharacter,
} from './types';

export const GENDER_OPTIONS: { value: Gender; label: string }[] = [
  { value: 'MALE', label: 'Male' },
  { value: 'FEMALE', label: 'Female' },
  { value: 'OTHER', label: 'Other' },
];

export const GENDERS: Gender[] = ['MALE', 'FEMALE', 'OTHER'];

export const STATUS_OPTIONS: { value: EmployeeStatus; label: string }[] = [
  { value: 'DRAFT', label: 'Draft' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'NOTICE', label: 'Notice' },
  { value: 'EXITED', label: 'Exited' },
];

export const STATUSES: EmployeeStatus[] = ['DRAFT', 'ACTIVE', 'NOTICE', 'EXITED'];

export const KIND_OPTIONS: { value: ComponentKind; label: string }[] = [
  { value: 'EARNING', label: 'Earning' },
  { value: 'DEDUCTION', label: 'Deduction' },
  { value: 'EMPLOYER', label: 'Employer contribution' },
];

export const SOURCE_OPTIONS: { value: ComponentSource; label: string }[] = [
  { value: 'FIXED', label: 'Fixed (monthly amount)' },
  { value: 'FORMULA', label: 'Formula (derived)' },
];

export const ROUNDING_OPTIONS: { value: RoundingPolicy; label: string }[] = [
  { value: 'PAISE_HALF_UP', label: 'Paise, half up' },
  { value: 'PAISE_HALF_EVEN', label: 'Paise, half even' },
  { value: 'RUPEE_HALF_UP', label: 'Rupee, half up' },
  { value: 'RUPEE_CEIL', label: 'Rupee, ceiling' },
  { value: 'RUPEE_FLOOR', label: 'Rupee, floor' },
];

export const WAGE_CHARACTER_OPTIONS: { value: WageCharacter; label: string }[] = [
  { value: 'BASIC', label: 'Basic' },
  { value: 'DEARNESS_ALLOWANCE', label: 'Dearness allowance' },
  { value: 'RETAINING_ALLOWANCE', label: 'Retaining allowance' },
  { value: 'SPECIAL_ALLOWANCE', label: 'Special allowance' },
  { value: 'STATUTORY_BONUS', label: 'Statutory bonus' },
  { value: 'HOUSE_ACCOMMODATION', label: 'House accommodation' },
  { value: 'AMENITY_VALUE', label: 'Amenity value' },
  { value: 'CONVEYANCE', label: 'Conveyance' },
  { value: 'SPECIAL_EXPENSE', label: 'Special expense' },
  { value: 'HRA', label: 'HRA' },
  { value: 'AWARD_SETTLEMENT', label: 'Award settlement' },
  { value: 'OVERTIME', label: 'Overtime' },
  { value: 'COMMISSION', label: 'Commission' },
  { value: 'GRATUITY', label: 'Gratuity' },
  { value: 'RETRENCHMENT', label: 'Retrenchment compensation' },
  { value: 'VARIABLE_PAY', label: 'Variable pay' },
  { value: 'ESOP', label: 'ESOP' },
  { value: 'REIMBURSEMENT', label: 'Reimbursement' },
];

export const EXEMPTION_OPTIONS: { value: ExemptionKind; label: string }[] = [
  { value: 'NONE', label: 'Not exempt' },
  { value: 'HRA', label: 'HRA' },
  { value: 'LTA', label: 'LTA' },
  { value: 'CHILDREN_EDUCATION', label: 'Children education' },
  { value: 'HOSTEL', label: 'Hostel' },
  { value: 'TRANSPORT_DISABLED', label: 'Transport (disabled employee)' },
  { value: 'UNIFORM', label: 'Uniform' },
  { value: 'FOOD', label: 'Food' },
  { value: 'GIFT', label: 'Gift' },
  { value: 'MEDICAL_REIMBURSEMENT', label: 'Medical reimbursement' },
];

export function titleCase(value: string): string {
  return value
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
