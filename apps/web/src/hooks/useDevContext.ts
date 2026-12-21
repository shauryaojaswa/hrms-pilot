'use client';

import { useEffect, useState } from 'react';
import { getDevContext, type DevContext } from '@/lib/api';

/**
 * The dev identity, after mount.
 *
 * It lives in localStorage, which the server cannot read. Reading it during
 * render makes the first client render disagree with the server-rendered HTML
 * (a hydration mismatch - React error #418). Reading it in an effect means the
 * first render is the server's, and the identity arrives a moment later.
 */
export function useDevContext(): DevContext | null {
  const [context, setContext] = useState<DevContext | null>(null);
  useEffect(() => {
    setContext(getDevContext());
  }, []);
  return context;
}
