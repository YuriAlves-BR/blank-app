'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { displayValue } from '@/lib/api';
import type { QueueField } from './page';

/**
 * Painel dividido do revisor (§8.5): o trecho citado do documento à esquerda,
 * o formulário de campos à direita, ordenado por criticidade decrescente.
 *
 * Três decisões de interface aqui não são estéticas:
 *
 * 1. **A divergência entre extraído e digitado é exibida lado a lado antes da
 *    confirmação** (§4.5, regra 2). Ela não desaparece depois de corrigida.
 *
 * 2. **"Aceitar todos" só alcança criticidade baixa acima do limiar.** Um botão
 *    que aceitasse campos bloqueantes em lote reintroduziria exatamente a
 *    extração cega que a V-02 rejeita.
 *
 * 3. **A citação é obrigatória.** Campo sem página e coordenada foi rejeitado
 *    ainda no pipeline; se algum chegasse aqui, a tela o denuncia em vez de
 *    exibi-lo como se fosse verificável.
 */

const CRITICALITY_LABEL: Record<string, string> = {
  blocking: 'bloqueante',
  material: 'material',
  low: 'baixa',
};

export function FieldReviewer({
  documentId,
  fields,
}: {
  documentId: string;
  fields: QueueField[];
}) {
  const [selected, setSelected] = useState<string>(fields[0]?.id ?? '');
  const current = fields.find((f) => f.id === selected) ?? fields[0];
  const lowConfidenceEligible = fields.filter(
    (f) => f.criticality === 'low' && Number(f.confidence ?? 0) >= 0.9,
  );

  return (
    <section className="card" style={{ marginBottom: '1.5rem', padding: 0, overflow: 'hidden' }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: '0.5rem',
          padding: '0.75rem 1rem',
          borderBottom: '1px solid var(--rule)',
        }}
      >
        <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>
          {fields[0]?.filename}
        </h2>
        <span className="mono" style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
          {fields[0]?.document_type} · {fields.length} campo(s)
        </span>
        {lowConfidenceEligible.length > 0 ? (
          <BulkAccept fields={lowConfidenceEligible} />
        ) : null}
      </header>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' }}>
        <CitationPane field={current} documentId={documentId} />
        <ol style={{ listStyle: 'none', margin: 0, padding: 0, borderLeft: '1px solid var(--rule)' }}>
          {fields.map((f) => (
            <FieldRow
              key={f.id}
              field={f}
              active={f.id === selected}
              onFocus={() => setSelected(f.id)}
            />
          ))}
        </ol>
      </div>
    </section>
  );
}

/**
 * Documento à esquerda. Nesta fase o parser sintético devolve o TRECHO citado
 * em vez da imagem da página; a citação (página + bounding box) é a mesma que
 * o visualizador de PDF usará para destacar a região.
 */
function CitationPane({ field, documentId }: { field?: QueueField; documentId: string }) {
  if (!field) return <div style={{ padding: '1rem' }} />;
  const hasCitation = field.page !== null && Array.isArray(field.bbox) && field.bbox.length === 4;

  return (
    <div style={{ padding: '1rem', background: 'var(--paper)' }}>
      <div style={{ fontSize: '0.6875rem', color: 'var(--slate)', marginBottom: '0.5rem' }}>
        {hasCitation ? (
          <>
            página <strong>{field.page}</strong> · bbox{' '}
            <span className="mono">[{field.bbox!.join(', ')}]</span>
          </>
        ) : (
          <span style={{ color: 'var(--vermilion)' }}>
            SEM CITAÇÃO LOCALIZÁVEL — este campo não deveria ter chegado à fila (§7.2)
          </span>
        )}
      </div>
      <blockquote
        style={{
          margin: 0,
          padding: '0.75rem',
          background: 'var(--surface)',
          border: '1px solid var(--rule)',
          borderLeft: '3px solid var(--brass)',
          borderRadius: 4,
          fontSize: '0.8125rem',
          lineHeight: 1.55,
          whiteSpace: 'pre-wrap',
        }}
      >
        {field.snippet ?? 'Trecho não disponível.'}
      </blockquote>
      <a
        href={`/api/proxy/documents/${documentId}`}
        style={{ display: 'inline-block', marginTop: '0.5rem', fontSize: '0.6875rem' }}
      >
        abrir o documento completo
      </a>
    </div>
  );
}

