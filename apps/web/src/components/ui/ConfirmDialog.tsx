'use client';
import { useEffect, useId, useState } from 'react';
import { Button } from './Button';
import { Modal } from './Modal';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  loading?: boolean;
  /**
   * A word the person must type before the confirm button works ("LOCK",
   * "RELEASE"). For an action that cannot be undone - a locked run, a released
   * payslip - the dialog is not the last check, the typing is.
   */
  confirmWord?: string;
}

/**
 * A destructive confirmation.
 *
 * It is the shared Modal - so it inherits the focus trap, Escape, the restored
 * focus and a unique title id - with the alertdialog role and its message as
 * the description. Two of these on one page have two different names.
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  onConfirm,
  onCancel,
  loading,
  confirmWord,
}: ConfirmDialogProps) {
  const messageId = useId();
  const wordId = useId();
  const [typed, setTyped] = useState('');
  // The word is asked for again every time the dialog opens: a stale "LOCK"
  // left over from the previous month must not arm the next confirmation.
  useEffect(() => {
    if (open) setTyped('');
  }, [open]);
  const armed = !confirmWord || typed.trim() === confirmWord;
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      role="alertdialog"
      describedBy={messageId}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={loading}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={loading}
            disabled={!armed}
            disabledReason={armed ? undefined : `Type ${confirmWord} to confirm`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p id={messageId} className="text-sm text-[var(--muted)]">
        {message}
      </p>
      {confirmWord ? (
        <div className="mt-3">
          <label htmlFor={wordId} className="label">
            Type {confirmWord} to confirm
          </label>
          <input
            id={wordId}
            className="input"
            value={typed}
            autoComplete="off"
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
      ) : null}
    </Modal>
  );
}
