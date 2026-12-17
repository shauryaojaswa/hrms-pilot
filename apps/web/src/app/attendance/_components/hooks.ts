'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  errorMessage,
  fetchAllEmployees,
  fetchSheet,
  mapLimit,
  type Employee,
  type Period,
  type SheetRow,
} from './data';

/** Every employee, paged. */
export function useEmployees(): {
  employees: Employee[];
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchAllEmployees()
      .then((items) => {
        if (!cancelled) setEmployees(items);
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
  }, [tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { employees, loading, error, reload };
}

/**
 * One sheet per employee for a period.
 *
 * The frozen contract exposes the sheet per employee, so the period view
 * fans out with a concurrency cap instead of inventing an aggregate shape the
 * backend has not agreed to return.
 */
export function usePeriodSheets(period: Period): {
  rows: SheetRow[];
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const [rows, setRows] = useState<SheetRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const { start, end } = period;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetchAllEmployees()
      .then(async (employees) => {
        const settled = await mapLimit(employees, 6, (employee) => fetchSheet(employee.id, start, end));
        if (cancelled) return;
        setRows(
          employees.map((employee, index) => {
            const result = settled[index];
            if (result && result.status === 'fulfilled') return { employee, days: result.value };
            return {
              employee,
              days: [],
              error: errorMessage(result && result.status === 'rejected' ? result.reason : undefined),
            };
          }),
        );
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
  }, [start, end, tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { rows, loading, error, reload };
}
