'use client';
import { createContext, useCallback, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: string;
  message: string;
  tone?: 'success' | 'error' | 'info';
  action?: ToastAction;
}

interface ToastContextValue {
  push: (message: string, tone?: ToastItem['tone'], action?: ToastAction) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

/** Errors stay twice as long: they are the ones a person has to act on. */
const TIMEOUT: Record<NonNullable<ToastItem['tone']>, number> = {
  success: 4000,
  info: 4000,
  error: 8000,
};

/**
 * Transient messages, announced.
 *
 * The region is a live region: a person using a screen reader hears
 * "Employee created" instead of nothing. Errors are assertive, everything
 * else polite, and every toast can be dismissed by hand - a message that
 * disappears on a timer must not be the only way to read it.
 *
 * A toast may carry ONE action (Undo where it is safe, "View" where it is
 * not). A toast with an action stays twice as long, because a button that
 * vanishes while it is being reached is worse than no button.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (message: string, tone: ToastItem['tone'] = 'info', action?: ToastAction) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setItems((prev) => [...prev, { id, message, tone, action }]);
      const timeout = action ? TIMEOUT[tone ?? 'info'] * 2 : TIMEOUT[tone ?? 'info'];
      timers.current.set(id, setTimeout(() => dismiss(id), timeout));
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div className="fixed bottom-4 right-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2">
        {items.map((t) => (
          <div
            key={t.id}
            role={t.tone === 'error' ? 'alert' : 'status'}
            aria-live={t.tone === 'error' ? 'assertive' : 'polite'}
            className={`flex items-start justify-between gap-3 rounded-lg border bg-[var(--surface)] px-4 py-2 text-sm shadow-md ${t.tone === 'error' ? 'border-[var(--danger)] text-[var(--danger)]' : t.tone === 'success' ? 'border-[var(--success)] text-[var(--success)]' : 'border-[var(--border)] text-[var(--text)]'}`}
          >
            <span className="min-w-0">{t.message}</span>
            <span className="flex shrink-0 items-center gap-2">
              {t.action ? (
                <button
                  type="button"
                  onClick={() => {
                    t.action?.onClick();
                    dismiss(t.id);
                  }}
                  className="rounded font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                >
                  {t.action.label}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => dismiss(t.id)}
                aria-label="Dismiss message"
                className="mt-0.5 rounded text-current opacity-70 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                <X aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToastContext(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}
