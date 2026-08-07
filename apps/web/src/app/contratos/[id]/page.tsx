import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DerivationRibbon } from '@/components/derivation-ribbon';
import { CriticalityBadge, DivergenceNote, ProvenanceChip } from '@/components/provenance';
import {
  ApiError,
  type ContractDetail,
  type ContractField,
  type Ribbon,
  api,
  displayValue,
  formatBRL,
  formatDate,
} from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Tela de contrato (§8.5).
 *
 * "Cada campo exibe seu chip de procedência. Campo extraído não verificado é
 * destacado em --brass e agrupado em um contador fixo."
 *
 * O valor-âncora do cabeçalho é derivado e, por isso, clicável: abre a fita.
 */
export default async function ContractPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let contract: ContractDetail;
  try {
    contract = await api<ContractDetail>(`/contracts/${id}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  const ribbon = contract.current_rent_calculation_id
    ? await api<Ribbon>(`/calculations/${contract.current_rent_calculation_id}`).catch(() => null)
    : null;

  const awaitingVerification = contract.fields.filter(
    (f) => f.source === 'extracted' && !f.verified,
  );

  return (
    <>
      <nav style={{ fontSize: '0.75rem', color: 'var(--slate)', marginBottom: '0.75rem' }}>
        <Link href="/">Início</Link> · <Link href="/portfolio">Portfólio</Link> · contrato
      </nav>

      <header
        className="card"
        style={{ padding: '1rem 1.25rem', marginBottom: '1rem' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '2rem', flexWrap: 'wrap' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.625rem' }}>
              <h1 className="display mono" style={{ fontSize: '1.5rem', margin: 0 }}>
                {contract.code}
              </h1>
              <span className="chip chip-manual">{contract.state}</span>
              {contract.origin === 'migrado' ? (
                <span className="chip chip-attested">migrado</span>
              ) : null}
            </div>
            <div style={{ fontSize: '0.8125rem', color: 'var(--slate)', marginTop: '0.25rem' }}>
              {contract.property_code} · {contract.unit_code} ·{' '}
              {contract.address?.logradouro ?? ''} · {contract.purpose.replace('_', ' ')}
            </div>
            <div style={{ fontSize: '0.75rem', color: 'var(--slate)', marginTop: '0.125rem' }}>
              vigência {formatDate(contract.valid_from)} — {formatDate(contract.valid_to)} ·
              vencimento dia {contract.due_day} ·{' '}
              {contract.index_code
                ? `${contract.index_code} ${contract.readjust_period_months}m, defasagem M−${contract.index_lag_months}${contract.deflation_floor ? ', com trava de deflação' : ''}`
                : 'sem cláusula de reajuste'}
            </div>
          </div>

          {/* Valor-âncora derivado: verdigris ⇒ tem calculation_id ⇒ abre a fita. */}
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>aluguel vigente</div>
            {contract.current_rent_calculation_id ? (
              <Link
                href={`/calculations/${contract.current_rent_calculation_id}`}
                className="amount display derived-value"
                data-calculation-id={contract.current_rent_calculation_id}
                style={{ fontSize: '2rem', display: 'inline-block' }}
                title="Valor derivado — abrir a memória de cálculo"
              >
                {formatBRL(contract.current_rent_cents)}
              </Link>
            ) : (
              <span className="amount display" style={{ fontSize: '2rem' }}>
                {formatBRL(contract.current_rent_cents)}
              </span>
            )}
            <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
              base contratual {formatBRL(contract.base_rent_cents)}
              {contract.last_readjusted_on
                ? ` · reajustado em ${formatDate(contract.last_readjusted_on)}`
                : null}
            </div>
          </div>
        </div>
      </header>

      {/* Guarda da §4.5 regra 3, exibida como estado do contrato, não como aviso. */}
      <div
        className="card"
        style={{
          padding: '0.75rem 1rem',
          marginBottom: '1rem',
          borderColor: contract.canBecomeVigente ? 'var(--rule)' : 'var(--vermilion)',
          background: contract.canBecomeVigente ? 'var(--surface)' : 'var(--vermilion-wash)',
          fontSize: '0.8125rem',
        }}
      >
        {contract.canBecomeVigente ? (
          <>
            Todos os campos <strong>bloqueantes</strong> foram verificados por pessoa. A transição
            para <span className="mono">vigente</span> está liberada.
          </>
        ) : (
          <>
            <strong>{contract.blockingPending.length} campo(s) bloqueante(s)</strong> sem verificação
            humana impedem a transição para <span className="mono">vigente</span>. Sem exceção, sem
            override por papel (§4.5 regra 3):{' '}
            <span className="mono">
              {contract.blockingPending.map((f) => f.field_key).join(', ')}
            </span>
          </>
        )}
        {awaitingVerification.length > 0 ? (
          <div style={{ marginTop: '0.375rem', color: 'var(--brass)' }}>
            {awaitingVerification.length} campo(s) extraído(s) aguardando verificação.
          </div>
        ) : null}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,26rem)', gap: '1rem', alignItems: 'start' }}>
        <div>
          <SectionCard title="Campos e procedência" note="Ordenados por criticidade decrescente (§8.5).">
            <table className="dense">
              <thead>
                <tr>
                  <th>Campo</th>
                  <th>Valor</th>
                  <th>Procedência</th>
                  <th>Criticidade</th>
                </tr>
              </thead>
              <tbody>
                {contract.fields.map((f) => (
                  <tr key={f.field_key}>
                    <td>
                      {f.label ?? f.field_key}
                      <div className="mono" style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
                        {f.field_key}
                      </div>
                    </td>
                    <td className="mono">
                      {formatFieldValue(f.value, f.data_type)}
                      <DivergenceNote field={f} />
                    </td>
                    <td>
                      <ProvenanceChip field={f} />
                      {f.page ? (
                        <div style={{ fontSize: '0.6875rem', color: 'var(--slate)', marginTop: '0.125rem' }}>
                          pág. {f.page}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <CriticalityBadge field={f} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SectionCard>

          <SectionCard
            title="Partes e beneficiários"
            note="A mesma Party acumula papéis sem duplicação (P-01). Cada beneficiário tem regime tributário próprio, pois a retenção difere entre PF e PJ."
          >
            <table className="dense">
              <tbody>
                {contract.parties.map((p) => (
                  <tr key={`${p.role}-${p.tax_id}`}>
                    <td style={{ width: '8rem', color: 'var(--slate)' }}>{p.role}</td>
                    <td>{p.legal_name}</td>
                    <td className="mono">{p.tax_id}</td>
                  </tr>
                ))}
                {contract.beneficiaries.map((b) => (
                  <tr key={b.id}>
                    <td style={{ color: 'var(--slate)' }}>repasse</td>
                    <td>
                      {b.name}
                      {b.receives_residual ? (
                        <span className="chip chip-manual" style={{ marginLeft: '0.375rem' }}>
                          recebe resíduo
                        </span>
                      ) : null}
                    </td>
                    <td className="mono">
                      {b.percent ? `${(Number(b.percent) * 100).toFixed(2)}%` : '—'} · {b.tax_regime}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SectionCard>

          <SectionCard
            title="Aditivos"
            note="Documento vigente inequívoco, com diff estruturado contra a versão anterior (P-06)."
          >
            <table className="dense">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Tipo</th>
                  <th>Estado</th>
                  <th>Vigência</th>
                  <th>Alteração</th>
                </tr>
              </thead>
              <tbody>
                {contract.amendments.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{a.sequence}</td>
                    <td>{a.kind}</td>
                    <td>
                      <span className={a.state === 'proposta' ? 'chip chip-extracted' : 'chip chip-manual'}>
                        {a.state}
                      </span>
                    </td>
                    <td className="mono">{formatDate(a.effective_from)}</td>
                    <td className="mono" style={{ fontSize: '0.75rem' }}>
                      {Object.entries(a.diff).map(([key, change]) => (
                        <div key={key}>
                          {key}: {formatBRL(change.from)} → {formatBRL(change.to)}{' '}
                          {a.calculation_id ? (
                            <Link
                              href={`/calculations/${a.calculation_id}`}
                              className="chip chip-derived"
                              data-calculation-id={a.calculation_id}
                            >
                              derivação
                            </Link>
                          ) : null}
                        </div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SectionCard>

          <SectionCard
            title="Garantia"
            note="Art. 37, parágrafo único da Lei 8.245/91 veda cumulação de modalidades — a vedação é constraint de exclusão no banco, não conselho de tela."
          >
            <table className="dense">
              <tbody>
                {contract.guarantees.map((g) => (
                  <tr key={g.id}>
                    <td>{g.kind.replace('_', ' ')}</td>
                    <td>
                      <span className="chip chip-manual">{g.analysis_state}</span>
                    </td>
                    <td className="mono">até {formatDate(g.valid_to)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SectionCard>
        </div>

        <div style={{ position: 'sticky', top: '1rem' }}>
          {ribbon ? (
            <DerivationRibbon
              ribbon={ribbon}
              context={`aluguel · ${contract.property_code} · ${contract.unit_code}`}
            />
          ) : (
            <div className="card" style={{ padding: '1rem', fontSize: '0.8125rem', color: 'var(--slate)' }}>
              O aluguel vigente ainda é a base contratual — nenhum reajuste foi aplicado, logo não há
              derivação a exibir.
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function SectionCard({
  title,
  note,
  children,
}: {
  title: string;
  note: string;
  children: React.ReactNode;
}) {
  return (
    <section className="card" style={{ marginBottom: '1rem', overflow: 'hidden' }}>
      <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
        <h2 style={{ fontSize: '0.875rem', margin: 0, fontWeight: 500 }}>{title}</h2>
        <p style={{ fontSize: '0.6875rem', color: 'var(--slate)', margin: '0.125rem 0 0' }}>{note}</p>
      </header>
      {children}
    </section>
  );
}

/**
 * O tipo do campo vem do `field_catalog` — dado, não código (ADR-0005). Um
 * valor monetário exibido como inteiro cru ("1120000") é defeito de interface:
 * o operador tem de conseguir conferir o número sem traduzi-lo mentalmente.
 */
function formatFieldValue(value: unknown, dataType: ContractField['data_type']): string {
  if (value === null || value === undefined) return '—';
  if (dataType === 'money') return formatBRL(displayValue(value, '0'));
  if (dataType === 'percent') return `${displayValue(value).replace('.', ',')}%`;
  if (dataType === 'date') return displayValue(value).replace(/(\d{4})-(\d{2})-(\d{2})/g, '$3/$2/$1');
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'sim' : 'não';
  return JSON.stringify(value);
}
