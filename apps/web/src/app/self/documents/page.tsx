'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { PageHeader } from '@/components/ui/PageHeader';
import { DocumentsPanel } from '../_components/DocumentsPanel';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';

/**
 * THE EMPLOYEE'S DOCUMENTS.
 *
 * The page is a wrapper: it resolves the self principal first (so an account
 * that is not linked to an employee gets the explanation, not a 403 banner),
 * and the panel does the document work against `/v1/self/documents`.
 */
type Profile = { id: string; fullName: string };

export default function SelfDocumentsPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      const me = await api.get<Profile>('/v1/self/profile');
      setProfile(me);
    } catch (e: any) {
      if (e?.status === 403) {
        setProfile(null);
        setUnbound(true);
        return;
      }
      setError(e?.message ?? 'Could not load your documents');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Documents" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error || !profile) {
    return (
      <div className="space-y-4">
        <PageHeader title="Documents" />
        <ErrorBanner message={error ?? 'Could not load your documents'} onRetry={load} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Documents"
        subtitle="What your employer asked for, what is on file, and what a provider has - or has not - confirmed."
      />
      <DocumentsPanel />
    </div>
  );
}
