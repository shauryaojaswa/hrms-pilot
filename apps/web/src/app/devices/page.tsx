'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export default function DevicesPage() {
  const [devices, setDevices] = useState<any[]>([]);
  const [monitoring, setMonitoring] = useState<any>(null);

  useEffect(() => {
    api.get('/v1/devices').then((r: any) => setDevices(r ?? [])).catch(() => {});
    api.get('/v1/devices/monitoring').then((r: any) => setMonitoring(r)).catch(() => {});
  }, []);

  return (
    <div className="p-6">
      <h1 className="text-xl font-semibold mb-4">Devices</h1>
      <pre className="text-xs bg-gray-100 p-3 rounded mb-4">{JSON.stringify(monitoring, null, 2)}</pre>
      <ul className="space-y-2">
        {devices.map((d) => (
          <li key={d.id} className="border rounded p-3">
            <div className="font-medium">{d.label}</div>
            <div className="text-sm text-gray-500">{d.make} {d.model} · offset {d.time_offset_minutes}m</div>
          </li>
        ))}
      </ul>
    </div>
  );
}
