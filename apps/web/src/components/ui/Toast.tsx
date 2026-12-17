'use client';
import { createContext, useCallback, useContext, useState } from 'react';
import type { ReactNode } from 'react';

export interface ToastItem { id: string; message: string; tone?: 'success' | 'error' | 'info'; }

interface ToastContextValue {
  push: (message: string, tone?: ToastItem['tone']) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
    const id = Math.random().toString(36).slice(2);
    setItems((prev) => [...prev, { id, message, tone }]);
    setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== id)), 4000);
  }, []);
  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2">
        {items.map((t) => (
          <div key={t.id} className={`rounded-lg border px-4 py-2 text-sm shadow-md bg-[var(--surface)] ${t.tone === 'error' ? 'border-[var(--danger)] text-[var(--danger)]' : t.tone === 'success' ? 'border-[var(--success)] text-[var(--success)]' : 'border-[var(--border)] text-[var(--text)]'}`}>
            {t.message}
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