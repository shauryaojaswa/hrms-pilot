'use client';

import { ConfirmDialog } from './ui';

export function ApproveDialog({ open, loading, onConfirm, onCancel }: {
  open: boolean; loading: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      title="Approve payroll run"
      message="Approving requires a different user than the one who created the run (maker-checker). If you are the creator, approval will be rejected by the server."
      confirmLabel="Approve"
      loading={loading}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
