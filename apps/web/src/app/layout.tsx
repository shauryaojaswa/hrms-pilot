import type { Metadata } from 'next';
import { headers } from 'next/headers';
import localFont from 'next/font/local';
import './globals.css';
import { AppShell } from '@/components/layout/AppShell';
import { SessionRequired } from '@/components/layout/SessionRequired';
import { sessionState } from '@/lib/server-session';

/**
 * Type: Inter for Latin, Noto Sans Devanagari as the fallback family.
 *
 * Both are self-hosted from this repository (OFL, licences beside the files),
 * so a build never reaches the network for a font and the product cannot be
 * made slower by a third party. `display: swap` plus `adjustFontFallback`
 * keeps the swap from shifting layout. Devanagari is loaded but not preloaded:
 * English copy does not need it, and a Hindi reader gets it on first use.
 */
const inter = localFont({
  src: [
    { path: './fonts/inter-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: './fonts/inter-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: './fonts/inter-latin-600-normal.woff2', weight: '600', style: 'normal' },
    { path: './fonts/inter-latin-700-normal.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-sans',
  display: 'swap',
  preload: true,
  adjustFontFallback: 'Arial',
});

const devanagari = localFont({
  src: [
    { path: './fonts/noto-sans-devanagari-devanagari-400-normal.woff2', weight: '400', style: 'normal' },
    { path: './fonts/noto-sans-devanagari-devanagari-500-normal.woff2', weight: '500', style: 'normal' },
    { path: './fonts/noto-sans-devanagari-devanagari-600-normal.woff2', weight: '600', style: 'normal' },
  ],
  variable: '--font-devanagari',
  display: 'swap',
  preload: false,
});

const DEFAULT_SITE = 'https://hrlance.in';

/**
 * Where this deployment is being read from.
 *
 * The canonical URL has to name the host that actually answered. Hard-coding
 * a distribution hostname would leave every other deployment - a custom
 * domain, a preview, a local run - publishing a canonical that points
 * somewhere else, which is worse than publishing none.
 */
async function siteUrl(): Promise<string> {
  const hdrs = await headers();
  const raw =
    hdrs.get('x-forwarded-host')?.split(',')[0]?.trim() ??
    hdrs.get('host')?.split(',')[0]?.trim();
  if (!raw) return DEFAULT_SITE;
  const host = raw.toLowerCase().replace(/:\d+$/, '');
  if (host === 'localhost' || host === '127.0.0.1') return `http://${raw}`;
  return `https://${host}`;
}

export async function generateMetadata(): Promise<Metadata> {
  const SITE = await siteUrl();

  return {
    metadataBase: new URL(SITE),
    title: 'hrlance - payroll and HR for Indian SMEs',
    description:
      'hrlance is a multi-tenant HR and payroll platform for Indian small and medium businesses: statutory payroll (PF, ESI, professional tax, TDS, LWF, bonus, gratuity), payslips, attendance, leave, employee self-service, reconciliation and a hash-chained audit trail.',
    applicationName: 'hrlance',
    alternates: { canonical: '/' },
    openGraph: {
      type: 'website',
      url: SITE,
      siteName: 'hrlance',
      title: 'hrlance - payroll and HR for Indian SMEs',
      description:
        'Statutory Indian payroll, payslips, attendance and leave for small and medium businesses. Tenant-scoped, with PostgreSQL row-level security.',
    },
    twitter: {
      card: 'summary',
      title: 'hrlance - payroll and HR for Indian SMEs',
      description: 'Statutory Indian payroll, payslips, attendance and leave.',
    },
    robots: { index: true, follow: true },
  };
}

/**
 * The JSON-LD block.
 *
 * A machine reading this page learns what the product IS without having to run
 * the application: an organisation that builds it, and the software itself.
 * Without it, the only thing an agent can read is "Loading".
 *
 * The organisation's address is stated only as its operating jurisdiction -
 * India, which is also where the data resides - rather than a street address
 * this project has no way to know. The contact addresses match the contact
 * page exactly; they use the reserved `.example` domain because this pilot has
 * no real support mailbox yet.
 */
const jsonLd = (SITE: string) => ({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${SITE}/#organization`,
      name: 'hrlance',
      url: SITE,
      description:
        'Builds hrlance, a multi-tenant HR and payroll platform for Indian small and medium businesses.',
      address: { '@type': 'PostalAddress', addressCountry: 'IN' },
      contactPoint: {
        '@type': 'ContactPoint',
        contactType: 'customer support',
        email: 'support@hrhq.example',
        availableLanguage: ['en'],
        areaServed: 'IN',
      },
      // One external profile, and only one: this project's public source
      // repository. `json-ld-entity-linking` scores higher with two or more
      // hosts listed here, but inventing a social profile that does not exist
      // would make the structured data a lie - and structured data that lies
      // is worse than structured data that is merely short. If the project
      // ever gets a real second presence, add it here.
      sameAs: ['https://github.com/shauryaojaswa/hrms-pilot'],
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${SITE}/#software`,
      name: 'hrlance',
      url: SITE,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      description:
        'hrlance is a multi-tenant HR and payroll platform for Indian small and medium businesses: statutory payroll (PF, ESI, professional tax, TDS, labour welfare fund, bonus and gratuity), payslips, attendance, leave, employee self-service, reconciliation and a hash-chained audit trail. Money is stored as integer paise and every tenant is separated by PostgreSQL row-level security.',
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'INR', description: 'Pilot deployment.' },
      featureList: [
        'Statutory Indian payroll with maker-checker approval',
        'Payslips with the frozen input snapshot each run was computed from',
        'Attendance-driven proration; a run refuses to start without attendance',
        'Employee self-service and manager approvals',
        'Bank reconciliation workspace and compliance calendar',
        'Hash-chained, tenant-scoped audit trail',
        'PostgreSQL row-level security per tenant',
      ],
    },
  ],
});

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The session cookie is HttpOnly, so no client component can see it. The
  // only decision that MUST be made here is whether a route that belongs to
  // the product is being read without a session: that reader gets an
  // explanation instead of an empty shell. Everything else - whether to draw
  // the signed-in chrome - is the client's business, because a client-side
  // navigation has no headers to decide it with.
  const { pathname, hasSession, isPublicPath: publicPath } = await sessionState();
  const SITE = await siteUrl();

  // A route that belongs to the product, reached without a session, must say
  // what it is and why it is empty. Rendering the client component instead
  // would give a reader with no JavaScript a loading placeholder.
  const needsSession = !hasSession && !publicPath && pathname !== '/';

  return (
    <html lang="en" className={`${inter.variable} ${devanagari.variable}`}>
      <body>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd(SITE)) }}
        />
        <AppShell signedIn={hasSession}>{needsSession ? <SessionRequired pathname={pathname} /> : children}</AppShell>
      </body>
    </html>
  );
}
