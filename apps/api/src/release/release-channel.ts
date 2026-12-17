import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';

export interface ReleaseDelivery {
  tenantId: string;
  employeeId: string;
  runId: string;
  recipient: string;
  subject: string;
  body: string;
  channel: 'EMAIL' | 'FILE' | 'NOOP' | 'SMTP';
}

export interface DeliveryAdapter {
  readonly name: string;
  send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }>;
}

export class NoopDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'noop';
  async send(): Promise<{ providerMessageId?: string }> {
    return { providerMessageId: `noop-${Date.now()}` };
  }
}

export class FileDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'file';
  private readonly root: string;
  constructor(root?: string) {
    this.root = root ?? process.env.DOCUMENT_STORE_PATH ?? 'D:/code/cache/temp/opencode/hrms-payslips';
  }
  async send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }> {
    await fs.mkdir(this.root, { recursive: true });
    const file = path.join(this.root, `${d.tenantId}-${d.runId}-${d.employeeId}.html`);
    await fs.writeFile(file, d.body, 'utf8');
    return { providerMessageId: `file-${d.employeeId}` };
  }
}

export class SmtpDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'smtp';
  private readonly host: string;
  private readonly port: number;
  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }
  async send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port }, () => {
        const lines = [
          `EHLO hrms`,
          `MAIL FROM:<noreply@hrms>`,
          `RCPT TO:<${d.recipient}>`,
          `DATA`,
          `${d.subject}\r\n\r\n${d.body}\r\n.`,
          `QUIT`,
        ];
        let step = 0;
        socket.write(lines[0] + '\r\n');
        socket.on('data', (chunk) => {
          const text = chunk.toString();
          if (text.startsWith('2') || text.startsWith('3')) {
            step += 1;
            if (step < lines.length) {
              socket.write(lines[step] + '\r\n');
            } else {
              socket.end();
              resolve({ providerMessageId: `smtp-${Date.now()}` });
            }
          } else {
            socket.end();
            reject(new Error(`SMTP error: ${text.trim().slice(0, 200)}`));
          }
        });
      });
      socket.on('error', (err) => reject(err));
      socket.setTimeout(10000, () => {
        socket.destroy();
        reject(new Error('SMTP timeout'));
      });
    });
  }
}

export function buildAdapter(channel: string): DeliveryAdapter {
  if (channel === 'SMTP' || channel === 'EMAIL') {
    const host = process.env.SMTP_HOST;
    if (host) {
      const port = Number(process.env.SMTP_PORT ?? 587);
      return new SmtpDeliveryAdapter(host, port);
    }
    return new FileDeliveryAdapter();
  }
  if (channel === 'FILE') return new FileDeliveryAdapter();
  return new NoopDeliveryAdapter();
}
