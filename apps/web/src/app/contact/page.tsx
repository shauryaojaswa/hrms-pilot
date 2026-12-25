/**
 * The public contact page. It renders without JavaScript, so a person or an
 * agent that never runs a script can still reach a human.
 */
const PROSE =
  'mx-auto max-w-3xl px-6 py-12 text-sm leading-relaxed text-[var(--text)] ' +
  '[&_h1]:text-2xl [&_h1]:font-semibold ' +
  '[&_h2]:mt-8 [&_h2]:text-lg [&_h2]:font-semibold ' +
  '[&_p]:mt-3 [&_p]:max-w-[75ch] ' +
  '[&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5 ' +
  '[&_li]:max-w-[75ch] ' +
  '[&_a]:text-[var(--accent)] [&_a]:underline ' +
  '[&_strong]:font-semibold';

function TrustStrip() {
  return (
    <div className="mt-5 flex flex-wrap gap-2 text-xs">
      {['Your data stays in India', 'Maker-checker on every payment', 'Every rupee traceable'].map(
        (line) => (
          <span
            key={line}
            className="inline-flex items-center rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-[var(--muted)]"
          >
            {line}
          </span>
        ),
      )}
    </div>
  );
}

export default function ContactPage() {
  return (
    <main className={PROSE}>
      <h1>Contact</h1>
      <TrustStrip />

      <p>
        hrlance is operated for each client tenant by that client&apos;s own
        administrator. A user of a deployed instance should ask their
        administrator for access; an administrator who needs the platform
        owner should write to the address below.
      </p>

      <h2>Platform owner</h2>
      <ul>
        <li>
          <strong>Email:</strong>{' '}
          <a href="mailto:support@hrhq.example">support@hrhq.example</a>
        </li>
        <li>
          <strong>Security reports:</strong>{' '}
          <a href="mailto:security@hrhq.example">security@hrhq.example</a>
        </li>
      </ul>

      <h2>For AI agents</h2>
      <p>
        The quickest answer to a question about the API is{' '}
        <a href="/llms.txt">/llms.txt</a>; the API contract itself is at{' '}
        <a href="https://github.com/shauryaojaswa/hrms-pilot/blob/main/docs/architecture/API-CONTRACT.md">
          docs/architecture/API-CONTRACT.md
        </a>
        .
        Authentication is by signed session: an agent that needs tenant data
        needs a session, and a session is issued to a signed-in human through
        the hosted identity provider.
      </p>

      <h2>Response times</h2>
      <p>
        A security report is acknowledged within one working day. A support
        question about a running instance is answered in the order the
        month-end calendar requires; the alarm-ownership rules are published
        in the deployment runbook.
      </p>

      <h2>Other pages</h2>
      <ul>
        <li>
          <a href="/about">About</a>
        </li>
        <li>
          <a href="/privacy">Privacy notice</a>
        </li>
        <li>
          <a href="/llms.txt">Agent guide (llms.txt)</a>
        </li>
      </ul>
    </main>
  );
}
