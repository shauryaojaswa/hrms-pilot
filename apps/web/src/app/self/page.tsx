'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export default function SelfPage() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get('/v1/employees/me').then(setData).catch((e: any) => setError(e?.message ?? 'Failed'));
  }, []);

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">My self-service</h1>
      {error && <p className="text-red-600">{error}</p>}
      <pre>{JSON.stringify(data, null, 2)}</pre>
    </div>
  );
}