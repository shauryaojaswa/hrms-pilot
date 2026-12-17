'use client';

/**
 * The devices page.
 *
 * A device is registered here, its credential is shown ONCE, and its punches
 * arrive either live (the device posts them) or as the CSV the device
 * exports - both through the same gateway, so a client without a working
 * device can still send their register.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { Stat } from '@/components/ui/Stat';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';

interface Device {
  id: string;
  label: string;
  make?: string | null;
  model?: string | null;
  location_id?: string;
  serial_number?: string;
  time_offset_minutes?: number;
  last_seen_at?: string | null;
  revoked_at?: string | null;
}

interface Location {
  id: string;
  name: string;
  state_code?: string;
}

interface CsvResult {
  inserted?: number;
  deduped?: number;
  rejected?: number;
  idempotent?: boolean;
  rejected_punches?: { reason?: string; employee_code?: string; timestamp?: string }[];
}

export default function DevicesPage() {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);

  const [devices, setDevices] = useState<Device[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [monitoring, setMonitoring] = useState<any>(null);

  const [name, setName] = useState('');
  const [locationId, setLocationId] = useState('');
  const [offset, setOffset] = useState('330');
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);
  // The credential is shown once and never again: it is not stored in plain.
  const [credential, setCredential] = useState<{ device: Device; credential: string } | null>(null);

  const [csvDevice, setCsvDevice] = useState('');
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [csvResult, setCsvResult] = useState<CsvResult | null>(null);

  const load = useCallback(async () => {
    const [deviceList, monitoringResult] = await Promise.all([
      api.get<Device[]>('/v1/devices').catch(() => [] as Device[]),
      api.get<any>('/v1/devices/monitoring').catch(() => null),
    ]);
    setDevices(Array.isArray(deviceList) ? deviceList : []);
    setMonitoring(monitoringResult);
  }, []);

  useEffect(() => {
    void load();
    api
      .get<{ items?: Location[] } | Location[]>('/v1/work-locations')
      .then((r) => {
        const items = Array.isArray(r) ? r : (r?.items ?? []);
        setLocations(items);
      })
      .catch(() => setLocations([]));
  }, [load]);

  const register = useCallback(async () => {
    if (!name.trim() || !locationId) {
      setRegisterError('The device needs a name and a location.');
      return;
    }
    setRegistering(true);
    setRegisterError(null);
    try {
      const res = await api.post<{ device: Device; credential: string }>('/v1/devices', {
        name: name.trim(),
        locationId,
        timeOffsetMinutes: Number(offset) || 330,
      });
      setCredential(res);
      setName('');
      toast.push('Device registered.', 'success');
      void load();
    } catch (reason: unknown) {
      setRegisterError(reason instanceof Error ? reason.message : 'The device could not be registered.');
    } finally {
      setRegistering(false);
    }
  }, [name, locationId, offset, toast, load]);

  const revoke = useCallback(
    async (deviceId: string) => {
      try {
        await api.post(`/v1/devices/${deviceId}/revoke`);
        toast.push('Device revoked.', 'success');
        void load();
      } catch (reason: unknown) {
        toast.push(reason instanceof Error ? reason.message : 'The device could not be revoked.', 'error');
      }
    },
    [toast, load],
  );

  const uploadCsv = useCallback(async () => {
    if (!csvFile || !csvDevice) {
      setUploadError('Choose a device and a file.');
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const text = await csvFile.text();
      const res = await api.post<CsvResult>('/v1/devices/csv', {
        deviceId: csvDevice,
        csv: text,
      });
      setCsvResult(res);
      toast.push('Punch file imported.', 'success');
      void load();
    } catch (reason: unknown) {
      setUploadError(reason instanceof Error ? reason.message : 'The file could not be imported.');
    } finally {
      setUploading(false);
    }
  }, [csvFile, csvDevice, toast, load]);

  const active = devices.filter((d) => !d.revoked_at);
  const quiet = active.filter((d) => !d.last_seen_at);

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Devices</h1>
        <p className="text-sm text-[var(--muted)]">
          A device posts punches; the gateway keeps every punch exactly once. A device that has not
          reported is the thing to look at first.
        </p>
      </div>

      {monitoring ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <Stat label="Devices" value={active.length} hint="Registered and not revoked" />
          <Stat
            label="Quiet"
            value={quiet.length}
            hint="No punch since it was registered"
            tone={quiet.length > 0 ? 'warning' : 'default'}
          />
          <Stat
            label="Punches today"
            value={Number(monitoring.punchesToday ?? monitoring.today ?? 0)}
            hint="Accepted by the gateway"
          />
        </div>
      ) : null}

      {credential ? (
        <Card title="The credential" subtitle="Shown once - it is stored hashed and cannot be read again">
          <p className="text-sm">
            Give this to the device and keep it: it authenticates every punch.
          </p>
          <pre className="mt-2 overflow-x-auto rounded bg-[var(--background)] p-3 text-xs">
            {credential.credential}
          </pre>
          <div className="mt-3">
            <Button variant="secondary" onClick={() => setCredential(null)}>
              I have stored it
            </Button>
          </div>
        </Card>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Register a device" subtitle="The credential is shown once">
          <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Gate 1 ZKTeco" />
          <Select
            label="Location"
            value={locationId}
            onChange={(e) => setLocationId(e.target.value)}
            options={[
              { value: '', label: 'Choose a location' },
              ...locations.map((l) => ({ value: l.id, label: l.name })),
            ]}
          />
          <Field
            label="Time offset (minutes)"
            value={offset}
            onChange={(e) => setOffset(e.target.value)}
            hint="India is 330 minutes ahead of UTC."
          />
          {registerError ? (
            <div className="mb-3">
              <ErrorBanner message={registerError} onRetry={() => void register()} />
            </div>
          ) : null}
          <Button onClick={register} loading={registering}>
            Register device
          </Button>
        </Card>

        <Card title="Import a device file" subtitle="The CSV the device exports goes through the same gateway">
          <Select
            label="Device"
            value={csvDevice}
            onChange={(e) => setCsvDevice(e.target.value)}
            options={[
              { value: '', label: 'Choose a device' },
              ...active.map((d) => ({ value: d.id, label: d.label })),
            ]}
          />
          <div className="mb-3">
            <Button variant="secondary" onClick={() => fileRef.current?.click()}>
              {csvFile ? csvFile.name : 'Choose a CSV'}
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => setCsvFile(e.target.files?.[0] ?? null)}
            />
          </div>
          {uploadError ? (
            <div className="mb-3">
              <ErrorBanner message={uploadError} onRetry={() => void uploadCsv()} />
            </div>
          ) : null}
          <Button onClick={uploadCsv} loading={uploading} disabled={!csvFile || !csvDevice}>
            Import punches
          </Button>

          {csvResult ? (
            <div className="mt-4">
              <p className="text-sm">
                Inserted {Number(csvResult.inserted ?? 0)}, deduped {Number(csvResult.deduped ?? 0)}, rejected{' '}
                {Number(csvResult.rejected ?? 0)}.
              </p>
              {Array.isArray(csvResult.rejected_punches) && csvResult.rejected_punches.length > 0 ? (
                <ul className="mt-2 space-y-1 text-xs text-[var(--danger)]">
                  {csvResult.rejected_punches.map((p, index) => (
                    <li key={index}>
                      {p.employee_code ?? '—'} {p.timestamp ?? ''}: {p.reason ?? 'rejected'}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </Card>
      </div>

      <Card title="Registered devices" subtitle="A revoked device cannot post punches any more">
        <ul className="space-y-2">
          {devices.length === 0 ? (
            <li className="text-sm text-[var(--muted)]">No device yet.</li>
          ) : null}
          {devices.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
              <div>
                <div className="text-sm font-medium">
                  {d.label}{' '}
                  {d.revoked_at ? <Badge tone="danger">revoked</Badge> : <Badge tone="success">active</Badge>}
                </div>
                <div className="text-xs text-[var(--muted)]">
                  {d.make ?? ''} {d.model ?? ''} · serial {d.serial_number} · offset{' '}
                  {d.time_offset_minutes ?? 330}m
                  {d.last_seen_at ? ` · last punch ${new Date(d.last_seen_at).toLocaleString()}` : ' · no punch yet'}
                </div>
              </div>
              {!d.revoked_at ? (
                <Button variant="secondary" size="sm" onClick={() => void revoke(d.id)}>
                  Revoke
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
