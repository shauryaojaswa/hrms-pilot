'use client';

import { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/hooks/useToast';
import { api, ApiError } from '@/lib/api';
import { errorMessage } from './errors';
import type { BankAccount } from './types';

interface Values {
  accountHolder: string;
  accountNumber: string;
  ifsc: string;
  bankName: string;
}

const EMPTY: Values = { accountHolder: '', accountNumber: '', ifsc: '', bankName: '' };

function validate(values: Values): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!values.accountHolder.trim()) errors.accountHolder = 'Account holder is required.';
  if (!/^\d{6,20}$/.test(values.accountNumber.trim()))
    errors.accountNumber = 'Enter 6–20 digits, without spaces.';
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(values.ifsc.trim().toUpperCase()))
    errors.ifsc = 'IFSC is 11 characters, e.g. HDFC0001234.';
  return errors;
}

export interface BankAccountsProps {
  employeeId: string;
  accounts: BankAccount[];
  onChanged: () => void;
  /**
   * Whether the component draws its own "Bank accounts" heading. A caller
   * that already wraps it in a Card titled "Bank accounts" passes false so
   * the heading is not repeated.
   */
  showHeading?: boolean;
}

export function BankAccounts({ employeeId, accounts, onChanged, showHeading = true }: BankAccountsProps) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Values>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const openForm = () => {
    setServerError(null);
    setErrors({});
    setOpen(true);
  };

  const update = <K extends keyof Values>(key: K, value: Values[K]) => {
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
    const nextErrors = validate(values);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      document.getElementById(Object.keys(nextErrors)[0]!)?.focus();
      return;
    }

    setSaving(true);
    try {
      await api.post<BankAccount>(`/v1/employees/${employeeId}/bank-accounts`, {
        accountHolder: values.accountHolder.trim(),
        accountNumber: values.accountNumber.trim(),
        ifsc: values.ifsc.trim().toUpperCase(),
        bankName: values.bankName.trim() || null,
        isPrimary: accounts.length === 0,
      });
      toast.push('Bank account added', 'success');
      setValues(EMPTY);
      setOpen(false);
      onChanged();
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
        setServerError(
          'This API build has no bank-account endpoint yet, so nothing was saved. The contract has no route for adding an account to an existing employee.',
        );
      } else {
        setServerError(errorMessage(error));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {showHeading ? (
          <div>
            <h3 className="text-sm font-semibold">Bank accounts</h3>
            <p className="text-xs text-[var(--muted)]">
              Account numbers are always shown masked.
            </p>
          </div>
        ) : null}
        <Button size="sm" variant="secondary" className="min-h-[44px]" onClick={openForm}>
          Add account
        </Button>
      </div>

      {accounts.length === 0 ? (
        <EmptyState
          title="No bank accounts"
          description="Add an account so salary can be paid."
          action={
            <Button size="sm" onClick={openForm}>
              Add account
            </Button>
          }
        />
      ) : (
        <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
          {accounts.map((account) => (
            <li key={account.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
              <span className="mono font-medium">{account.accountNumberMasked || '••••'}</span>
              <span className="text-[var(--muted)]">{account.bankName ?? 'Bank'}</span>
              <span className="mono text-xs text-[var(--muted)]">{account.ifsc}</span>
              {account.isPrimary && <Badge tone="success">Primary</Badge>}
              <Badge tone={account.status === 'ACTIVE' ? 'neutral' : 'warning'}>
                {account.status.replace(/_/g, ' ').toLowerCase()}
              </Badge>
              <span className="text-xs text-[var(--muted)]">{account.accountHolder}</span>
            </li>
          ))}
        </ul>
      )}

      <Modal
        open={open}
        // The Modal owns Escape; this keeps the form from vanishing mid-save.
        onClose={() => { if (!saving) setOpen(false); }}
        title="Add bank account"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" form="bank-account-form" loading={saving}>
              Save account
            </Button>
          </>
        }
      >
        <form id="bank-account-form" onSubmit={submit} noValidate>
          {serverError && <ErrorBanner message={serverError} />}
          <Field
            id="accountHolder"
            label="Account holder"
            value={values.accountHolder}
            onChange={(e) => update('accountHolder', e.target.value)}
            error={errors.accountHolder}
            autoComplete="off"
          />
          <Field
            id="accountNumber"
            label="Account number"
            value={values.accountNumber}
            onChange={(e) => update('accountNumber', e.target.value.replace(/\D/g, ''))}
            error={errors.accountNumber}
            inputMode="numeric"
            autoComplete="off"
            hint="Only the last 4 digits are ever displayed after saving."
          />
          <Field
            id="ifsc"
            label="IFSC"
            value={values.ifsc}
            onChange={(e) => update('ifsc', e.target.value.toUpperCase())}
            error={errors.ifsc}
            placeholder="HDFC0001234"
            autoComplete="off"
          />
          <Field
            id="bankName"
            label="Bank name (optional)"
            value={values.bankName}
            onChange={(e) => update('bankName', e.target.value)}
            autoComplete="off"
          />
        </form>
      </Modal>
    </div>
  );
}
