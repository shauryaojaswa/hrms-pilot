'use client';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';

export interface UseMutationResult<T, V> {
  mutate: (variables: V) => Promise<T | null>;
  data: T | null;
  loading: boolean;
  error: string | null;
  reset: () => void;
}

export function useMutation<T = unknown, V = unknown>(
  method: 'post' | 'patch' | 'del',
  path: string | ((v: V) => string),
  options?: { body?: (v: V) => unknown },
): UseMutationResult<T, V> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mutate = async (variables: V): Promise<T | null> => {
    setLoading(true);
    setError(null);
    try {
      const url = typeof path === 'function' ? path(variables) : path;
      const body = options?.body ? options.body(variables) : (variables as unknown);
      let result: T;
      if (method === 'post') result = await api.post<T>(url, body);
      else if (method === 'patch') result = await api.patch<T>(url, body);
      else result = await api.del<T>(url);
      setData(result);
      return result;
    } catch (e: unknown) {
      const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Request failed';
      setError(msg);
      return null;
    } finally {
      setLoading(false);
    }
  };

  const reset = () => { setData(null); setError(null); };
  return { mutate, data, loading, error, reset };
}