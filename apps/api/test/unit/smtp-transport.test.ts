/**
 * SmtpNotificationTransport and the transport factory.
 *
 * What is proved here:
 *   - missing or broken deployment configuration refuses with
 *     NotificationConfigurationError inside send() (never at build time);
 *   - a provider that was asked and refused the message fails with
 *     NotificationDeliveryError that NEVER echoes message bodies, codes, or
 *     raw SMTP replies;
 *   - the default provider binding still refuses (LoggingNotificationTransport)
 *     and providers this build does not have still refuse (Unavailable...);
 *   - 'ses' resolves the regional SES SMTP endpoint and honours TLS rules;
 *   - a REAL Nodemailer client sends over a REAL TCP socket to a minimal SMTP
 *     server speaking EHLO / AUTH LOGIN / MAIL / RCPT / DATA / QUIT, and the
 *     server receives the exact recipient, subject and body.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  buildNotificationTransport,
  LoggingNotificationTransport,
  SmtpNotificationTransport,
  UnavailableNotificationTransport,
  type NotificationMessage,
  type SmtpCreateTransportConfig,
  type SmtpMailTransporter,
} from '../../src/notifications/notification-transport.js';
import {
  NotificationConfigurationError,
  NotificationDeliveryError,
} from '../../src/notifications/notification-errors.js';

const MESSAGE: NotificationMessage = {
  id: 'n-smtp-1',
  channel: 'EMAIL',
  recipient: 'asha@example.com',
  subject: 'Your sign-in invite',
  body: 'Hello, use the invite code to sign in.',
  template: 'employee_invite',
};

const BASE_ENV: NodeJS.ProcessEnv = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '587',
  NOTIFICATION_EMAIL_FROM: 'no-reply@example.test',
};

function makeTransporterSpy(result: { messageId?: string } = { messageId: 'msg-1' }) {
  return {
    sendMail: vi.fn(async (_message: Record<string, unknown>) => result),
  };
}

describe('SmtpNotificationTransport configuration honesty', () => {
  it('buildNotificationTransport never throws at build time, even with broken config', () => {
    expect(() => buildNotificationTransport({ provider: 'smtp', env: {} })).not.toThrow();
    expect(() => buildNotificationTransport({ provider: 'ses', env: {} })).not.toThrow();
    expect(() =>
      new SmtpNotificationTransport({ provider: 'smtp', env: { SMTP_PORT: 'bogus' } }),
    ).not.toThrow();
  });

  it('missing SMTP_HOST for smtp refuses on send() with NotificationConfigurationError naming SMTP_HOST and NOTIFICATION_PROVIDER', async () => {
    const sendMail = makeTransporterSpy().sendMail;
    const transport = buildNotificationTransport({
      provider: 'smtp',
      env: { NOTIFICATION_EMAIL_FROM: 'no-reply@example.test', SMTP_PASS: 'x', SMTP_USER: 'u' },
      transporter: { sendMail },
    });
    expect(transport).toBeInstanceOf(SmtpNotificationTransport);

    const err = await transport.send(MESSAGE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationConfigurationError);
    expect((err as Error).message).toContain('SMTP_HOST');
    expect((err as Error).message).toContain('NOTIFICATION_PROVIDER');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('missing sender address refuses with NotificationConfigurationError naming NOTIFICATION_EMAIL_FROM and SMTP_FROM', async () => {
    const sendMail = makeTransporterSpy().sendMail;
    const transport = new SmtpNotificationTransport({
      provider: 'smtp',
      env: { SMTP_HOST: 'smtp.example.test' },
      transporter: { sendMail },
    });
    const err = await transport.send(MESSAGE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationConfigurationError);
    expect((err as Error).message).toContain('NOTIFICATION_EMAIL_FROM');
    expect((err as Error).message).toContain('SMTP_FROM');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('sender address falls back NOTIFICATION_EMAIL_FROM -> SMTP_FROM -> MAIL_FROM (first non-empty)', async () => {
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [
        { ...BASE_ENV, NOTIFICATION_EMAIL_FROM: '  first@example.test ', SMTP_FROM: 'second@example.test', MAIL_FROM: 'third@example.test' },
        'first@example.test',
      ],
      [
        { ...BASE_ENV, NOTIFICATION_EMAIL_FROM: '   ', SMTP_FROM: ' second@example.test ', MAIL_FROM: 'third@example.test' },
        'second@example.test',
      ],
      [{ SMTP_HOST: 'smtp.example.test', MAIL_FROM: ' third@example.test ' }, 'third@example.test'],
    ];
    for (const [env, expectedFrom] of cases) {
      const spy = makeTransporterSpy();
      const transport = new SmtpNotificationTransport({ provider: 'smtp', env, transporter: spy });
      await transport.send(MESSAGE);
      expect(spy.sendMail.mock.calls[0]![0]).toMatchObject({ from: expectedFrom });
    }
  });

  it('SMTP_USER without SMTP_PASS refuses with NotificationConfigurationError naming SMTP_PASS and never sends auth', async () => {
    const spy = makeTransporterSpy();
    const transport = new SmtpNotificationTransport({
      provider: 'smtp',
      env: { ...BASE_ENV, SMTP_USER: 'smtp-user', SMTP_PASS: '' },
      transporter: spy,
    });
    const err = await transport.send(MESSAGE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationConfigurationError);
    expect((err as Error).message).toContain('SMTP_PASS');
    expect(spy.sendMail).not.toHaveBeenCalled();
  });

  it('invalid SMTP_PORT values refuse with NotificationConfigurationError naming SMTP_PORT', async () => {
    for (const bad of ['abc', '0', '-1', '70000', '587.5', '58 7']) {
      const spy = makeTransporterSpy();
      const transport = new SmtpNotificationTransport({
        provider: 'smtp',
        env: { ...BASE_ENV, SMTP_PORT: bad },
        transporter: spy,
      });
      const err = await transport.send(MESSAGE).catch((e: unknown) => e);
      expect(err, `SMTP_PORT=${bad}`).toBeInstanceOf(NotificationConfigurationError);
      expect((err as Error).message).toContain('SMTP_PORT');
      expect(spy.sendMail).not.toHaveBeenCalled();
    }
  });

  it('default provider and unimplemented providers still refuse instead of faking delivery', async () => {
    for (const provider of ['', 'log', 'logging']) {
      const transport = buildNotificationTransport({ provider });
      expect(transport).toBeInstanceOf(LoggingNotificationTransport);
      await expect(transport.send(MESSAGE)).rejects.toBeInstanceOf(NotificationConfigurationError);
    }
    for (const provider of ['gupshup', 'msg91']) {
      const transport = buildNotificationTransport({ provider });
      expect(transport).toBeInstanceOf(UnavailableNotificationTransport);
      await expect(transport.send(MESSAGE)).rejects.toBeInstanceOf(NotificationConfigurationError);
    }
    // env-sourced default also refuses when NOTIFICATION_PROVIDER is unset.
    const fromEnv = buildNotificationTransport({ env: {} });
    expect(fromEnv).toBeInstanceOf(LoggingNotificationTransport);
  });
});

describe('SmtpNotificationTransport connection config and TLS rules', () => {
  function captureConfig(env: NodeJS.ProcessEnv, provider = 'smtp') {
    const configs: SmtpCreateTransportConfig[] = [];
    const spy = makeTransporterSpy({ messageId: 'captured-1' });
    const transport = new SmtpNotificationTransport({
      provider,
      env,
      createTransporter: (config) => {
        configs.push(config);
        return spy;
      },
    });
    return { transport, configs, spy };
  }

  it('ses defaults host to email-smtp.<region>.amazonaws.com from SES_REGION, AWS_REGION, or ap-south-1', async () => {
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{ SES_REGION: 'us-east-1', AWS_REGION: 'ap-south-1' }, 'email-smtp.us-east-1.amazonaws.com'],
      [{ AWS_REGION: 'eu-west-1' }, 'email-smtp.eu-west-1.amazonaws.com'],
      [{}, 'email-smtp.ap-south-1.amazonaws.com'],
      [{ SMTP_HOST: '  smtp.custom-ses.example.test  ', AWS_REGION: 'us-east-1' }, 'smtp.custom-ses.example.test'],
    ];
    for (const [partial, expectedHost] of cases) {
      const { transport, configs, spy } = captureConfig({
        ...partial,
        NOTIFICATION_EMAIL_FROM: 'ses-from@example.test',
      }, 'ses');
      const res = await transport.send(MESSAGE);
      expect(res).toEqual({ providerMessageId: 'captured-1' });
      expect(configs).toHaveLength(1);
      expect(configs[0]!.host).toBe(expectedHost);
      expect(spy.sendMail).toHaveBeenCalledTimes(1);
    }
  });

  it('port 587 uses STARTTLS (secure:false, requireTLS:true) and port 465 uses implicit TLS (secure:true, requireTLS:false)', async () => {
    const on587 = captureConfig({ ...BASE_ENV, SMTP_USER: 'user', SMTP_PASS: 'secret' });
    await on587.transport.send(MESSAGE);
    expect(on587.configs[0]).toEqual({
      host: 'smtp.example.test',
      port: 587,
      secure: false,
      requireTLS: true,
      connectionTimeout: 10_000,
      socketTimeout: 20_000,
      auth: { user: 'user', pass: 'secret' },
    });
    expect((on587.configs[0] as unknown as Record<string, unknown>).rejectUnauthorized).not.toBe(false);

    const on465 = captureConfig({ ...BASE_ENV, SMTP_PORT: '465' });
    await on465.transport.send(MESSAGE);
    expect(on465.configs[0]).toEqual({
      host: 'smtp.example.test',
      port: 465,
      secure: true,
      requireTLS: false,
      connectionTimeout: 10_000,
      socketTimeout: 20_000,
    });

    const defaultPort = captureConfig({ SMTP_HOST: 'smtp.example.test', NOTIFICATION_EMAIL_FROM: 'from@example.test' });
    await defaultPort.transport.send(MESSAGE);
    expect(defaultPort.configs[0]!.port).toBe(587);
    expect(defaultPort.configs[0]!.requireTLS).toBe(true);
  });

  it('SMTP_SECURE explicit override works only for true/false', async () => {
    const forced = captureConfig({ ...BASE_ENV, SMTP_SECURE: 'true' });
    await forced.transport.send(MESSAGE);
    expect(forced.configs[0]!.secure).toBe(true);
    expect(forced.configs[0]!.requireTLS).toBe(false);

    const plain = captureConfig({ ...BASE_ENV, SMTP_PORT: '587', SMTP_SECURE: 'false' });
    await plain.transport.send(MESSAGE);
    expect(plain.configs[0]!.secure).toBe(false);
    expect(plain.configs[0]!.requireTLS).toBe(false);
  });
});

describe('SmtpNotificationTransport send() behaviour', () => {
  it('returns only a real non-empty providerMessageId and passes plain text mail fields', async () => {
    const spy = makeTransporterSpy({ messageId: 'real-id-123' });
    const transport = new SmtpNotificationTransport({
      provider: 'smtp',
      env: { ...BASE_ENV, SMTP_USER: 'smtp-user', SMTP_PASS: 'smtp-pass' },
      transporter: spy,
    });
    const result = await transport.send(MESSAGE);
    expect(result).toEqual({ providerMessageId: 'real-id-123' });
    expect(spy.sendMail).toHaveBeenCalledTimes(1);
    expect(spy.sendMail.mock.calls[0]![0]).toEqual({
      from: 'no-reply@example.test',
      to: 'asha@example.com',
      subject: 'Your sign-in invite',
      text: 'Hello, use the invite code to sign in.',
    });
  });

  it('never invents a providerMessageId when the provider returns none, and defaults a null subject', async () => {
    const spy = makeTransporterSpy({});
    const transport = new SmtpNotificationTransport({
      provider: 'smtp',
      env: BASE_ENV,
      transporter: spy,
    });
    const result = await transport.send({ ...MESSAGE, subject: null });
    expect(result).toEqual({});
    expect('providerMessageId' in result).toBe(false);
    expect(spy.sendMail.mock.calls[0]![0]).toMatchObject({ subject: '(no subject)' });
  });

  it('rejects an invalid recipient with NotificationDeliveryError before touching SMTP', async () => {
    for (const bad of ['', '   ', 'not-an-email', 'a@b']) {
      const spy = makeTransporterSpy();
      const transport = new SmtpNotificationTransport({
        provider: 'smtp',
        env: BASE_ENV,
        transporter: spy,
      });
      await expect(transport.send({ ...MESSAGE, recipient: bad })).rejects.toBeInstanceOf(
        NotificationDeliveryError,
      );
      expect(spy.sendMail).not.toHaveBeenCalled();
    }
  });

  it('sendMail rejection throws NotificationDeliveryError with safe code and NEVER echoes body or invite code', async () => {
    const secretCode = 'INVITE-CODE-99AA-BB88';
    const secretBody = `Confidential body carrying ${secretCode}`;
    const echoError = Object.assign(
      new Error(`550 5.7.1 Message rejected: DATA=${secretBody} COMMAND=RCPT TO`),
      { code: 'EENVELOPE', responseCode: 550 },
    );
    const spy: SmtpMailTransporter = {
      sendMail: vi.fn(async () => {
        throw echoError;
      }),
    };
    const transport = new SmtpNotificationTransport({
      provider: 'smtp',
      env: BASE_ENV,
      transporter: spy,
    });
    const err = await transport.send({ ...MESSAGE, body: secretBody }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationDeliveryError);
    expect(err).not.toBeInstanceOf(NotificationConfigurationError);
    const message = (err as Error).message;
    expect(message).toContain('550');
    expect(message).not.toContain(secretBody);
    expect(message).not.toContain(secretCode);
    expect(message).not.toContain('Confidential');
  });
});

/**
 * A minimal, real TCP SMTP server for proving Nodemailer end-to-end without a
 * mail provider or any network beyond 127.0.0.1.
 */
