import Link from 'next/link';
import { apiOrFailure, displayValue, formatBRL, formatDate, formatPercent } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Migração assistida (V-10, §6.1) e IFRS 16 (V-09, §5.7).
 *
 * As duas coisas dividem tela porque dividem o mesmo momento do produto: o
 * onboarding. Quem traz a carteira de outro sistema traz também os contratos em
 * que a organização é LOCATÁRIA, e é aí que o passivo de arrendamento precisa
 * ser reconhecido.
 *
 * O relatório de reconciliação é apresentado em três blocos (§6.1.5), e o
 * terceiro — "não inferido" — é uma **fila de trabalho**, não uma mensagem de
 * erro. Essa distinção é a razão de a migração ser adotável: o operador vê o
 * que sobrou para ele fazer, com a linha de origem ao lado.
 */

interface Batch {
  id: string;
  name: string;
  source_system: string;
  state: string;
  opening_balance_declared: boolean;
  created_at: string;
  confiante: string;
  ressalva: string;
  nao_inferido: string;
}

interface QueueRow {
  source_row: number;
  payload: Record<string, unknown>;
  issues: Array<{ field?: string; problem?: string }> | null;
  match_confidence: string | null;
}

interface BatchReport extends Batch {
  blocks: Array<{ block: string; state: string; n: string }>;
  workQueue: QueueRow[];
}

interface Measurement {
  id: string;
  contract_code: string;
  measurement_date: string;
  reason: string;
  incremental_rate: string;
  term_months: number;
  fixed_payment_cents: string;
  liability_cents: string;
  rou_asset_cents: string;
  calculation_id: string | null;
  supersedes_id: string | null;
}

interface ScheduleLine {
  period_index: number;
  competence: string;
  opening_liability_cents: string;
  interest_cents: string;
  payment_cents: string;
  closing_liability_cents: string;
  rou_amortization_cents: string;
  closing_rou_cents: string;
}

interface Schedule extends Measurement {
  lines: ScheduleLine[];
}

const BLOCK_LABEL: Record<string, { label: string; color: string; hint: string }> = {
  confiante: {
    label: 'Importado com confiança',
    color: 'var(--verdigris)',
    hint: 'correlação inequívoca entre planilha, contrato e cadastro',
  },
  ressalva: {
    label: 'Importado com ressalva',
    color: 'var(--brass)',
    hint: 'entrou no sistema, mas exige conferência antes de virar base de cobrança',
  },
  nao_inferido: {
    label: 'Não inferido',
    color: 'var(--vermilion)',
    hint: 'fila de trabalho — o dado existe na origem e não pôde ser mapeado',
  },
};

