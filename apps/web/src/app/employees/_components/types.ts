/** Shapes from docs/architecture/API-CONTRACT.md plus the local form state types. */

export type Gender = 'MALE' | 'FEMALE' | 'OTHER';
export type EmployeeStatus = 'DRAFT' | 'ACTIVE' | 'NOTICE' | 'EXITED';
export type PfWageBasis = 'CEILING' | 'ACTUAL';

export interface StatutoryFlags {
  pf?: boolean;
  pfEps?: boolean;
  pfWageBasis?: PfWageBasis;
  pfVpfRate?: string;
  esi?: boolean;
  ptExempt?: boolean;
  ptExemptReason?: string;
  lwfExempt?: boolean;
  lwfSupervisory?: boolean;
  gratuityEligible?: boolean;
  yearsOfService?: string;
  bonusDaysWorkedInYear?: number;
}

export interface BankAccount {
  id: string;
  accountHolder: string;
  /** Already masked by the API, e.g. "****1234". Never a full number. */
  accountNumberMasked: string;
  ifsc: string;
  bankName?: string;
  isPrimary: boolean;
  status: string;
}

export interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  /** Where the payslip is sent. Personal data. */
  email?: string;
  /** Nullable since O2: a DRAFT may be saved with nothing but a name. */
  dateOfBirth: string | null;
  gender: Gender | null;
  dateOfJoining: string | null;
  dateOfExit?: string;
  /** Contractual notice period in days. Master data only: notice pay at
   *  settlement is a per-run decision and never assumed from this. */
  noticePeriodDays?: number;
  status: EmployeeStatus;
  locationId: string | null;
  departmentId?: string;
  designationId?: string;
  /** The owner's own columns (O2). Optional here because older API builds
   *  do not send all of them. */
  fatherName?: string;
  mobile?: string;
  employmentType?: string;
  pan?: string;
  uan?: string;
  esicIpNumber?: string;
  aadhaarRef?: string;
  /** Already masked by the API, e.g. "****1234". Never a full number. */
  pfAccountNumberMasked?: string;
  address?: EmployeeAddress;
  /** The company's own field values, keyed by field definition. */
  customFields?: Record<string, unknown>;
  statutoryFlags?: StatutoryFlags;
  bankAccounts?: BankAccount[];
  /** Current annual CTC in paise — sent by the list endpoint so a page of
   *  employees costs one request instead of one per row. */
  ctcPaise?: string | null;
}

// ── The company's field definitions ───────────────────────────────────────

export type FieldDataType =
  | 'TEXT'
  | 'NUMBER'
  | 'MONEY'
  | 'DATE'
  | 'SELECT'
  | 'MULTISELECT'
  | 'BOOLEAN'
  | 'PHONE'
  | 'EMAIL'
  | 'ADDRESS';

/** One row of GET /v1/employee-fields. */
export interface FieldDefinition {
  id: string;
  fieldKey: string;
  label: string;
  section: string;
  dataType: string;
  isSystem: boolean;
  requiredToSave: boolean;
  requiredForPayroll: boolean;
  options: string[];
  defaultValue: unknown;
  helpText: string | null;
  sortOrder: string;
  showInList: boolean;
  showInExport: boolean;
  active: boolean;
}

/** One part of an address: the lines, the city, the state, the pincode. */
export interface EmployeeAddressPart {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  pincode?: string;
}

/** The employee's address: permanent, present, and whether they are the same. */
export interface EmployeeAddress {
  permanent?: EmployeeAddressPart;
  present?: EmployeeAddressPart;
  sameAsPermanent?: boolean;
}

/** What a company-defined field holds while the form is being filled. */
export type CustomFieldValue = string | number | boolean | string[] | EmployeeAddress | null;

export type CustomFieldValues = Record<string, CustomFieldValue>;

export interface WorkLocation {
  id: string;
  entityId: string;
  name: string;
  stateCode: string;
  localBody?: string | null;
  statutory?: unknown;
}

export interface Department {
  id: string;
  name: string;
}

export interface Designation {
  id: string;
  name: string;
}

// ── Salary ─────────────────────────────────────────────────────────────────

export type ComponentKind = 'EARNING' | 'DEDUCTION' | 'EMPLOYER';
export type ComponentSource = 'FIXED' | 'FORMULA';
export type RoundingPolicy =
  | 'PAISE_HALF_UP'
  | 'PAISE_HALF_EVEN'
  | 'RUPEE_HALF_UP'
  | 'RUPEE_CEIL'
  | 'RUPEE_FLOOR';

