'use client';

import { useId, useRef, useState, type ReactNode } from 'react';

export interface FileDropzoneProps {
  /** The chosen file, or null. */
  file: File | null;
  onFile: (file: File | null) => void;
  /** The `accept` attribute, e.g. ".csv,.xlsx,text/csv". */
  accept?: string;
  /** The line in the box when nothing is chosen. */
  prompt?: string;
  /** Small print under the prompt. */
  hint?: ReactNode;
  disabled?: boolean;
  /** Called with the file; a page that needs the input element can pass its own ref. */
  inputRef?: React.RefObject<HTMLInputElement | null>;
  id?: string;
}

/**
 * The one file dropzone.
 *
 * Attendance import and employee import had near-identical copies. It is
 * keyboard-operable (Enter/Space open the picker), it accepts a drop, and the
 * file input stays in the DOM - visually hidden, not display:none - so the
 * control is reachable and a test can set a file on it.
 */
export function FileDropzone({
  file,
  onFile,
  accept,
  prompt = 'Drop a file here, or click to choose one',
  hint,
  disabled,
  inputRef,
  id,
}: FileDropzoneProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? ownRef;
  const [dragging, setDragging] = useState(false);
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = `${inputId}-hint`;

  const choose = () => {
    if (!disabled) ref.current?.click();
  };

  return (
    <div>
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled || undefined}
        aria-describedby={hint ? hintId : undefined}
        onClick={choose}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            choose();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (disabled) return;
          const dropped = event.dataTransfer.files?.[0];
          if (dropped) onFile(dropped);
        }}
        className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-center transition focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}
        style={{
          borderColor: dragging ? 'var(--accent)' : 'var(--border)',
          background: dragging ? '#eff8ff' : 'var(--background)',
        }}
      >
        <span className="text-sm font-medium">
          {file ? file.name : prompt}
        </span>
        <span className="text-xs text-[var(--muted)]">
          {file ? `${Math.max(1, Math.round(file.size / 1024))} KB selected` : hint}
        </span>
      </div>
      {/* Outside the role=button box (no nested interactive control), still in
          the DOM and reachable by a test or an assistive technology - just not
          a second tab stop. */}
      <input
        ref={ref}
        id={inputId}
        type="file"
        accept={accept}
        disabled={disabled}
        tabIndex={-1}
        aria-label="Choose a file"
        className="sr-only"
        onChange={(event) => onFile(event.target.files?.[0] ?? null)}
      />
      {file && (
        <button
          type="button"
          onClick={() => {
            onFile(null);
            if (ref.current) ref.current.value = '';
          }}
          className="mt-2 text-xs text-[var(--muted)] hover:text-[var(--text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          Clear the chosen file
        </button>
      )}
    </div>
  );
}
