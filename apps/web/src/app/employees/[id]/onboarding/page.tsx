import { redirect } from 'next/navigation';

/**
 * THE OLD ONBOARDING TAB IS NOW PART OF DOCUMENTS.
 *
 * The onboarding checklist, override history and pre-flight moved into the
 * merged Documents tab (`/employees/[id]/documents`). The old URL is kept as
 * a real redirect so bookmarks, shared links and the ui-axe / ui-overflow
 * journeys that still open it land on Documents with the Documents tab active
 * instead of a 404.
 */
export default async function LegacyOnboardingPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  redirect(`/employees/${encodeURIComponent(id)}/documents`);
}
