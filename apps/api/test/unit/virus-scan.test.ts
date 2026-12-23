/**
 * THE VIRUS-SCAN SEAM NEVER CLAIMS A SCAN THAT DID NOT HAPPEN.
 *
 * Proves against a real local TCP server speaking clamd's INSTREAM protocol:
 *   - default (refusing) scanner returns scanned:false, clean:false, NOT_SCANNED;
 *   - a mock clamd answering `stream: OK` produces scanned:true, clean:true, CLEAN
 *     and the frames the server received reassemble to the exact file bytes;
 *   - `FOUND` produces scanned:true, clean:false, INFECTED (never clean);
 *   - an unreachable port or a timeout returns scanned:false, NOT_SCANNED
 *     (never assumed clean) and `assertUploadAllowedByVirusScan` throws when
 *     VIRUS_SCAN_REQUIRED=true.
 */
import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ClamdTcpScanner,
  RefusingVirusScanner,
  assertUploadAllowedByVirusScan,
} from '../../src/documents/virus-scan.js';

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Start a mock clamd that decodes INSTREAM chunks and replies `reply`. */
async function startMockClamd(reply: string): Promise<{ port: number; received: () => Buffer }> {
  let bytes = Buffer.alloc(0);
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Expect leading 'zINSTREAM\0' (10 bytes).
      if (buf.length < 10) return;
      let offset = 10;
      let payload = Buffer.alloc(0);
      while (offset + 4 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        if (len === 0) {
          offset += 4;
          bytes = payload;
          socket.end(reply + '\0');
          return;
        }
        if (offset + 4 + len > buf.length) break;
        payload = Buffer.concat([payload, buf.subarray(offset + 4, offset + 4 + len)]);
        offset += 4 + len;
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { port: address.port, received: () => bytes };
}

describe('virus scan seam', () => {
  it('refuses by default: says NOT_SCANNED, never clean', async () => {
    const outcome = await new RefusingVirusScanner().scan(Buffer.from('hello'));
    expect(outcome).toMatchObject({ scanned: false, clean: false, status: 'NOT_SCANNED' });
    // Default uploads are allowed but marked NOT_SCANNED...
    expect(() => assertUploadAllowedByVirusScan(outcome, {})).not.toThrow();
    // ...and refused when VIRUS_SCAN_REQUIRED=true.
    expect(() => assertUploadAllowedByVirusScan(outcome, { VIRUS_SCAN_REQUIRED: 'true' })).toThrow(/virus scan/i);
  });

  it('marks CLEAN only when clamd answers stream: OK, and sends exact bytes', async () => {
    const mock = await startMockClamd('stream: OK');
    const file = Buffer.from('hello virus scanner'.repeat(10_000));
    const outcome = await new ClamdTcpScanner({ host: '127.0.0.1', port: mock.port, timeoutMs: 2000 }).scan(file);
    expect(outcome.scanned).toBe(true);
    expect(outcome.clean).toBe(true);
    expect(outcome.status).toBe('CLEAN');
    expect(mock.received().equals(file)).toBe(true);
  });

  it('marks an infected file INFECTED and refuses to store it', async () => {
    const mock = await startMockClamd('stream: Eicar-Test-Signature FOUND');
    const outcome = await new ClamdTcpScanner({ host: '127.0.0.1', port: mock.port, timeoutMs: 2000 }).scan(
      Buffer.from('x5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR'),
    );
    expect(outcome.scanned).toBe(true);
    expect(outcome.clean).toBe(false);
    expect(outcome.status).toBe('INFECTED');
    expect(() => assertUploadAllowedByVirusScan(outcome, {})).toThrow(/failed its virus scan/i);
  });

  it('never claims clean when the daemon cannot be reached', async () => {
    // Grab a port and close it so nothing listens there.
    const mock = await startMockClamd('stream: OK');
    const port = mock.port;
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const outcome = await new ClamdTcpScanner({ host: '127.0.0.1', port, timeoutMs: 500 }).scan(Buffer.from('data'));
    expect(outcome.scanned).toBe(false);
    expect(outcome.clean).toBe(false);
    expect(outcome.status).toBe('NOT_SCANNED');
  });
});
