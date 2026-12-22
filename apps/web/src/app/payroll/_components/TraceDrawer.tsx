'use client';

import { Modal } from '@/components/ui/Modal';
import { LineTable } from './LineTable';
import type { PayrollLine } from './types';

export function TraceDrawer({ open, onClose, title, lines }: { open: boolean; onClose: () => void; title: string; lines: PayrollLine[] }) {
  return (
    <Modal open={open} title={title} onClose={onClose} size="xl">
      <LineTable lines={lines} />
    </Modal>
  );
}