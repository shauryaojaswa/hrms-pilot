'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { Department, Designation, WorkLocation } from './types';

interface ReferenceState {
  locations: WorkLocation[];
  departments: Department[];
  designations: Designation[];
  loading: boolean;
  error: string | null;
}

/**
 * Loads the reference lists used by the employee form and filters. Each list
 * fails independently: a missing department list must not block the page.
 */
export function useReferenceData(): ReferenceState {
  const [state, setState] = useState<ReferenceState>({
    locations: [],
    departments: [],
    designations: [],
    loading: true,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [locations, departments, designations] = await Promise.all([
        api.get<{ items: WorkLocation[] }>('/v1/work-locations').catch(() => null),
        api.get<{ items: Department[] }>('/v1/departments').catch(() => null),
        api.get<{ items: Designation[] }>('/v1/designations').catch(() => null),
      ]);
      if (cancelled) return;
      const failed = [locations, departments, designations].filter((x) => x === null).length;
      setState({
        locations: locations?.items ?? [],
        departments: departments?.items ?? [],
        designations: designations?.items ?? [],
        loading: false,
        error:
          failed > 0
            ? `${failed} reference list${failed > 1 ? 's' : ''} could not be loaded. You can still enter ids by hand.`
            : null,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
