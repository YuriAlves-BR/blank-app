import Link from 'next/link';
import { VigenciaSemaforo } from '@/components/provenance';
import { type RentRollRow, api, formatBRL, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

interface Vacancy {
  regime_titularidade: string;
  typology: string;
  unidades: string;
  unidades_vagas: string;
  area_locavel_m2: string;
  area_vaga_m2: string;
  vacancia_fisica: string | null;
  receita_contratada_cents: string;
  vacancia_financeira: string | null;
}

/**
 * Portfólio — tabela densa com semáforo de vigência (P-12) e MTM gap.
 *
 * §8.5: "Nenhuma métrica é computada no cliente; todas vêm da camada
 * semântica." Vacância física, vacância financeira e MTM gap aqui são
 * exatamente as colunas de `semantic.vw_vacancia` e `semantic.vw_rent_roll` —
 * as mesmas que o copiloto e a exportação consomem, definidas uma única vez.
 */
export default async function PortfolioPage() {
  const [rows, vacancy] = await Promise.all([
    api<RentRollRow[]>('/semantic/rent-roll'),
    api<Vacancy[]>('/semantic/vacancy'),
  ]);

  return (
    <>
      <header style={{ marginBottom: '1rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Portfólio
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          Rent roll por unidade locável. Contratos vinculam-se a unidades, não a propriedades — sem
          essa separação, vacância por metro quadrado é incalculável (§4.3).
        </p>
      </header>

      <section className="card" style={{ marginBottom: '1rem', overflow: 'hidden' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.875rem', margin: 0, fontWeight: 500 }}>
            Vacância física e financeira
          </h2>
          <p style={{ fontSize: '0.6875rem', color: 'var(--slate)', margin: '0.125rem 0 0' }}>
            <span className="mono">semantic.vw_vacancia</span> — m² vago ÷ m² locável e aluguel
            potencial não realizado ÷ potencial total (§5.8).
          </p>
        </header>
        <table className="dense">
          <thead>
            <tr>
              <th>Regime</th>
              <th>Tipologia</th>
              <th className="num">Unidades</th>
              <th className="num">Vagas</th>
              <th className="num">Área locável</th>
              <th className="num">Vac. física</th>
              <th className="num">Vac. financeira</th>
              <th className="num">Receita contratada</th>
            </tr>
          </thead>
          <tbody>
            {vacancy.map((v) => (
              <tr key={`${v.regime_titularidade}-${v.typology}`}>
                <td>{v.regime_titularidade.replace(/_/g, ' ')}</td>
                <td>{v.typology}</td>
                <td className="num amount">{v.unidades}</td>
                <td className="num amount">{v.unidades_vagas}</td>
                <td className="num amount">{Number(v.area_locavel_m2).toFixed(2)} m²</td>
                <td className="num amount">{pct(v.vacancia_fisica)}</td>
                <td className="num amount">{pct(v.vacancia_financeira)}</td>
                <td className="num amount">{formatBRL(v.receita_contratada_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card" style={{ overflow: 'hidden' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.875rem', margin: 0, fontWeight: 500 }}>Rent roll</h2>
          <p style={{ fontSize: '0.6875rem', color: 'var(--slate)', margin: '0.125rem 0 0' }}>
            <span className="mono">semantic.vw_rent_roll</span> — grão: uma linha por unidade.
          </p>
        </header>
        <div style={{ overflowX: 'auto' }}>
          <table className="dense">
            <thead>
              <tr>
                <th>Unidade</th>
                <th>Endereço</th>
                <th>Tipologia</th>
                <th className="num">Área</th>
                <th>Status</th>
                <th>Contrato</th>
                <th>Locatário</th>
                <th className="num">Aluguel</th>
                <th className="num">MTM gap</th>
                <th>Vigência</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.property_unit_id}>
                  <td className="mono">
                    {r.property_code} · {r.unit_code}
                  </td>
                  <td>
                    {r.street ?? '—'}
                    <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
                      {r.city} {r.state}
                    </div>
                  </td>
                  <td>{r.typology}</td>
                  <td className="num amount">
                    {r.leasable_area_m2 ? `${Number(r.leasable_area_m2).toFixed(2)} m²` : '—'}
                  </td>
                  <td>{r.unit_status}</td>
                  <td>
                    {r.contract_id ? (
                      <Link href={`/contratos/${r.contract_id}`} className="mono">
                        {r.contract_code}
                      </Link>
                    ) : (
                      <span style={{ color: 'var(--slate)' }}>—</span>
                    )}
                    {r.contract_end ? (
                      <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
                        até {formatDate(r.contract_end)}
                      </div>
                    ) : null}
                  </td>
                  <td>{r.tenant_name ?? '—'}</td>
                  <td className="num amount">{formatBRL(r.current_rent_cents)}</td>
                  <td
                    className="num amount"
                    style={{
                      color:
                        r.mtm_gap && Number(r.mtm_gap) <= -0.15 ? 'var(--vermilion)' : 'var(--ink)',
                    }}
                  >
                    {pct(r.mtm_gap, 1)}
                  </td>
                  <td>
                    <VigenciaSemaforo value={r.vigencia_semaforo} />
                    {r.janela_renovatoria_art51 ? (
                      <div>
                        <span className="chip chip-extracted" style={{ marginTop: '0.125rem' }}>
                          art. 51
                        </span>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 ? (
          // §8.6: estado vazio com a ação disponível no próprio estado.
          <div style={{ padding: '1.5rem 1rem', fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhuma unidade cadastrada. Rode <span className="mono">pnpm db:seed</span> para carregar
            o portfólio sintético, ou importe uma planilha.
          </div>
        ) : null}
      </section>
    </>
  );
}

function pct(value: string | null, digits = 2): string {
  if (value === null) return '—';
  return `${(Number(value) * 100).toFixed(digits).replace('.', ',')}%`;
}
