import Link from 'next/link';
import { apiOrFailure, displayValue, formatBRL, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Fiscal (§6.9, V-07).
 *
 * A tela existe para uma pergunta só: **o que eu declaro confere com o que eu
 * retive?** Por isso ela põe lado a lado o total retido por competência (que sai
 * do razão) e o relatório de validação prévia da DIMOB (que sai do que vai ser
 * declarado). Uma tela que mostrasse apenas o arquivo gerado esconderia
 * exatamente a divergência que a §6.9 manda apurar ANTES da entrega.
 *
 * Cada retenção abre a memória de cálculo (V-01): o proprietário que contesta o
 * informe de rendimentos recebe a base, a dedução e a alíquota efetiva — não o
 * total.
 */

interface Withholding {
  id: string;
  kind: string;
  competence: string;
  cash_date: string;
  base_cents: string;
  amount_cents: string;
  calculation_id: string | null;
  beneficiary: string | null;
}

interface SummaryRow {
  competence: string;
  kind: string;
  total: string;
  n: string;
}

interface Summary {
  fiscalYear: number;
  byCompetence: SummaryRow[];
  totalCents: string;
}

interface DimobRun {
  id: string;
  fiscal_year: number;
  layout_version: string;
  state: string;
  generation: number;
  record_count: number;
  inconsistency_count: number;
  created_at: string;
  legal_entity: string | null;
}

interface DimobRecord {
  id: string;
  contract_code: string | null;
  monthly_rent: Record<string, string>;
  commission_cents: string;
  tax_cents: string;
  inconsistencies: Array<{ field: string; problem: string }>;
}

interface DimobReport extends DimobRun {
  records: DimobRecord[];
}

const STATE_COLOR: Record<string, string> = {
  gerado: 'var(--verdigris)',
  com_inconsistencias: 'var(--brass)',
  validando: 'var(--slate)',
  entregue: 'var(--verdigris)',
};

export default async function FiscalPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string; run?: string }>;
}) {
  const params = await searchParams;
  const year = params.year ?? String(new Date().getUTCFullYear());

  const [{ data: runs, failure: runsFailure }, { data: withholdings }, { data: summary }] =
    await Promise.all([
      // Sem filtro de exercício de propósito: a tela precisa conseguir mostrar
      // a geração do ano anterior quando a do corrente ainda não existe.
      apiOrFailure<DimobRun[]>('/tax/dimob', []),
      apiOrFailure<Withholding[]>(`/tax/withholdings?year=${year}`, []),
      apiOrFailure<Summary | null>(`/tax/withholdings/summary?year=${year}`, null),
    ]);

  const selected = params.run ?? runs[0]?.id;
  const { data: report } = selected
    ? await apiOrFailure<DimobReport | null>(`/tax/dimob/${selected}`, null)
    : { data: null };

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Fiscal · exercício {year}
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          Retenções efetivas e validação prévia da DIMOB. O layout e a tabela de IRRF são artefatos
          versionados com vigência — nunca constantes de código (§6.9, §1.5).
        </p>
      </header>

      {/* ---------------------------------------------------------------- */}
      <section className="card" style={{ marginBottom: '1.5rem' }}>
        <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.5rem', fontWeight: 500 }}>
          Retido no exercício
        </h2>
        {summary ? (
          <>
            <div
              className="display"
              style={{ fontSize: '2rem', lineHeight: 1.1, color: 'var(--ink)' }}
            >
              {formatBRL(summary.totalCents)}
            </div>
            <p style={{ fontSize: '0.6875rem', color: 'var(--slate)', margin: '0.25rem 0 0.75rem' }}>
              Soma das retenções efetivamente praticadas. O informe de rendimentos é gerado a partir
              destas linhas, não de recomputação da tabela (§5.5) — a tabela pode ter mudado desde a
              retenção.
            </p>
            {summary.byCompetence.length > 0 && (
              <table className="dense">
                <thead>
                  <tr>
                    <th>Competência</th>
                    <th>Tributo</th>
                    <th style={{ textAlign: 'right' }}>Retenções</th>
                    <th style={{ textAlign: 'right' }}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byCompetence.map((r) => (
                    <tr key={`${r.competence}-${r.kind}`}>
                      <td className="mono">{r.competence}</td>
                      <td>{r.kind.toUpperCase()}</td>
                      <td className="amount">{r.n}</td>
                      <td className="amount">{formatBRL(r.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        ) : (
          <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: 0 }}>
            Nenhuma retenção apurada em {year}. A retenção nasce do repasse: PJ pagando aluguel a PF
            retém na fonte (§5.5).
          </p>
        )}
      </section>

      {/* ---------------------------------------------------------------- */}
      <section className="card" style={{ padding: 0, overflow: 'hidden', marginBottom: '1.5rem' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>
            Retenções · memória de cálculo por linha
          </h2>
          <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            O valor retido é derivado: abre base, dedução e alíquota efetiva (V-01).
          </p>
        </header>
        {withholdings.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhuma retenção no exercício.
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Competência</th>
                <th>Caixa</th>
                <th>Tributo</th>
                <th>Beneficiário</th>
                <th style={{ textAlign: 'right' }}>Base</th>
                <th style={{ textAlign: 'right' }}>Retido</th>
              </tr>
            </thead>
            <tbody>
              {withholdings.map((w) => (
                <tr key={w.id}>
                  <td className="mono">{w.competence}</td>
                  <td className="mono">{formatDate(w.cash_date)}</td>
                  <td>{w.kind.toUpperCase()}</td>
                  <td>{w.beneficiary ?? '—'}</td>
                  <td className="amount">{formatBRL(w.base_cents)}</td>
                  <td className="amount">
                    {w.calculation_id ? (
                      <Link href={`/calculations/${w.calculation_id}`} className="derived-value">
                        {formatBRL(w.amount_cents)}
                      </Link>
                    ) : (
                      formatBRL(w.amount_cents)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* ---------------------------------------------------------------- */}
      <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>
            DIMOB · validação prévia
          </h2>
          <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            Registro com inconsistência não impede os demais. Reexecutar não apaga o relatório
            anterior: grava uma <strong>geração</strong> nova (C-10).
          </p>
        </header>

        {runsFailure ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar as gerações da DIMOB: {runsFailure}
          </p>
        ) : runs.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhuma geração DIMOB. A geração exige layout vigente cadastrado para o exercício — sem
            ele o sistema recusa, em vez de declarar em formato inventado (§1.5).
          </p>
        ) : (
          <>
            <table className="dense">
              <thead>
                <tr>
                  <th>Exercício</th>
                  <th>Entidade</th>
                  <th>Layout</th>
                  <th>Geração</th>
                  <th>Estado</th>
                  <th style={{ textAlign: 'right' }}>Registros</th>
                  <th style={{ textAlign: 'right' }}>Inconsistentes</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr
                    key={r.id}
                    style={{ background: r.id === selected ? 'var(--paper)' : undefined }}
                  >
                    <td className="mono">
                      <Link href={`/fiscal?year=${year}&run=${r.id}`}>{r.fiscal_year}</Link>
                    </td>
                    <td>{r.legal_entity ?? '—'}</td>
                    <td className="mono">{r.layout_version}</td>
                    <td className="mono">#{r.generation}</td>
                    <td style={{ color: STATE_COLOR[r.state] }}>{r.state.replace(/_/g, ' ')}</td>
                    <td className="amount">{r.record_count}</td>
                    <td
                      className="amount"
                      style={{ color: r.inconsistency_count > 0 ? 'var(--brass)' : undefined }}
                    >
                      {r.inconsistency_count}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {report && (
              <div style={{ borderTop: '1px solid var(--rule)', padding: '0.75rem 1rem' }}>
                <h3 style={{ fontSize: '0.8125rem', margin: '0 0 0.5rem', fontWeight: 500 }}>
                  Registros da geração #{report.generation} — inconsistentes primeiro
                </h3>
                <table className="dense">
                  <thead>
                    <tr>
                      <th>Contrato</th>
                      <th style={{ textAlign: 'right' }}>Meses</th>
                      <th style={{ textAlign: 'right' }}>Comissão</th>
                      <th style={{ textAlign: 'right' }}>IRRF</th>
                      <th>Inconsistências</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.records.map((rec) => (
                      <tr key={rec.id}>
                        <td className="mono">{rec.contract_code ?? '—'}</td>
                        <td className="amount">{Object.keys(rec.monthly_rent ?? {}).length}</td>
                        <td className="amount">{formatBRL(rec.commission_cents)}</td>
                        <td className="amount">{formatBRL(rec.tax_cents)}</td>
                        <td style={{ color: rec.inconsistencies.length ? 'var(--vermilion)' : undefined }}>
                          {rec.inconsistencies.length === 0
                            ? '—'
                            : rec.inconsistencies
                                .map((i) => `${displayValue(i.field)}: ${displayValue(i.problem)}`)
                                .join(' · ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
