'use client';

/**
 * THE COMPANY'S DOCUMENT TYPES AND CHECKLIST (O6).
 *
 * A company sees its nine standard document types and can add its own (a
 * tenth or fiftieth type). From the catalogue below it adds types to its
 * checklist and marks them required or optional. Once on the checklist they
 * appear in the missing-document report and in bulk-upload naming.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type DocumentTypeRow = {
  code: string;
  label: string;
  verifiable: boolean;
  active: boolean;
  is_standard: boolean;
};

type RequirementRow = {
  id: string;
  document_type: string;
  label: string;
  required: boolean;
};

export default function DocumentChecklistSetupPage() {
  const [types, setTypes] = useState<DocumentTypeRow[]>([]);
  const [requirements, setRequirements] = useState<RequirementRow[]>([]);
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [t, r] = await Promise.all([
        api.get<{ items: DocumentTypeRow[] }>('/v1/documents/types?includeInactive=true'),
        api.get<{ items: RequirementRow[] }>('/v1/documents/requirements'),
      ]);
      setTypes(t.items ?? []);
      setRequirements(r.items ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Document settings could not be loaded');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const createType = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/v1/documents/types', { code: code.trim().toUpperCase(), label: label.trim() });
      setCode('');
      setLabel('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Document type could not be created');
    } finally {
      setBusy(false);
    }
  };

  const setRequirement = async (documentType: string, labelText: string, required: boolean) => {
    setError(null);
    try {
      await api.post('/v1/documents/requirements', { documentType, label: labelText, required });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Checklist could not be updated');
    }
  };

  const toggleActive = async (row: DocumentTypeRow) => {
    setError(null);
    try {
      await api.patch(`/v1/documents/types/${row.code}`, { active: !row.active });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Document type could not be changed');
    }
  };

  const isOnChecklist = (c: string) => requirements.some((r) => r.document_type === c && r.required);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Document checklist"
        subtitle="The document types your company recognises, and which ones employees must hand in."
      />

      {error && <ErrorBanner message={error} />}

      <Card title="Add a document type" subtitle="A type your company asks for beyond the nine standard ones">
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
            <Field
              label="Document type code"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="POLICE_VERIFICATION"
              hint="Upper-case letters, digits and underscores."
            />
            <Field label="Document type label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Police verification" />
          </div>
          <Button loading={busy} disabled={!code.trim() || !label.trim()} onClick={() => void createType()}>
            Add document type
          </Button>
        </div>
      </Card>

      <Card title="Document types and checklist" subtitle="Add a type to the checklist to require it from employees">
        <div className="overflow-x-auto">
          <Table>
            <THead>
              <TR>
                <TH>Code</TH>
                <TH>Label</TH>
                <TH>Origin</TH>
                <TH>Active</TH>
                <TH>In checklist (required)</TH>
              </TR>
            </THead>
            <TBody>
              {types.map((row) => {
                const existing = requirements.find((r) => r.document_type === row.code);
                return (
                  <TR key={row.code}>
                    <TD className="mono">{row.code}</TD>
                    <TD>{row.label}</TD>
                    <TD>{row.is_standard ? 'Standard' : 'Company'}</TD>
                    <TD>
                      <input
                        type="checkbox"
                        aria-label={`Type active ${row.code}`}
                        checked={row.active}
                        onChange={() => void toggleActive(row)}
                      />
                    </TD>
                    <TD>
                      <input
                        type="checkbox"
                        aria-label={`Require ${row.code}`}
                        checked={isOnChecklist(row.code)}
                        disabled={!row.active}
                        onChange={(e) =>
                          void setRequirement(
                            row.code,
                            existing?.label ?? row.label,
                            e.target.checked,
                          )
                        }
                      />
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}
