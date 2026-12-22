'use client';

/**
 * The devices page.
 *
 * A device is registered here, its credential is shown ONCE, and its punches
 * arrive either live (the device posts them) or as the CSV the device
 * exports - both through the same gateway, so a client without a working
 * device can still send their register.
 */
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { FileDropzone } from '@/components/ui/FileDropzone';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';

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

/** Minutes east of UTC, said the way a person says it. */
function offsetLabel(minutes: number): string {
  if (minutes === 330) return 'IST (UTC+5:30)';
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `UTC${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}`;
}

export default function DevicesPage() {
  const toast = useToast();

  const [devices, setDevices] = useState<Device[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [monitoring, setMonitoring] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [locationId, setLocationId] = useState('');
  const [offset, setOffset] = useState('330');
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);
  // The credential is shown once and never again: it is not stored in plain.
  const [credential, setCredential] = useState<{ device: Device; credential: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const [csvDevice, setCsvDevice] = useState('');
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [csvResult, setCsvResult] = useState<CsvResult | null>(null);

  const [revoking, setRevoking] = useState<Device | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [deviceList, monitoringResult] = await Promise.all([
        api.get<Device[]>('/v1/devices'),
        api.get<any>('/v1/devices/monitoring').catch(() => null),
      ]);
      setDevices(Array.isArray(deviceList) ? deviceList : []);
      setMonitoring(monitoringResult);
    } catch (reason: unknown) {
      setLoadError(reason instanceof Error ? reason.message : 'The devices could not be loaded.');
    } finally {
      setLoading(false);
    }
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
      setCopied(false);
      setName('');
      toast.push('Device registered.', 'success');
      void load();
    } catch (reason: unknown) {
      setRegisterError(reason instanceof Error ? reason.message : 'The device could not be registered.');
    } finally {
      setRegistering(false);
    }
  }, [name, locationId, offset, toast, load]);

  const revoke = useCallback(async () => {
    if (!revoking) return;
    setRevokeBusy(true);
    try {
      await api.post(`/v1/devices/${revoking.id}/revoke`);
      toast.push('Device revoked.', 'success');
      setRevoking(null);
      void load();
    } catch (reason: unknown) {
      toast.push(reason instanceof Error ? reason.message : 'The device could not be revoked.', 'error');
    } finally {
      setRevokeBusy(false);
    }
  }, [revoking, toast, load]);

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

  const copyCredential = useCallback(async () => {
    if (!credential) return;
    try {
      await navigator.clipboard.writeText(credential.credential);
      setCopied(true);
    } catch {
      toast.push('Copy failed - select the text and copy it by hand.', 'error');
    }
  }, [credential, toast]);

  const downloadCredential = useCallback(() => {
    if (!credential) return;
    const blob = new Blob([credential.credential], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${credential.device.label || 'device'}-credential.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [credential]);

  const active = devices.filter((d) => !d.revoked_at);
  const quiet = active.filter((d) => !d.last_seen_at);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Devices</h1>
        <p className="text-sm text-[var(--muted)]">
          A device posts punches; the gateway keeps every punch exactly once. A device that has not
          reported is the thing to look at first.
        </p>
      </div>

      {loadError ? <ErrorBanner message={loadError} onRetry={() => void load()} /> : null}

      {loading ? (
        <div className="grid gap-3 sm:grid-cols-3">
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} className="card p-5 space-y-3">
              <Skeleton className="h-3 w-1/3" />
              <Skeleton className="h-6 w-2/3" />
            </div>
          ))}
        </div>
      ) : monitoring ? (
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
            Give this to the device and keep it: it authenticates every punch. It will not be shown
            again.
          </p>
          <pre className="mt-2 overflow-x-auto rounded bg-[var(--background)] p-3 text-xs">
            {credential.credential}
          </pre>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => void copyCredential()}>
              {copied ? 'Copied' : 'Copy credential'}
            </Button>
            <Button variant="secondary" onClick={downloadCredential}>
              Download
            </Button>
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
            hint={`${offsetLabel(Number(offset) || 0)} - India is 330 minutes ahead of UTC.`}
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

        {active.length === 0 ? (
          <Card title="Import a device file" subtitle="Available after a device is registered">
            <p className="text-sm text-[var(--muted)]">Register a device first, then import its CSV here. The import uses the same gateway as live punches.</p>
          </Card>
        ) : (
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
            <FileDropzone
              file={csvFile}
              onFile={setCsvFile}
              accept=".csv,text/csv"
              prompt="Drop the device's CSV here, or click to choose one"
              hint="The file the device exports."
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
        )}
      </div>

      <Card title="Registered devices" subtitle="A revoked device cannot post punches any more">
        {loading ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-10 w-full" />)}
          </div>
        ) : devices.length === 0 ? (
          <EmptyState
            title="No device yet"
            description="Register the first device above, or send its CSV through the import card - the punches land in the same gateway."
          />
        ) : (
          <ul className="space-y-2">
            {devices.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {d.label}
                    <StatusBadge status={d.revoked_at ? 'REVOKED' : 'ACTIVE'} />
                  </div>
                  <div className="text-xs text-[var(--muted)]">
                    {d.make ?? ''} {d.model ?? ''} · serial {d.serial_number} · {offsetLabel(d.time_offset_minutes ?? 330)}
                    {d.last_seen_at ? ` · last punch ${formatDateTime(d.last_seen_at)}` : ' · no punch yet'}
                  </div>
                </div>
                {!d.revoked_at ? (
                  <Button variant="secondary" size="sm" onClick={() => setRevoking(d)}>
                    Revoke
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.label ?? 'this device'}?`}
        message="The device stops authenticating immediately: its punches will be refused until it is registered again with a new credential."
        confirmLabel="Revoke device"
        loading={revokeBusy}
        onConfirm={() => void revoke()}
        onCancel={() => setRevoking(null)}
      />
    </div>
  );
}
