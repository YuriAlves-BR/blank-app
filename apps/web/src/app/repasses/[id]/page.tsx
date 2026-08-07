import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, api, formatBRL, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Repasse — demonstrativo (§8.5).
 *
 * "Cascata expandida linha a linha, cada uma com sua derivação. Prévia do
 * demonstrativo em PDF IDÊNTICO ao que o proprietário receberá."
 *
 * A identidade entre tela e PDF não é coincidência de formatação: §5.4 exige
 * que o demonstrativo seja montado A PARTIR das `Calculation` persistidas, e
 * nunca recalculado na renderização. Duas renderizações que recomputam podem
 * divergir por arredondamento, versão de fórmula ou dado alterado entre elas —
 * e é o proprietário quem descobre, comparando o papel com a tela.
 */

interface PayoutLine {
  ordinal: number;
  kind: string;
  label: string;
  amount_cents: string;
  calculation_id: string | null;
}

interface PayoutStatement {
  id: string;
  competence: string;
  net_cents: string;
  state: string;
  calculation_id: string | null;
  contract_code: string;
  beneficiary_name: string;
  tax_regime: string;
  property_code: string | null;
  unit_code: string | null;
  lines: PayoutLine[];
}

const KIND_SIGN: Record<string, 'credito' | 'debito' | 'total'> = {
  aluguel_bruto: 'credito',
  encargo_repassavel: 'credito',
  taxa_administracao: 'debito',
  encargo_adiantado: 'debito',
  retencao_irrf: 'debito',
  desconto: 'debito',
  provisao: 'debito',
  liquido: 'total',
};

export default async function PayoutPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let statement: PayoutStatement;
  try {
    statement = await api<PayoutStatement>(`/finance/payouts/${id}/statement`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Demonstrativo de repasse
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          {statement.beneficiary_name} · contrato{' '}
          <span className="mono">{statement.contract_code}</span>
          {statement.property_code
            ? ` · ${statement.property_code}${statement.unit_code ? ` · ${statement.unit_code}` : ''}`
            : ''}{' '}
          · competência {formatDate(statement.competence).slice(3)}
        </p>
      </header>

      <section className="card" style={{ padding: 0, overflow: 'hidden', maxWidth: '48rem' }}>
        {/* Valor-âncora da tela (§8.1): um por tela, em display serifada. */}
        <div style={{ padding: '1rem', borderBottom: '1px solid var(--rule)' }}>
          <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>líquido a repassar</div>
          <div className="display amount" style={{ fontSize: '2rem', lineHeight: 1.1 }}>
            {statement.calculation_id ? (
              <Link href={`/calculations/${statement.calculation_id}`} className="derived-value">
                {formatBRL(statement.net_cents)}
              </Link>
            ) : (
              formatBRL(statement.net_cents)
            )}
          </div>
          <div style={{ fontSize: '0.6875rem', color: 'var(--slate)', marginTop: '0.25rem' }}>
            estado {statement.state} · regime tributário do beneficiário: {statement.tax_regime}
          </div>
        </div>

        <table className="dense">
          <thead>
            <tr>
              <th style={{ width: '3rem' }}>#</th>
              <th>Linha da cascata</th>
              <th style={{ textAlign: 'right' }}>Valor</th>
              <th style={{ width: '9rem' }}>Procedência</th>
            </tr>
          </thead>
          <tbody>
            {statement.lines.map((line) => {
              const sign = KIND_SIGN[line.kind] ?? 'credito';
              return (
                <tr
                  key={line.ordinal}
                  style={
                    sign === 'total'
                      ? { borderTop: '2px solid var(--rule)', fontWeight: 500 }
                      : undefined
                  }
                >
                  <td className="mono" style={{ color: 'var(--slate)' }}>
                    {line.ordinal}
                  </td>
                  <td>{line.label}</td>
                  <td
                    className="amount"
                    style={{ color: sign === 'debito' ? 'var(--vermilion)' : undefined }}
                  >
                    {formatBRL(line.amount_cents)}
                  </td>
                  <td>
                    {line.calculation_id ? (
                      <Link
                        href={`/calculations/${line.calculation_id}`}
                        className="chip chip-derived"
                      >
                        derivado
                      </Link>
                    ) : (
                      <span style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <p
        style={{
          marginTop: '1rem',
          maxWidth: '48rem',
          fontSize: '0.6875rem',
          color: 'var(--slate)',
          borderTop: '1px solid var(--rule)',
          paddingTop: '0.75rem',
        }}
      >
        Cada linha desta cascata é uma <strong>Calculation</strong> persistida (§5.4). O
        demonstrativo é montado a partir delas, e não recalculado na renderização — é essa
        disciplina que garante que o PDF enviado ao proprietário e esta tela exibam exatamente o
        mesmo número.
      </p>
    </>
  );
}