function FieldRow({
  field,
  active,
  onFocus,
}: {
  field: QueueField;
  active: boolean;
  onFocus: () => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [correcting, setCorrecting] = useState(false);
  const [draft, setDraft] = useState(displayValue(field.proposed_value, ''));
  const [error, setError] = useState<string | null>(null);

  const color =
    field.criticality === 'blocking'
      ? 'var(--vermilion)'
      : field.criticality === 'material'
        ? 'var(--brass)'
        : 'var(--slate)';

  const diverges = correcting && draft !== displayValue(field.proposed_value, '');

  function resolve(action: 'aceitar' | 'corrigir' | 'rejeitar'): void {
    setError(null);
    startTransition(async () => {
      const res = await fetch(`/api/proxy/documents/fields/${field.id}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(action === 'corrigir' ? { action, value: draft } : { action }),
      });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        setError(
          body && typeof body === 'object' && 'message' in body
            ? String((body).message)
            : `falha ao resolver o campo (HTTP ${res.status})`,
        );
        return;
      }
      router.refresh();
    });
  }

  return (
    <li
      onFocus={onFocus}
      onClick={onFocus}
      style={{
        padding: '0.75rem 1rem',
        borderBottom: '1px solid var(--rule)',
        background: active ? 'color-mix(in srgb, var(--rule) 25%, transparent)' : undefined,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem' }}>
        <span style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
          {field.label ?? field.field_key}
        </span>
        <span className="chip" style={{ borderColor: color, color }}>
          {CRITICALITY_LABEL[field.criticality]}
        </span>
        <span className="mono" style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
          {field.confidence ? `${(Number(field.confidence) * 100).toFixed(0)}%` : 'sem confiança'}
        </span>
      </div>

      <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--slate)', marginTop: '0.125rem' }}>
        {field.target_entity}.{field.field_key}
      </div>

      <div className="amount" style={{ fontSize: '0.875rem', margin: '0.375rem 0' }}>
        {displayValue(field.proposed_value)}
      </div>

      {field.criticality === 'blocking' ? (
        <p style={{ margin: '0 0 0.5rem', fontSize: '0.6875rem', color: 'var(--vermilion)' }}>
          Verificação humana obrigatória. Nenhum limiar de confiança dispensa, e o contrato não
          transita para vigente enquanto este campo estiver pendente (§4.5, regra 3).
        </p>
      ) : null}

      {correcting ? (
        <div style={{ margin: '0.5rem 0' }}>
          <label style={{ display: 'block', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            valor corrigido
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="mono"
              style={{
                display: 'block',
                width: '100%',
                marginTop: '0.25rem',
                padding: '0.375rem 0.5rem',
                fontSize: '0.8125rem',
                border: '1px solid var(--rule)',
                borderRadius: 4,
                background: 'var(--surface)',
                color: 'var(--ink)',
              }}
            />
          </label>
          {/* §4.5 regra 2: a divergência é visível ANTES da confirmação, e
              permanece visível na entidade depois dela. */}
          {diverges ? (
            <div
              style={{
                marginTop: '0.375rem',
                padding: '0.375rem 0.5rem',
                fontSize: '0.6875rem',
                border: '1px solid var(--brass)',
                borderRadius: 4,
              }}
            >
              <div style={{ color: 'var(--brass)' }}>
                extraído: <span className="mono">{displayValue(field.proposed_value)}</span>
              </div>
              <div>
                digitado: <span className="mono">{draft}</span>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p style={{ margin: '0.25rem 0', fontSize: '0.6875rem', color: 'var(--vermilion)' }}>
          {error}
        </p>
      ) : null}

      <div style={{ display: 'flex', gap: '0.375rem', marginTop: '0.375rem' }}>
        {correcting ? (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={pending}
              onClick={() => resolve('corrigir')}
            >
              confirmar correção
            </button>
            <button type="button" className="btn" onClick={() => setCorrecting(false)}>
              cancelar
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={pending}
              onClick={() => resolve('aceitar')}
            >
              aceitar
            </button>
            <button type="button" className="btn" onClick={() => setCorrecting(true)}>
              corrigir
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={pending}
              onClick={() => resolve('rejeitar')}
            >
              rejeitar
            </button>
          </>
        )}
      </div>
    </li>
  );
}

/**
 * Aceite em lote — restrito a criticidade BAIXA acima do limiar (§8.5).
 * Estender isto a campos materiais ou bloqueantes seria desfazer a V-02.
 */
function BulkAccept({ fields }: { fields: QueueField[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <button
      type="button"
      className="btn"
      style={{ marginLeft: 'auto' }}
      disabled={pending}
      title="Apenas campos de criticidade baixa com confiança ≥ 90%"
      onClick={() =>
        startTransition(async () => {
          for (const f of fields) {
            await fetch(`/api/proxy/documents/fields/${f.id}/resolve`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'aceitar' }),
            });
          }
          router.refresh();
        })
      }
    >
      aceitar {fields.length} de criticidade baixa
    </button>
  );
}
