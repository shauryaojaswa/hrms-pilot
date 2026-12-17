'use client';

import { useCallback, useEffect, useState } from 'react';
import { errorMessage, listRef } from './reference';

/** List a reference resource with loading / empty / error states and a refresh. */
export function useReferenceList<T extends { id: string }>(path: string): {
  items: T[];
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listRef<T>(path)
      .then((list) => {
        if (!cancelled) setItems(list);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path, tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { items, loading, error, reload };
}
