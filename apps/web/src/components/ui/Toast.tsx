'use client';
import { createContext, useCallback, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export interface ToastItem { id: string; message: string; tone?: 'success' | 'error' | 'info'; }

interface ToastContextValue {
  push: (message: string, tone?: ToastItem['tone']) => void;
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

  const push = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setItems((prev) => [...prev, { id, message, tone }]);
    timers.current.set(id, setTimeout(() => dismiss(id), TIMEOUT[tone ?? 'info']));
  }, [dismiss]);

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div className="fixed bottom-4 right-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2">
        {items.map((t) => (
          <div
            key={t.id}
            role={t.tone === 'error' ? 'alert' : 'status'}
            aria-live={t.tone === 'error' ? 'assertive' : 'polite'}
            className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-2 text-sm shadow-md bg-[var(--surface)] ${t.tone === 'error' ? 'border-[var(--danger)] text-[var(--danger)]' : t.tone === 'success' ? 'border-[var(--success)] text-[var(--success)]' : 'border-[var(--border)] text-[var(--text)]'}`}
          >
            <span>{t.message}</span>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              aria-label="Dismiss message"
              className="mt-0.5 shrink-0 rounded text-current opacity-70 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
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
