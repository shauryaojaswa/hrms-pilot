'use client';

import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import type { ExceptionItem } from './types';

/**
 * The approval dialog.
 *
 * A run with warnings can still be approved, but the approver has to
 * acknowledge each warning: the server refuses an approval that does not
 * carry the acknowledgement, and the audit log keeps what was acknowledged.
 */
export function ApproveDialog({
  open,
  loading,
  warnings,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  loading: boolean;
  warnings: ExceptionItem[];
  onConfirm: (acknowledgedWarnings: string[]) => void;
  onCancel: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  const codes = [...new Set(warnings.map((w) => w.code))];
  const outstanding = codes.filter((code) => !acknowledged[code]);
  const canConfirm = outstanding.length === 0;

  const toggle = (code: string) => {
    setAcknowledged((prev) => ({ ...prev, [code]: !prev[code] }));
  };

  return (
    <Modal open={open} title="Approve payroll run" onClose={onCancel}>
      <p className="text-sm mb-4">
        Approving requires a different user than the one who created the run
        (maker-checker). If you are the creator, approval will be rejected by the
        server.
      </p>
      {codes.length > 0 && (
        <div className="mb-4">
          <p className="text-sm font-medium mb-2">
            This run has {codes.length} warning(s). Acknowledge each one before
            approving.
          </p>
          <ul className="space-y-2">
            {codes.map((code) => (
              <li key={code} className="text-xs">
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={acknowledged[code] ?? false}
                    onChange={() => toggle(code)}
                    aria-label={`Acknowledge ${code}`}
                  />
                  <span>
                    <span className="font-mono">{code}</span>
                    {warnings
                      .filter((w) => w.code === code)
                      .map((w) => (
                        <span key={`${w.employeeCode}-${w.code}`} className="block text-muted">
                          {w.employeeCode}: {w.message}
                        </span>
                      ))}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="row justify-end">
        <Button onClick={onCancel} disabled={loading}>
          Cancel
        </Button>
        <Button
          variant="primary"
          onClick={() => onConfirm(codes)}
          disabled={loading || !canConfirm}
          title={canConfirm ? undefined : 'Acknowledge every warning first'}
        >
          {loading ? 'Working...' : 'Approve'}
        </Button>
      </div>
    </Modal>
  );
}