interface WireServer {
  port: number;
  close(): Promise<void>;
  messages: string[];
  mailFrom: string[];
  rcptTo: string[];
  authUsers: string[];
  authPasses: string[];
  rejectNextMail: { code: number; text: string } | null;
}

async function startWireSmtpServer(): Promise<WireServer> {
  const sockets = new Set<net.Socket>();
  const state: WireServer = {
    port: 0,
    messages: [],
    mailFrom: [],
    rcptTo: [],
    authUsers: [],
    authPasses: [],
    rejectNextMail: null,
    close: async () => {
      for (const s of sockets) s.destroy();
      if (!server.listening) return;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);

    let buffer = '';
    let inData = false;
    let authStep: 'none' | 'user' | 'pass' | 'plain-line' = 'none';
    let pendingUser = '';
    let closed = false;

    const write = (line: string) => {
      if (!closed && !socket.destroyed) socket.write(line);
    };

    const handleCommand = (rawLine: string) => {
      if (authStep === 'user') {
        pendingUser = Buffer.from(rawLine.trim(), 'base64').toString('utf8');
        authStep = 'pass';
        write('334 UGFzc3dvcmQ6\r\n'); // "Password:"
        return;
      }
      if (authStep === 'pass') {
        const pass = Buffer.from(rawLine.trim(), 'base64').toString('utf8');
        state.authUsers.push(pendingUser);
        state.authPasses.push(pass);
        authStep = 'none';
        write('235 Authentication successful\r\n');
        return;
      }
      if (authStep === 'plain-line') {
        authStep = 'none';
        const decoded = Buffer.from(rawLine.trim(), 'base64').toString('utf8').split('\0');
        state.authUsers.push(decoded[1] ?? '');
        state.authPasses.push(decoded[2] ?? '');
        write('235 Authentication successful\r\n');
        return;
      }

      const upper = rawLine.toUpperCase();
      if (upper.startsWith('EHLO')) {
        write('250-localhost\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n');
      } else if (upper.startsWith('HELO')) {
        write('250 localhost\r\n');
      } else if (upper === 'AUTH LOGIN' || upper.startsWith('AUTH LOGIN ')) {
        const inline = rawLine.slice(10).trim();
        if (inline) {
          pendingUser = Buffer.from(inline, 'base64').toString('utf8');
          authStep = 'pass';
          write('334 UGFzc3dvcmQ6\r\n');
        } else {
          authStep = 'user';
          write('334 VXNlcm5hbWU6\r\n'); // "Username:"
        }
      } else if (upper.startsWith('AUTH PLAIN')) {
        const inline = rawLine.slice(10).trim();
        if (inline) {
          const decoded = Buffer.from(inline, 'base64').toString('utf8').split('\0');
          state.authUsers.push(decoded[1] ?? '');
          state.authPasses.push(decoded[2] ?? '');
          write('235 Authentication successful\r\n');
        } else {
          authStep = 'plain-line';
          write('334 \r\n');
        }
      } else if (upper.startsWith('MAIL FROM:')) {
        if (state.rejectNextMail) {
          const r = state.rejectNextMail;
          state.rejectNextMail = null;
          write(`${r.code} ${r.text}\r\n`);
          return;
        }
        state.mailFrom.push(rawLine.slice(10).trim());
        write('250 2.1.0 Ok\r\n');
      } else if (upper.startsWith('RCPT TO:')) {
        if (state.rejectNextMail) {
          const r = state.rejectNextMail;
          state.rejectNextMail = null;
          write(`${r.code} ${r.text}\r\n`);
          return;
        }
        state.rcptTo.push(rawLine.slice(8).trim());
        write('250 2.1.1 Ok\r\n');
      } else if (upper === 'DATA') {
        inData = true;
        write('354 End data with <CRLF>.<CRLF>\r\n');
      } else if (upper === 'QUIT') {
        write('221 Bye\r\n');
        closed = true;
        socket.end();
      } else if (upper === 'NOOP' || upper === 'RSET') {
        write('250 OK\r\n');
      } else {
        write('250 OK\r\n');
      }
    };

    const pump = () => {
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          state.messages.push(buffer.slice(0, end + 5));
          buffer = buffer.slice(end + 5);
          inData = false;
          write('250 2.0.0 Ok: queued as TESTMSG42\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        handleCommand(line);
      }
    };

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      try {
        pump();
      } catch {
        socket.destroy();
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
    });

    write('220 localhost ESMTP test-wire\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  state.port = (server.address() as AddressInfo).port;
  return state;
}

describe('SmtpNotificationTransport over a real TCP SMTP dialogue', () => {
  let server: WireServer | undefined;

  afterAll(async () => {
    await server?.close();
    server = undefined;
  });

  it('real Nodemailer authenticates and delivers recipient, subject and plain text body', async () => {
    server = await startWireSmtpServer();
    try {
      const transport = buildNotificationTransport({
        provider: 'smtp',
        env: {
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(server.port),
          SMTP_USER: 'wire-user',
          SMTP_PASS: 'wire-pass',
          NOTIFICATION_EMAIL_FROM: 'hrms-invites@example.test',
        },
      });
      expect(transport).toBeInstanceOf(SmtpNotificationTransport);

      const wireMessage: NotificationMessage = {
        id: 'wire-1',
        channel: 'EMAIL',
        recipient: 'employee.wire@example.test',
        subject: 'Wire SMTP Subject Check',
        body: 'Wire SMTP plain body with INVITE-CODE-1234.',
        template: 'employee_invite',
      };
      const result = await transport.send(wireMessage);

      expect(typeof result.providerMessageId).toBe('string');
      expect(result.providerMessageId!.length).toBeGreaterThan(0);

      // Give QUIT/close a tick to settle before reading captured state.
      expect(server.authUsers).toContain('wire-user');
      expect(server.authPasses).toContain('wire-pass');
      expect(server.mailFrom.some((m) => m.includes('hrms-invites@example.test'))).toBe(true);
      expect(server.rcptTo.some((r) => r.includes('employee.wire@example.test'))).toBe(true);
      expect(server.messages).toHaveLength(1);
      const raw = server.messages[0]!;
      expect(raw).toContain('Subject: Wire SMTP Subject Check');
      expect(raw.toLowerCase()).toContain('to: employee.wire@example.test');
      expect(raw).toContain('Wire SMTP plain body with INVITE-CODE-1234.');
      expect(raw).not.toContain('Content-Type: text/html');
    } finally {
      await server.close();
      server = undefined;
    }
  }, 20_000);

  it('a real SMTP 550 recipient rejection surfaces as NotificationDeliveryError with code, never raw reply', async () => {
    server = await startWireSmtpServer();
    try {
      server.rejectNextMail = {
        code: 550,
        text: '5.1.1 No such user; rejected body secret-payload-xyz',
      };
      const transport = buildNotificationTransport({
        provider: 'smtp',
        env: {
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(server.port),
          NOTIFICATION_EMAIL_FROM: 'hrms-invites@example.test',
        },
      });

      const err = await transport
        .send({ ...MESSAGE, recipient: 'nobody@example.test', body: 'secret-payload-xyz' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotificationDeliveryError);
      expect((err as Error).message).toContain('550');
      expect((err as Error).message).not.toContain('secret-payload-xyz');
      expect((err as Error).message).not.toContain('No such user');
      expect(server.messages).toHaveLength(0);
    } finally {
      await server.close();
      server = undefined;
    }
  }, 20_000);
});
