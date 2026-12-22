'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { downloadFile } from '../_components/download';
import { letterKindLabel, letterStatusLabel } from '../_components/labels';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';

/**
 * THE EMPLOYEE'S LETTERS.
 *
 * A letter can be read (downloaded) and accepted. The acceptance is a TYPED
 * NAME and an explicit act: it is evidence of assent and it is NOT a digital
 * signature - the screen says so, and the record it leaves says so too. The
 * acceptance record (who, when) is shown back to the employee after they
 * accept.
 *
 * The list is the self surface: no employee id in the route, and the letter id
 * is checked against the caller's own employee in the database.
 */

type Letter = {
  id: string;
  kind: string;
  letterNumber: string;
  status: string;
  generatedAt: string | null;
  acceptedAt: string | null;
};

type AcceptanceRecord = {
  signerName: string;
  acceptedAt: string;
  label: string;
};

export default function SelfLettersPage() {
  const [letters, setLetters] = useState<Letter[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [records, setRecords] = useState<Record<string, AcceptanceRecord>>({});
  const [accepting, setAccepting] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      try {
        await api.get('/v1/self/profile');
      } catch (e: any) {
        if (e?.status === 403) {
          setUnbound(true);
          return;
        }
        throw e;
      }
      const list = await api.get<{ items: Letter[] }>('/v1/self/letters');
      setLetters(list?.items ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your letters');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const download = async (letter: Letter) => {
    setDownloading(letter.id);
    setNotice(null);
    try {
      const filename = await downloadFile(
        `/v1/self/letters/${encodeURIComponent(letter.id)}/download`,
      );
      setNotice(`Saved ${filename}.`);
    } catch (e: any) {
      setNotice(e?.message ?? 'The download failed. Try again in a moment.');
    } finally {
      setDownloading(null);
    }
  };

  const accept = async (letter: Letter) => {
    const name = (names[letter.id] ?? '').trim();
    if (!name) return;
    setAccepting(letter.id);
    setNotice(null);
    try {
      const result = await api.post<AcceptanceRecord & { letterId: string; status: string }>(
        `/v1/self/letters/${encodeURIComponent(letter.id)}/accept`,
        { name },
      );
      setLetters((current) =>
        current.map((row) =>
          row.id === letter.id
            ? { ...row, status: 'ACKNOWLEDGED', acceptedAt: result.acceptedAt }
            : row,
        ),
      );
      setRecords((current) => ({
        ...current,
        [letter.id]: {
          signerName: result.signerName,
          acceptedAt: result.acceptedAt,
          label: result.label,
        },
      }));
      setNames((current) => ({ ...current, [letter.id]: '' }));
    } catch (e: any) {
      setNotice(e?.message ?? 'The acceptance could not be recorded.');
    } finally {
      setAccepting(null);
    }
  };

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Letters" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Letters" />
        <ErrorBanner message={error} onRetry={load} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Letters"
        subtitle="Letters from your employer that you can read and accept."
      />

      {notice && (
        <p
          role="status"
          className="rounded-lg border border-[var(--info-border)] bg-[var(--info-bg)] px-4 py-3 text-sm text-[var(--info-text)]"
        >
          {notice}
        </p>
      )}

      {letters.length === 0 ? (
        <EmptyState
          title="No letters yet"
          description="When your employer issues you a letter, it appears here for you to read and accept."
        />
      ) : (
        <div className="space-y-4">
          {letters.map((letter) => {
            const view = letterStatusLabel(letter.status);
            const accepted = letter.status === 'ACKNOWLEDGED';
            const record = records[letter.id];
            return (
              <Card key={letter.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold">{letterKindLabel(letter.kind)}</h2>
                    <p className="mt-0.5 text-xs text-[var(--muted)]">
                      {letter.letterNumber} · issued {formatDate(letter.generatedAt)}
                    </p>
                  </div>
                  <Badge tone={view.tone}>{view.label}</Badge>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    className="min-h-[44px]"
                    aria-label={`Download letter ${letter.letterNumber}`}
                    onClick={() => void download(letter)}
                    loading={downloading === letter.id}
                  >
                    Download the letter
                  </Button>
                </div>

                {accepted ? (
                  <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm">
                    <p className="font-medium">Acceptance record</p>
                    <p className="mt-1 text-xs text-[var(--muted)]">
                      {record
                        ? `Accepted by ${record.signerName} on ${formatDateTime(record.acceptedAt)}.`
                        : letter.acceptedAt
                          ? `Accepted on ${formatDateTime(letter.acceptedAt)}.`
                          : 'This letter has been accepted.'}{' '}
                      Electronic acceptance - not a digital signature.
                    </p>
                  </div>
                ) : (
                  <form
                    className="mt-4 border-t border-[var(--border)] pt-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void accept(letter);
                    }}
                  >
                    <Field
                      label="Type your full name to accept"
                      value={names[letter.id] ?? ''}
                      onChange={(event) =>
                        setNames((current) => ({ ...current, [letter.id]: event.target.value }))
                      }
                      hint="Your name is recorded with the letter you accepted and the moment. This is an electronic acceptance, not a digital signature."
                      autoComplete="name"
                      className="min-h-[44px]"
                    />
                    <Button
                      type="submit"
                      className="min-h-[44px]"
                      loading={accepting === letter.id}
                      disabled={(names[letter.id] ?? '').trim().length === 0}
                      disabledReason={
                        (names[letter.id] ?? '').trim().length === 0
                          ? 'Type your full name first.'
                          : undefined
                      }
                    >
                      Accept this letter
                    </Button>
                  </form>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
