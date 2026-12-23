/**
 * THE VIRUS-SCAN SEAM, WITH A REFUSING DEFAULT.
 *
 * The default scanner never says a file is clean. It says `scanned: false`,
 * because nobody scanned it — and `virus_scan_status` on the document row
 * stays `NOT_SCANNED`. Only a scanner that actually answered the ClamAV
 * daemon and received `stream: OK` can produce `scanned: true, clean: true`.
 *
 * The adapter speaks clamd's TCP `INSTREAM` protocol directly over Node's
 * `net` module: no dependency, no binary shell-out, and every failure mode
 * (refused connection, timeout, malformed or missing reply) resolves to
 * `scanned: false` rather than "assume clean".
 */
import { createConnection } from 'node:net';
import { BadRequestException } from '@nestjs/common';

export const VIRUS_SCANNER = Symbol('VIRUS_SCANNER');

export type VirusScanStatus = 'CLEAN' | 'INFECTED' | 'NOT_SCANNED';

export interface VirusScanOutcome {
  /** True ONLY when a scanner actually answered about this file. */
  scanned: boolean;
  /** True ONLY when `scanned` is true and the daemon said OK. */
  clean: boolean;
  engine: string;
  detail: string;
  status: VirusScanStatus;
}

export interface VirusScanner {
  readonly name: string;
  scan(buffer: Buffer): Promise<VirusScanOutcome>;
}

export class RefusingVirusScanner implements VirusScanner {
  readonly name = 'none';

  async scan(_buffer?: Buffer): Promise<VirusScanOutcome> {
    return {
      scanned: false,
      clean: false,
      engine: 'none',
      detail: 'No virus scanner is configured; this file was NOT scanned for malware.',
      status: 'NOT_SCANNED',
    };
  }
}

export interface ClamdOptions {
  host: string;
  port: number;
  timeoutMs?: number;
}

/** Refuse uploads outright when `VIRUS_SCAN_REQUIRED=true` and no scan happened. */
export function assertUploadAllowedByVirusScan(
  outcome: VirusScanOutcome,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (outcome.scanned && !outcome.clean) {
    throw new BadRequestException('the file failed its virus scan and was not stored');
  }
  if (!outcome.scanned && String(env.VIRUS_SCAN_REQUIRED ?? '').toLowerCase() === 'true') {
    throw new BadRequestException('a virus scan is required before storing a document, and no virus scanner answered');
  }
}

export class ClamdTcpScanner implements VirusScanner {
  readonly name = 'clamd';
  private readonly timeoutMs: number;

  constructor(private readonly options: ClamdOptions) {
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
  }

  scan(buffer: Buffer): Promise<VirusScanOutcome> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: VirusScanOutcome) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(outcome);
      };
      const notScanned = (detail: string) => ({
        scanned: false,
        clean: false,
        engine: this.name,
        detail,
        status: 'NOT_SCANNED' as const,
      });

      const socket = createConnection({ host: this.options.host, port: this.options.port });
      socket.setTimeout(this.timeoutMs);
      const chunks: Buffer[] = [];
      socket.on('timeout', () => finish(notScanned('clamd did not answer before the scan timed out')));
      socket.on('error', () => finish(notScanned('clamd could not be reached')));
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => {
        const reply = Buffer.concat(chunks).toString('utf8').replace(/\0+$/g, '').trim();
        if (/^stream: OK$/i.test(reply)) {
          finish({ scanned: true, clean: true, engine: this.name, detail: 'clamd reported the stream clean', status: 'CLEAN' });
        } else if (/ FOUND$/i.test(reply)) {
          // Never carry the daemon's raw string beyond its signature name.
          const signature = reply.replace(/^stream:\s*/i, '').replace(/\s+FOUND$/i, '').slice(0, 80);
          finish({
            scanned: true,
            clean: false,
            engine: this.name,
            detail: `clamd detected malware (${signature})`,
            status: 'INFECTED',
          });
        } else {
          finish(notScanned('clamd returned a response that was not OK'));
        }
      });

      socket.on('connect', () => {
        try {
          socket.write('zINSTREAM\0');
          for (let offset = 0; offset < buffer.length; offset += 65_536) {
            const slice = buffer.subarray(offset, Math.min(offset + 65_536, buffer.length));
            const length = Buffer.alloc(4);
            length.writeUInt32BE(slice.length, 0);
            socket.write(length);
            socket.write(slice);
          }
          const end = Buffer.alloc(4);
          end.writeUInt32BE(0, 0);
          socket.end(end);
        } catch {
          finish(notScanned('clamd stream could not be sent'));
        }
      });
    });
  }
}

export function scannerFromEnv(env: NodeJS.ProcessEnv = process.env): VirusScanner {
  const host = String(env.CLAMAV_HOST ?? '').trim();
  if (!host) return new RefusingVirusScanner();
  const port = Number(env.CLAMAV_PORT ?? 3310);
  const timeoutMs = Number(env.CLAMAV_TIMEOUT_MS ?? 10_000);
  return new ClamdTcpScanner({
    host,
    port: Number.isInteger(port) && port > 0 && port < 65_536 ? port : 3310,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000,
  });
}
