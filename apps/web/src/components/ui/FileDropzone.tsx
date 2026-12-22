'use client';

import { useId, useRef, useState, type ReactNode } from 'react';
import { FileText, Upload } from 'lucide-react';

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
  /** Refuse anything larger, in bytes. The refusal is shown here, not in a toast. */
  maxSizeBytes?: number;
  /** Refuse anything whose type is not in this list, e.g. ["image/png", "image/jpeg"]. */
  allowedTypes?: string[];
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The one file dropzone.
 *
 * Attendance import and employee import had near-identical copies. It is
 * keyboard-operable (Enter/Space open the picker), it accepts a drop, and the
 * file input stays in the DOM - visually hidden, not display:none - so the
 * control is reachable and a test can set a file on it.
 *
 * The chosen file is shown as a chip (name, size, a type icon) BELOW the
 * drop area, so the main control stays a drop target and the person can see
 * what they picked. A file that fails the type or size rule is refused here,
 * with the reason in place - a branding upload once accepted an SVG and a
 * 4 MB PNG and only complained afterwards.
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
  maxSizeBytes,
  allowedTypes,
}: FileDropzoneProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? ownRef;
  const [dragging, setDragging] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = `${inputId}-hint`;

  const acceptFile = (candidate: File | null | undefined) => {
    if (!candidate) {
      setProblem(null);
      onFile(null);
      return;
    }
    if (allowedTypes && allowedTypes.length > 0 && !allowedTypes.includes(candidate.type)) {
      setProblem(`That file is ${candidate.type || 'an unsupported type'}. Allowed: ${allowedTypes.join(', ')}.`);
      return;
    }
    if (maxSizeBytes !== undefined && candidate.size > maxSizeBytes) {
      setProblem(`That file is ${humanSize(candidate.size)}. The limit is ${humanSize(maxSizeBytes)}.`);
      return;
    }
    setProblem(null);
    onFile(candidate);
  };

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
          acceptFile(event.dataTransfer.files?.[0]);
        }}
        className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-center transition focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}
        style={{
          borderColor: dragging ? 'var(--accent)' : 'var(--border)',
          background: dragging ? 'var(--info-bg)' : 'var(--background)',
        }}
      >
        <Upload aria-hidden className="h-5 w-5 text-[var(--muted)]" strokeWidth={1.75} />
        <span className="text-sm font-medium">{prompt}</span>
        {hint ? (
          <span id={hintId} className="text-xs text-[var(--muted)]">
            {hint}
          </span>
        ) : null}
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
        onChange={(event) => acceptFile(event.target.files?.[0])}
      />
      {problem ? (
        <p role="alert" className="mt-2 text-xs text-[var(--danger)]">
          {problem}
        </p>
      ) : null}
      {file && (
        <div className="mt-2 flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs">
          <FileText aria-hidden className="h-4 w-4 shrink-0 text-[var(--muted)]" strokeWidth={1.75} />
          <span className="min-w-0 truncate font-medium">{file.name}</span>
          <span className="shrink-0 text-[var(--muted)]">{humanSize(file.size)}</span>
          <button
            type="button"
            onClick={() => {
              setProblem(null);
              onFile(null);
              if (ref.current) ref.current.value = '';
            }}
            className="ml-auto shrink-0 text-[var(--muted)] hover:text-[var(--text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            Remove
          </button>
        </div>
      )}
    </div>
  );
}
