/**
 * The public contact page. It renders without JavaScript, so a person or an
 * agent that never runs a script can still reach a human.
 */
const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://d2fra7jilxrhj8.cloudfront.net';

export default function ContactPage() {
  return (
    <main style={{ maxWidth: '52rem', margin: '0 auto', padding: '3rem 1.5rem', lineHeight: 1.6 }}>
      <h1>Contact</h1>

      <p>
        HRMS is operated for each client tenant by that client&apos;s own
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
        <a href="/llms.txt">/llms.txt</a>; the API contract itself is in{' '}
        <a href="/docs/architecture/API-CONTRACT.md">docs/architecture/API-CONTRACT.md</a>.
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