export default async function MigrationPage({
  searchParams,
}: {
  searchParams: Promise<{ lote?: string; mensuracao?: string }>;
}) {
  const params = await searchParams;

  const [{ data: batches, failure: batchFailure }, { data: measurements }] = await Promise.all([
    apiOrFailure<Batch[]>('/migration/batches', []),
    apiOrFailure<Measurement[]>('/ifrs16/measurements', []),
  ]);

  const selectedBatch = params.lote ?? batches[0]?.id;
  const selectedMeasurement = params.mensuracao ?? measurements[0]?.id;

  const [{ data: report }, { data: schedule }] = await Promise.all([
    selectedBatch
      ? apiOrFailure<BatchReport | null>(`/migration/batches/${selectedBatch}`, null)
      : Promise.resolve({ data: null }),
    selectedMeasurement
      ? apiOrFailure<Schedule | null>(`/ifrs16/measurements/${selectedMeasurement}`, null)
      : Promise.resolve({ data: null }),
  ]);

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Migração e arrendamentos
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          Reconciliação do legado em três blocos (§6.1) e o cronograma IFRS 16 da posição de
          locatário (§5.7).
        </p>
      </header>

      {/* ---------------------------------------------------------------- */}
      <section className="card" style={{ marginBottom: '1.5rem' }}>
        <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.5rem', fontWeight: 500 }}>
          Lotes de migração
        </h2>

        {batchFailure ? (
          <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar os lotes: {batchFailure}
          </p>
        ) : batches.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhum lote aberto. A ingestão não prescreve formato: a planilha entra como está e o
            sistema propõe o mapeamento de colunas, que fica editável (§6.1.3).
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Lote</th>
                <th>Origem</th>
                <th>Estado</th>
                <th style={{ textAlign: 'right' }}>Confiante</th>
                <th style={{ textAlign: 'right' }}>Ressalva</th>
                <th style={{ textAlign: 'right' }}>Não inferido</th>
                <th>Saldo de abertura</th>
              </tr>
            </thead>
            <tbody>
              {batches.map((b) => (
                <tr key={b.id} style={{ background: b.id === selectedBatch ? 'var(--paper)' : undefined }}>
                  <td>
                    <Link href={`/migracao?lote=${b.id}`}>{b.name}</Link>
                  </td>
                  <td className="mono">{b.source_system}</td>
                  <td>{b.state.replace(/_/g, ' ')}</td>
                  <td className="amount" style={{ color: 'var(--verdigris)' }}>
                    {b.confiante}
                  </td>
                  <td className="amount" style={{ color: 'var(--brass)' }}>
                    {b.ressalva}
                  </td>
                  <td className="amount" style={{ color: 'var(--vermilion)' }}>
                    {b.nao_inferido}
                  </td>
                  <td>
                    {b.opening_balance_declared ? (
                      'conferido'
                    ) : (
                      <span style={{ color: 'var(--brass)' }}>não declarado</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* ---------------------------------------------------------------- */}
      {report && (
        <section className="card" style={{ marginBottom: '1.5rem' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.75rem', fontWeight: 500 }}>
            Relatório de reconciliação — {report.name}
          </h2>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, 1fr)',
              gap: '0.75rem',
              marginBottom: '1rem',
            }}
          >
            {(['confiante', 'ressalva', 'nao_inferido'] as const).map((block) => {
              const meta = BLOCK_LABEL[block];
              const total = report.blocks
                .filter((b) => b.block === block)
                .reduce((acc, b) => acc + Number(b.n), 0);
              return (
                <div
                  key={block}
                  style={{
                    border: '1px solid var(--rule)',
                    borderRadius: 4,
                    padding: '0.625rem 0.75rem',
                  }}
                >
                  <div style={{ fontSize: '0.6875rem', color: meta.color, fontWeight: 500 }}>
                    {meta.label}
                  </div>
                  <div className="display" style={{ fontSize: '1.5rem', lineHeight: 1.2 }}>
                    {total}
                  </div>
                  <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>{meta.hint}</div>
                </div>
              );
            })}
          </div>

          <h3 style={{ fontSize: '0.8125rem', margin: '0 0 0.375rem', fontWeight: 500 }}>
            Fila de trabalho — o que não pôde ser inferido
          </h3>
          {report.workQueue.length === 0 ? (
            <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
              Nada pendente neste lote. O encerramento ainda exige que o operador declare o saldo de
              abertura conferido (§6.1.7).
            </p>
          ) : (
            <table className="dense">
              <thead>
                <tr>
                  <th style={{ textAlign: 'right' }}>Linha</th>
                  <th>Confiança</th>
                  <th>O que falta</th>
                  <th>Origem</th>
                </tr>
              </thead>
              <tbody>
                {report.workQueue.map((row) => (
                  <tr key={row.source_row}>
                    <td className="amount">{row.source_row}</td>
                    <td className="mono">
                      {row.match_confidence ? formatPercent(row.match_confidence) : '—'}
                    </td>
                    <td style={{ color: 'var(--vermilion)' }}>
                      {(row.issues ?? [])
                        .map((i) => `${displayValue(i.field, '?')}: ${displayValue(i.problem, '?')}`)
                        .join(' · ') || '—'}
                    </td>
                    <td
                      className="mono"
                      style={{
                        fontSize: '0.6875rem',
                        maxWidth: '30rem',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {displayValue(row.payload)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {/* ---------------------------------------------------------------- */}
      <section className="card">
        <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.25rem', fontWeight: 500 }}>
          IFRS 16 · posição de locatário
        </h2>
        <p style={{ margin: '0 0 0.75rem', fontSize: '0.6875rem', color: 'var(--slate)' }}>
          Remensuração cria linha nova apontando para a anterior; a mensuração vigente é a que
          ninguém sucedeu. A contabilidade precisa reconstituir o que foi reconhecido em cada
          exercício (§5.7).
        </p>

        {measurements.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhuma mensuração. Ela se aplica a contrato <code>head_lease</code> — aplicar a um
            contrato em que a organização é locadora reconheceria um passivo que não existe.
          </p>
        ) : (
          <>
            <table className="dense" style={{ marginBottom: '1rem' }}>
              <thead>
                <tr>
                  <th>Contrato</th>
                  <th>Mensuração</th>
                  <th>Motivo</th>
                  <th style={{ textAlign: 'right' }}>Taxa incremental</th>
                  <th style={{ textAlign: 'right' }}>Prazo</th>
                  <th style={{ textAlign: 'right' }}>Passivo</th>
                  <th style={{ textAlign: 'right' }}>Direito de uso</th>
                </tr>
              </thead>
              <tbody>
                {measurements.map((m) => (
                  <tr
                    key={m.id}
                    style={{ background: m.id === selectedMeasurement ? 'var(--paper)' : undefined }}
                  >
                    <td className="mono">
                      <Link href={`/migracao?mensuracao=${m.id}`}>{m.contract_code}</Link>
                    </td>
                    <td className="mono">{formatDate(m.measurement_date)}</td>
                    <td>
                      {m.reason.replace(/_/g, ' ')}
                      {m.supersedes_id ? ' (remensuração)' : ''}
                    </td>
                    <td className="amount">{formatPercent(m.incremental_rate, 4)}</td>
                    <td className="amount">{m.term_months} m</td>
                    <td className="amount">
                      {m.calculation_id ? (
                        <Link href={`/calculations/${m.calculation_id}`} className="derived-value">
                          {formatBRL(m.liability_cents)}
                        </Link>
                      ) : (
                        formatBRL(m.liability_cents)
                      )}
                    </td>
                    <td className="amount">{formatBRL(m.rou_asset_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            {schedule && (
              <>
                <h3 style={{ fontSize: '0.8125rem', margin: '0 0 0.375rem', fontWeight: 500 }}>
                  Cronograma — {schedule.contract_code} · {schedule.lines.length} competências
                </h3>
                <div style={{ maxHeight: '24rem', overflowY: 'auto' }}>
                  <table className="dense">
                    <thead>
                      <tr>
                        <th>Competência</th>
                        <th style={{ textAlign: 'right' }}>Passivo inicial</th>
                        <th style={{ textAlign: 'right' }}>Juros</th>
                        <th style={{ textAlign: 'right' }}>Pagamento</th>
                        <th style={{ textAlign: 'right' }}>Passivo final</th>
                        <th style={{ textAlign: 'right' }}>Amortização DDU</th>
                        <th style={{ textAlign: 'right' }}>DDU final</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schedule.lines.map((l) => (
                        <tr key={l.period_index}>
                          <td className="mono">{l.competence}</td>
                          <td className="amount">{formatBRL(l.opening_liability_cents)}</td>
                          <td className="amount">{formatBRL(l.interest_cents)}</td>
                          <td className="amount">{formatBRL(l.payment_cents)}</td>
                          <td className="amount">{formatBRL(l.closing_liability_cents)}</td>
                          <td className="amount">{formatBRL(l.rou_amortization_cents)}</td>
                          <td className="amount">{formatBRL(l.closing_rou_cents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </section>
    </>
  );
}
