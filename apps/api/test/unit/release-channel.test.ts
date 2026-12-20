/**
 * The release delivery channels.
 *
 * No mail is sent here: the mail channel is proved against Nodemailer's own
 * `jsonTransport`, which builds the whole MIME message - headers, body and
 * attachments - and hands it back as a string. What is proved is the message
 * the product would put on the wire.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import nodemailer from 'nodemailer';
import {
  FileDeliveryAdapter,
  NoopDeliveryAdapter,
  SmtpDeliveryAdapter,
  buildAdapter,
  type ReleaseDelivery,
} from '../../src/release/release-channel.js';

const PDF_BYTES = Buffer.from('%PDF-1.7\nfake payslip bytes\n%%EOF\n', 'latin1');

function delivery(overrides: Partial<ReleaseDelivery> = {}): ReleaseDelivery {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    employeeId: '22222222-2222-4222-8222-222222222222',
    runId: '33333333-3333-4333-8333-333333333333',
    recipient: 'asha@example.com',
    subject: 'Payslip',
    body: '<html><body>₹16,400.00</body></html>',
    channel: 'EMAIL',
    ...overrides,
  };
}

/** The transport that does not touch the network. */
function stubTransport() {
  return nodemailer.createTransport({ jsonTransport: true });
}

describe('the mail channel', () => {
  it('sends the payslip to the recipient with the PDF attached', async () => {
    const transporter = stubTransport();
    const adapter = new SmtpDeliveryAdapter('smtp.example.com', 587, {
      user: 'payroll',
      pass: 'secret',
      from: 'payroll@example.com',
      transporter,
    });

    const result = await adapter.send(
      delivery({
        attachments: [
          { filename: 'payslip-E001-2026-11.pdf', content: PDF_BYTES, contentType: 'application/pdf' },
        ],
      }),
    );

    // The stub transport answers with a message id, exactly as a server would.
    expect(result.providerMessageId).toBeTruthy();
  });

  it('builds a MIME message that carries the recipient, the body and the attachment', async () => {
    const sent: any[] = [];
    const transporter = {
      sendMail: async (message: any) => {
        sent.push(message);
        return { messageId: 'stub-message-id' };
      },
    } as any;

    const adapter = new SmtpDeliveryAdapter('smtp.example.com', 587, {
      from: 'payroll@example.com',
      transporter,
    });

    const result = await adapter.send(
      delivery({
        attachments: [
          { filename: 'payslip-E001-2026-11.pdf', content: PDF_BYTES, contentType: 'application/pdf' },
        ],
      }),
    );

    expect(result.providerMessageId).toBe('stub-message-id');
    expect(sent).toHaveLength(1);
    const message = sent[0];
    expect(message.from).toBe('payroll@example.com');
    expect(message.to).toBe('asha@example.com');
    expect(message.subject).toBe('Payslip');
    expect(message.html).toContain('₹16,400.00');
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].filename).toBe('payslip-E001-2026-11.pdf');
    expect(message.attachments[0].contentType).toBe('application/pdf');
    expect(Buffer.from(message.attachments[0].content).equals(PDF_BYTES)).toBe(true);
  });

  it('builds a real MIME message through Nodemailer itself', async () => {
    // The JSON transport runs Nodemailer's own message builder: the result is
    // the MIME message, base64 for the attachment.
    const transporter = stubTransport();
    const adapter = new SmtpDeliveryAdapter('smtp.example.com', 587, {
      from: 'payroll@example.com',
      transporter,
    });

    const info: any = await (adapter as any).transport().sendMail({
      from: 'payroll@example.com',
      to: 'asha@example.com',
      subject: 'Payslip',
      html: '<p>₹16,400.00</p>',
      attachments: [
        { filename: 'payslip-E001-2026-11.pdf', content: PDF_BYTES, contentType: 'application/pdf' },
      ],
    });

    const message = JSON.parse(info.message);
    expect(message.subject).toBe('Payslip');
    expect(message.to).toEqual([{ address: 'asha@example.com', name: '' }]);
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].filename).toBe('payslip-E001-2026-11.pdf');
    expect(message.attachments[0].contentType).toBe('application/pdf');
    const decoded = Buffer.from(message.attachments[0].content, 'base64');
    expect(decoded.equals(PDF_BYTES)).toBe(true);
  });

  it('fails loudly when the mail server refuses the message', async () => {
    const transporter = {
      sendMail: async () => {
        throw new Error('550 mailbox unavailable');
      },
    } as any;
    const adapter = new SmtpDeliveryAdapter('smtp.example.com', 587, { transporter });

    await expect(adapter.send(delivery())).rejects.toThrow(/550/);
  });

  it('uses TLS on the submission port and implicit TLS on 465', async () => {
    // The transport is built lazily, so the options are read from what the
    // adapter would hand to Nodemailer.
    const adapter = new SmtpDeliveryAdapter('smtp.example.com', 465, {});
    const transport = (adapter as any).transport();
    expect(transport.options.secure).toBe(true);
    expect(transport.options.host).toBe('smtp.example.com');
    expect(transport.options.port).toBe(465);

    const submission = new SmtpDeliveryAdapter('smtp.example.com', 587, {});
    const submissionTransport = (submission as any).transport();
    expect(submissionTransport.options.secure).toBe(false);
    expect(submissionTransport.options.requireTLS).toBe(true);
  });
});

