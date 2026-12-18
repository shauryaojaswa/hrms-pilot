'use client';
import { cloneElement, isValidElement, type InputHTMLAttributes, type ReactNode } from 'react';

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  error?: string;
  hint?: string;
  children?: ReactNode;
}

/**
 * A labelled form control.
 *
 * The control may be given two ways:
 *
 *   <Field label="Name" value={name} onChange={...} />        the plain input
 *   <Field label="Entity"><select ...>...</select></Field>   your own control
 *
 * The second form matters: a `<select>`, a `<textarea>`, a date input and a
 * component that renders one all need a label too, and they cannot be
 * expressed as the props of an `<input>`.
 *
 * A bug this component had: it always rendered its own `<input>` and spread
 * the rest of the props - INCLUDING any children - onto it. Passing a child
 * therefore made React try to render children inside a void element, which
 * throws, and the whole page crashed with "a client-side exception has
 * occurred". Three built pages did exactly that and nothing caught it,
 * because no browser journey opened them.
 */
export function Field({ label, error, hint, id, className, children, ...rest }: FieldProps) {
  const inputId = id ?? `field-${label.replace(/\s+/g, '-').toLowerCase()}`;

  const messages = (
    <>
      {error && <p className="mt-1 text-xs text-[var(--danger)]">{error}</p>}
      {hint && !error && <p className="mt-1 text-xs text-[var(--muted)]">{hint}</p>}
    </>
  );

  if (children !== undefined && children !== null) {
    // The child keeps its own id if it has one; the label points at it either
    // way, so the control is reachable by its label.
    const control = isValidElement(children)
      ? cloneElement(children as React.ReactElement<{ id?: string }>, {
          id: (children.props as { id?: string }).id ?? inputId,
        })
      : children;
    return (
      <div className="mb-3">
        <label htmlFor={inputId} className="label">
          {label}
        </label>
        {control}
        {messages}
      </div>
    );
  }

  return (
    <div className="mb-3">
      <label htmlFor={inputId} className="label">
        {label}
      </label>
      <input
        id={inputId}
        className={`input ${error ? 'border-[var(--danger)]' : ''} ${className ?? ''}`.trim()}
        aria-invalid={!!error}
        {...rest}
      />
      {messages}
    </div>
  );
}
