'use client';

import { useEffect, useId, useRef, useState } from 'react';
import React from 'react';
import { rupees } from '@/lib/format';

export function Button(props: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' }) {
  const { variant = 'secondary', className = '', ...rest } = props;
  const cls = variant === 'primary' ? 'btn btn-primary' : variant === 'danger' ? 'btn btn-primary' : 'btn btn-secondary';
  return <button className={`${cls} ${className}`} {...rest} />;
}

export function Card({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`card p-4 ${className}`}>{children}</div>;
}

export function Badge({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: 'neutral' | 'danger' | 'warning' | 'success' }) {
  const cls = tone === 'danger' ? 'badge badge-danger' : tone === 'warning' ? 'badge badge-warning' : tone === 'success' ? 'badge badge-success' : 'badge';
  return <span className={cls}>{children}</span>;
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse bg-gray-200 rounded ${className}`} />;
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="text-center py-12 text-muted">
      <div className="text-lg font-medium">{title}</div>
      {hint && <div className="text-sm mt-1">{hint}</div>}
    </div>
  );
}

export function ErrorBanner({ message }: { message: string }) {
  return <div className="badge badge-danger w-full block py-2 px-3 text-sm">{message}</div>;
}

/**
 * A labelled field.
 *
 * The label POINTS at the control it names (`htmlFor` + a matching id). A
 * label that only sits next to an input is not associated with it: a screen
 * reader announces the field as unlabelled, and nobody - human or test - can
 * find the control by its name.
 */
export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  const id = useId();
  const control = React.isValidElement(children)
    ? React.cloneElement(children as React.ReactElement<{ id?: string }>, { id })
    : children;
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {control}
    </div>
  );
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={`input ${props.className ?? ''}`} {...props} />;
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`input ${props.className ?? ''}`} {...props} />;
}

export function Modal({ open, title, children, onClose }: { open: boolean; title: string; children: React.ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) ref.current?.showModal();
    else ref.current?.close();
  }, [open]);
  if (!open) return null;
  return (
    <dialog ref={ref} className="card p-0 backdrop:bg-black/40" onClose={onClose}>
      <div className="p-4 border-b border-[var(--border)] flex items-center justify-between">
        <h2 className="font-semibold">{title}</h2>
        <button className="btn btn-secondary" onClick={onClose}>Close</button>
      </div>
      <div className="p-4">{children}</div>
    </dialog>
  );
}

export function ConfirmDialog({ open, title, message, confirmLabel = 'Confirm', onConfirm, onCancel, loading }: {
  open: boolean; title: string; message: string; confirmLabel?: string;
  onConfirm: () => void; onCancel: () => void; loading?: boolean;
}) {
  return (
    <Modal open={open} title={title} onClose={onCancel}>
      <p className="text-sm mb-4">{message}</p>
      <div className="row justify-end">
        <Button onClick={onCancel} disabled={loading}>Cancel</Button>
        <Button variant="primary" onClick={onConfirm} disabled={loading}>{loading ? 'Working…' : confirmLabel}</Button>
      </div>
    </Modal>
  );
}

export function Toast({ message }: { message: string | null }) {
  if (!message) return null;
  return <div className="fixed bottom-4 right-4 card p-3 text-sm shadow-lg z-50">{message}</div>;
}

// money helpers re-export for convenience
export { rupees };