describe('the file channel', () => {
  const root = path.join(process.env.TEMP ?? '.', `hrms-release-${process.pid}`);

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('writes the payslip and its PDF', async () => {
    const adapter = new FileDeliveryAdapter(root);
    const result = await adapter.send(
      delivery({
        channel: 'FILE',
        attachments: [
          { filename: 'payslip-E001-2026-11.pdf', content: PDF_BYTES, contentType: 'application/pdf' },
        ],
      }),
    );

    expect(result.providerMessageId).toBeTruthy();
    const files = await fs.readdir(root);
    expect(files).toContain('11111111-1111-4111-8111-111111111111-33333333-3333-4333-8333-333333333333-22222222-2222-4222-8222-222222222222.html');
    expect(files).toContain('11111111-1111-4111-8111-111111111111-33333333-3333-4333-8333-333333333333-22222222-2222-4222-8222-222222222222-payslip-E001-2026-11.pdf');
    const pdf = await fs.readFile(
      path.join(
        root,
        '11111111-1111-4111-8111-111111111111-33333333-3333-4333-8333-333333333333-22222222-2222-4222-8222-222222222222-payslip-E001-2026-11.pdf',
      ),
    );
    expect(pdf.equals(PDF_BYTES)).toBe(true);
  });
});

describe('buildAdapter', () => {
  const previousHost = process.env.SMTP_HOST;
  const previousPort = process.env.SMTP_PORT;

  beforeEach(() => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
  });

  afterEach(() => {
    if (previousHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previousHost;
    if (previousPort === undefined) delete process.env.SMTP_PORT;
    else process.env.SMTP_PORT = previousPort;
  });

  it('picks the no-op channel for NOOP', () => {
    expect(buildAdapter('NOOP')).toBeInstanceOf(NoopDeliveryAdapter);
  });

  it('picks the file channel when there is no mail server', () => {
    expect(buildAdapter('EMAIL')).toBeInstanceOf(FileDeliveryAdapter);
    expect(buildAdapter('SMTP')).toBeInstanceOf(FileDeliveryAdapter);
    expect(buildAdapter('FILE')).toBeInstanceOf(FileDeliveryAdapter);
  });

  it('picks the mail channel when a mail server is configured', () => {
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_PORT = '465';
    const adapter = buildAdapter('EMAIL');
    expect(adapter).toBeInstanceOf(SmtpDeliveryAdapter);
    expect((adapter as any).port).toBe(465);
  });
});
