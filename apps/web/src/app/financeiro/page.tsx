import Link from 'next/link';
import { apiOrFailure, formatBRL, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Financeiro — movimentações (§8.5).
 *
 * "Tabela virtualizada com totalizadores fixos no rodapé refletindo o filtro
 * aplicado. CADA VALOR ABRE A FITA DE DERIVAÇÃO."
 *
 * O último ponto é o que separa esta tela de um extrato: aluguel, encargo,
 * multa e juros são todos números DERIVADOS, e cada um carrega o
 * `calculation_id` que o produziu. O locatário que contesta recebe a
 * decomposição, não o total (§5.3).
 */

interface ChargeItem {
  id: string;
  kind: string;
  description: string;
  amountCents: string;
  calculationId: string | null;
}

interface Receivable {
  id: string;
  competence: string;
  due_date: string;
  total_cents: string;
  settled_cents: string;
  state: string;
  contract_code: string | null;
  payer_name: string;
  items: ChargeItem[] | null;
}

const STATE_LABEL: Record<string, string> = {
  rascunho: 'rascunho',
  emitido: 'emitido',
  parcial: 'parcial',
  liquidado: 'liquidado',
  cancelado: 'cancelado',
};

export default async function FinancePage({
  searchParams,
}: {
  searchParams: Promise<{ competence?: string; state?: string }>;
}) {
  const params = await searchParams;
  const query = new URLSearchParams();
  if (params.competence) query.set('competence', params.competence);
  if (params.state) query.set('state', params.state);

  const { data: receivables, failure } = await apiOrFailure<Receivable[]>(
    `/finance/receivables${query.size > 0 ? `?${query}` : ''}`,
    [],
  );

  // Totalizadores refletem o FILTRO aplicado (§8.5), não o universo.
  const total = receivables.reduce((acc, r) => acc + BigInt(r.total_cents), 0n);
  const settled = receivables.reduce((acc, r) => acc + BigInt(r.settled_cents), 0n);
  const open = total - settled;

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Movimentações a receber
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          {receivables.length} título(s){params.competence ? ` na competência ${params.competence}` : ''}
          {params.state ? ` em estado "${params.state}"` : ''}. Todo valor derivado abre a memória de
          cálculo.
        </p>
      </header>

      {failure ? (
        <div className="card" style={{ padding: '1.5rem', borderColor: 'var(--vermilion)' }}>
          <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar as movimentações.
          </p>
          <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
            {failure} — os totalizadores abaixo NÃO refletem a carteira. Nenhum valor foi estimado.
          </p>
        </div>
      ) : receivables.length === 0 ? (
        <div className="card" style={{ padding: '1.5rem' }}>
          <p style={{ margin: 0, fontSize: '0.875rem' }}>Nenhum título nesta seleção.</p>
          <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
            A prévia de faturamento (§6.4, D-10) gera as cobranças da competência em rascunho, com
            reajustes vigentes, prorata e encargos aplicados.
          </p>
        </div>
      ) : (
        <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="dense">
              <thead>
                <tr>
                  <th>Contrato</th>
                  <th>Pagador</th>
                  <th>Competência</th>
                  <th>Vencimento</th>
                  <th>Composição</th>
                  <th style={{ textAlign: 'right' }}>Total</th>
                  <th style={{ textAlign: 'right' }}>Liquidado</th>
                  <th style={{ textAlign: 'right' }}>Em aberto</th>
                  <th>Estado</th>
                </tr>
              </thead>
              <tbody>
                {receivables.map((r) => (
                  <tr key={r.id}>
                    <td className="mono">{r.contract_code ?? '—'}</td>
                    <td>{r.payer_name}</td>
                    <td className="mono">{formatDate(r.competence).slice(3)}</td>
                    <td className="mono">{formatDate(r.due_date)}</td>
                    <td>
                      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                        {(r.items ?? []).map((item) => (
                          <li key={item.id} style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                            <span style={{ color: 'var(--slate)' }}>{item.description}</span>{' '}
                            <DerivedAmount cents={item.amountCents} calculationId={item.calculationId} />
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td className="amount">{formatBRL(r.total_cents)}</td>
                    <td className="amount">{formatBRL(r.settled_cents)}</td>
                    <td
                      className="amount"
                      style={{
                        color:
                          BigInt(r.total_cents) - BigInt(r.settled_cents) > 0n
                            ? 'var(--vermilion)'
                            : undefined,
                      }}
                    >
                      {formatBRL((BigInt(r.total_cents) - BigInt(r.settled_cents)).toString())}
                    </td>
                    <td>{STATE_LABEL[r.state] ?? r.state}</td>
                  </tr>
                ))}
              </tbody>
              {/* Totalizadores fixos no rodapé, refletindo o filtro (§8.5). */}
              <tfoot>
                <tr style={{ borderTop: '2px solid var(--rule)' }}>
                  <td colSpan={5} style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
                    {receivables.length} título(s) na seleção
                  </td>
                  <td className="amount" style={{ fontWeight: 500 }}>
                    {formatBRL(total.toString())}
                  </td>
                  <td className="amount" style={{ fontWeight: 500 }}>
                    {formatBRL(settled.toString())}
                  </td>
                  <td
                    className="amount"
                    style={{ fontWeight: 500, color: open > 0n ? 'var(--vermilion)' : undefined }}
                  >
                    {formatBRL(open.toString())}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      <p style={{ marginTop: '1rem', fontSize: '0.6875rem', color: 'var(--slate)' }}>
        Valores em <span className="chip chip-derived">verdigris</span> são derivados por fórmula
        versionada e abrem a fita de derivação. Ausência de marcação significa entrada manual
        (ADR-0008).
      </p>
    </>
  );
}

/**
 * Valor com procedência. Derivado abre a fita; sem `calculation_id` é
 * apresentado sem marcação, porque marcar tudo é não marcar nada.
 */
function DerivedAmount({
  cents,
  calculationId,
}: {
  cents: string;
  calculationId: string | null;
}) {
  if (!calculationId) {
    return <span className="amount">{formatBRL(cents)}</span>;
  }
  return (
    <Link href={`/calculations/${calculationId}`} className="amount derived-value">
      {formatBRL(cents)}
    </Link>
  );
}
