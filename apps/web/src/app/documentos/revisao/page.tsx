import { apiOrFailure, formatBRL } from '@/lib/api';
import { FieldReviewer } from './reviewer';

export const dynamic = 'force-dynamic';

/**
 * Revisor documental (§8.5).
 *
 * "Painel dividido: documento renderizado à esquerda com destaque na região
 * citada; formulário de campos extraídos à direita, ordenado por criticidade
 * decrescente."
 *
 * A tela existe porque a extração aqui NÃO é cega (V-02). O benchmark promete
 * cadastro automático "sem nenhuma intervenção manual"; aplicado a documento
 * jurídico-financeiro isso é passivo, não ativo — o erro entra no sistema com
 * aparência de dado verificado. Campo `blocking` não verificado impede o
 * contrato de ficar vigente, e é neste formulário que a verificação acontece.
 */

export interface QueueField {
  id: string;
  field_key: string;
  target_entity: string;
  proposed_value: unknown;
  confidence: string | null;
  page: number | null;
  bbox: number[] | null;
  snippet: string | null;
  criticality: 'low' | 'material' | 'blocking';
  routing: string;
  state: string;
  validation: Record<string, unknown>;
  document_id: string;
  filename: string;
  document_type: string;
  label: string | null;
  data_type: string | null;
}

interface Metric {
  document_type: string;
  extracoes: string;
  campos: string;
  aceitos: string;
  corrigidos: string;
  rejeitados: string;
  taxa_correcao: string | null;
  confianca_media: string | null;
  latencia_media_ms: string | null;
  custo_medio_cents: string | null;
}

export default async function ReviewPage() {
  const [{ data: queue, failure }, { data: metrics }] = await Promise.all([
    apiOrFailure<QueueField[]>('/documents/review-queue', []),
    apiOrFailure<Metric[]>('/documents/metrics', []),
  ]);

  const byDocument = new Map<string, QueueField[]>();
  for (const f of queue) {
    byDocument.set(f.document_id, [...(byDocument.get(f.document_id) ?? []), f]);
  }

  const blocking = queue.filter((f) => f.criticality === 'blocking').length;

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Fila de revisão documental
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          {queue.length === 0
            ? 'Nenhum campo aguardando verificação.'
            : `${queue.length} campo(s) na fila, ordenados por criticidade decrescente.`}
          {blocking > 0 ? (
            <>
              {' '}
              <strong style={{ color: 'var(--vermilion)' }}>
                {blocking} bloqueante(s)
              </strong>{' '}
              — nenhum limiar de confiança dispensa a verificação destes.
            </>
          ) : null}
        </p>
      </header>

      {failure ? (
        <div className="card" style={{ padding: '1.5rem', borderColor: 'var(--vermilion)' }}>
          <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar a fila de revisão.
          </p>
          <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
            {failure} — fila vazia aqui significaria que nada aguarda verificação, e não é isso que
            está sendo dito.
          </p>
        </div>
      ) : byDocument.size === 0 ? (
        <div className="card" style={{ padding: '1.5rem' }}>
          <p style={{ margin: 0, fontSize: '0.875rem' }}>A fila está vazia.</p>
          <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
            Campos entram aqui quando a extração roteia para revisão: sempre no caso de criticidade
            bloqueante, e abaixo do limiar nos demais casos (§7.2).
          </p>
        </div>
      ) : (
        [...byDocument.entries()].map(([documentId, fields]) => (
          <FieldReviewer key={documentId} documentId={documentId} fields={fields} />
        ))
      )}

      <MetricsPanel metrics={metrics} />
    </>
  );
}

/**
 * §7.2: "métricas obrigatórias POR TIPO DOCUMENTAL — taxa de extração, taxa de
 * correção humana por campo, precisão, latência, custo. Expostas em painel
 * operacional."
 *
 * A taxa de correção é a métrica que importa: ela mede se a extração está
 * ajudando ou apenas transferindo trabalho de digitar para trabalho de conferir.
 */
function MetricsPanel({ metrics }: { metrics: Metric[] }) {
  if (metrics.length === 0) return null;
  return (
    <section className="card" style={{ marginTop: '1.5rem', padding: 0, overflow: 'hidden' }}>
      <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
        <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>
          Desempenho da extração por tipo documental
        </h2>
        <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
          A taxa de correção humana mede se a extração reduz trabalho ou apenas o desloca (§7.2).
        </p>
      </header>
      <div style={{ overflowX: 'auto' }}>
        <table className="dense">
          <thead>
            <tr>
              <th>Tipo</th>
              <th style={{ textAlign: 'right' }}>Extrações</th>
              <th style={{ textAlign: 'right' }}>Campos</th>
              <th style={{ textAlign: 'right' }}>Aceitos</th>
              <th style={{ textAlign: 'right' }}>Corrigidos</th>
              <th style={{ textAlign: 'right' }}>Rejeitados</th>
              <th style={{ textAlign: 'right' }}>Taxa de correção</th>
              <th style={{ textAlign: 'right' }}>Confiança média</th>
              <th style={{ textAlign: 'right' }}>Latência</th>
              <th style={{ textAlign: 'right' }}>Custo/doc</th>
            </tr>
          </thead>
          <tbody>
            {metrics.map((m) => (
              <tr key={m.document_type}>
                <td>{m.document_type}</td>
                <td className="amount">{m.extracoes}</td>
                <td className="amount">{m.campos}</td>
                <td className="amount">{m.aceitos}</td>
                <td className="amount">{m.corrigidos}</td>
                <td className="amount">{m.rejeitados}</td>
                <td
                  className="amount"
                  style={{
                    color:
                      m.taxa_correcao && Number(m.taxa_correcao) > 0.2
                        ? 'var(--vermilion)'
                        : undefined,
                  }}
                >
                  {m.taxa_correcao
                    ? `${(Number(m.taxa_correcao) * 100).toFixed(1).replace('.', ',')}%`
                    : '—'}
                </td>
                <td className="amount">
                  {m.confianca_media
                    ? `${(Number(m.confianca_media) * 100).toFixed(0)}%`
                    : '—'}
                </td>
                <td className="amount">
                  {m.latencia_media_ms ? `${Math.round(Number(m.latencia_media_ms))} ms` : '—'}
                </td>
                <td className="amount">
                  {m.custo_medio_cents ? formatBRL(Math.round(Number(m.custo_medio_cents))) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