export type WageCharacter =
  | 'BASIC'
  | 'DEARNESS_ALLOWANCE'
  | 'RETAINING_ALLOWANCE'
  | 'SPECIAL_ALLOWANCE'
  | 'STATUTORY_BONUS'
  | 'HOUSE_ACCOMMODATION'
  | 'AMENITY_VALUE'
  | 'CONVEYANCE'
  | 'SPECIAL_EXPENSE'
  | 'HRA'
  | 'AWARD_SETTLEMENT'
  | 'OVERTIME'
  | 'COMMISSION'
  | 'GRATUITY'
  | 'RETRENCHMENT'
  | 'VARIABLE_PAY'
  | 'ESOP'
  | 'REIMBURSEMENT';

export type ExemptionKind =
  | 'NONE'
  | 'HRA'
  | 'LTA'
  | 'CHILDREN_EDUCATION'
  | 'HOSTEL'
  | 'TRANSPORT_DISABLED'
  | 'UNIFORM'
  | 'FOOD'
  | 'GIFT'
  | 'MEDICAL_REIMBURSEMENT';

export interface ComponentDef {
  code: string;
  name: string;
  kind: ComponentKind;
  source: ComponentSource;
  formula?: string;
  rounding: RoundingPolicy;
  prorate: boolean;
  balancing: boolean;
  character: WageCharacter;
  exemptUnder: ExemptionKind;
}

export interface SalaryComponents {
  components: ComponentDef[];
  /** code → integer paise string. Never rupees. */
  monthly: Record<string, string>;
}

export interface SalaryVersion {
  id: string;
  structureId?: string;
  ctcPaise: string;
  components?: SalaryComponents | null;
  validFrom: string;
  validTo?: string | null;
  recordedAt?: string;
}

// ── TDS ────────────────────────────────────────────────────────────────────

export type TdsRegime = 'NEW' | 'OLD';

export interface TdsDeclaration {
  regime: TdsRegime;
  hraMonthlyRentPaise?: string;
  hraCity?: string;
  childrenCount?: number;
  annualClaims?: {
    LTA?: string;
    GIFT?: string;
    MEDICAL_REIMBURSEMENT?: string;
  };
  section80CPaise?: string;
  section80DPaise?: string;
  section80CCD1BPaise?: string;
  section80GPaise?: string;
  section80TTAPaise?: string;
  section80EPaise?: string;
  section80GGPaise?: string;
  previousEmployerIncomePaise?: string;
  previousEmployerTdsPaise?: string;
  annualEmployerNpsPaise?: string;
}

// ── Local form state ──────────────────────────────────────────────────────

export interface EmployeeFormValues {
  employeeCode: string;
  fullName: string;
  /** Where the payslip and letters are sent. Personal data. */
  email: string;
  /** The employee's phone number. Personal data. */
  mobile: string;
  dateOfBirth: string;
  /** Empty means "not specified" - a draft must not invent a gender. */
  gender: Gender | '';
  dateOfJoining: string;
  dateOfExit: string;
  /** Days, as typed. Empty means "not recorded". */
  noticePeriodDays: string;
  status: EmployeeStatus;
  locationId: string;
  departmentId: string;
  designationId: string;
  pf: boolean;
  pfEps: boolean;
  pfWageBasis: PfWageBasis;
  pfVpfRate: string;
  esi: boolean;
  ptExempt: boolean;
  ptExemptReason: string;
  lwfExempt: boolean;
  lwfSupervisory: boolean;
  gratuityEligible: boolean;
  yearsOfService: string;
  bonusDaysWorkedInYear: string;
  /** The company's own fields, keyed by fieldKey. */
  customFields: CustomFieldValues;
}

export interface SalaryComponentRow {
  /** Stable local key, not sent to the API. */
  key: string;
  code: string;
  name: string;
  kind: ComponentKind;
  source: ComponentSource;
  formula: string;
  rounding: RoundingPolicy;
  prorate: boolean;
  balancing: boolean;
  character: WageCharacter;
  exemptUnder: ExemptionKind;
  /** Entered in RUPEES in the UI; converted to integer paise on submit. */
  monthlyRupees: string;
}

export interface SalaryFormValues {
  validFrom: string;
  ctcRupees: string;
  rows: SalaryComponentRow[];
}

export interface TdsFormValues {
  regime: TdsRegime;
  hraMonthlyRent: string;
  hraCity: string;
  childrenCount: string;
  lta: string;
  gift: string;
  medicalReimbursement: string;
  section80C: string;
  section80D: string;
  section80CCD1B: string;
  section80G: string;
  section80TTA: string;
  section80E: string;
  section80GG: string;
  previousEmployerIncome: string;
  previousEmployerTds: string;
  annualEmployerNps: string;
}

export interface ListResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}
