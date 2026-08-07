import Link from 'next/link';
import {
  type RentRollRow,
  type UpcomingReadjustment,
  api,
  formatBRL,
  formatDate,
} from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Início — INBOX DE PENDÊNCIAS (§8.5).
 *
 * "Não é um painel de gráficos. É uma fila de trabalho ordenada por criticidade
 * e prazo. O gestor abre o sistema e vê o que precisa fazer, não o que
 * aconteceu."
 *
 * Toda pendência aqui é DETERMINÍSTICA (§7.5): vem de uma condição consultável
 * na camada semântica, não de inferência. Nenhuma delas depende de LLM.
 */
export default async function Home() {
  const [upcoming, rentRoll] = await Promise.all([
    api<UpcomingReadjustment[]>('/semantic/upcoming-readjustments').catch(() => []),
    api<RentRollRow[]>('/semantic/rent-roll').catch(() => []),
  ]);

  const indexBlocked = upcoming.filter((r) => r.bloqueado);
  const art51 = rentRoll.filter((r) => r.janela_renovatoria_art51);
  const mtmGap = rentRoll.filter((r) => r.mtm_gap !== null && Number(r.mtm_gap) <= -0.15);
  const vacant = rentRoll.filter((r) => !r.contract_id);

  const total = indexBlocked.length + art51.length + mtmGap.length + vacant.length;

  return (
    <>
      <header style={{ marginBottom: '1.5rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          O que exige ação hoje
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          {total === 0
            ? 'Nenhuma pendência aberta.'
            : `${total} item(ns) na fila, ordenados por criticidade.`}
        </p>
      </header>

      <Section
        title="Reajuste bloqueado por publicação de índice ausente"
        note="§5.2 passo 2 — estimativa, interpolação e substituição de índice são proibidas. O reajuste não avança até a fonte publicar."
        severity="risk"
        count={indexBlocked.length}
      >
        {indexBlocked.map((r) => (
          <article
            key={r.contract_id}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr auto',
              gap: '1rem',
              padding: '0.75rem 1rem',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <div>
              <Link href={`/contratos/${r.contract_id}`} className="mono" style={{ fontSize: '0.8125rem' }}>
                {r.contract_code}
              </Link>
              <div style={{ fontSize: '0.75rem', color: 'var(--slate)', marginTop: '0.125rem' }}>
                aniversário em {formatDate(r.proxima_data)} ({r.dias_ate_aniversario} dias) ·{' '}
                {r.index_code} {r.readjust_period_months}m, defasagem M−{r.index_lag_months}
              </div>
              <div style={{ fontSize: '0.75rem', color: 'var(--vermilion)', marginTop: '0.125rem' }}>
                {r.publicacoes_disponiveis} de {r.publicacoes_exigidas} publicações disponíveis na
                janela encerrada em {formatDate(r.competencia_final)}
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div className="amount" style={{ fontSize: '0.8125rem' }}>
                {formatBRL(r.current_rent_cents)}
              </div>
              <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>valor vigente</div>
            </div>
          </article>
        ))}
      </Section>

      <Section
        title="Janela do art. 51 — ação renovatória"
        note="Contrato não residencial entre 12 e 6 meses do término. A perda do prazo extingue o direito à renovatória."
        severity="warn"
        count={art51.length}
      >
        {art51.map((r) => (
          <Row
            key={r.property_unit_id}
            href={`/contratos/${r.contract_id}`}
            code={r.contract_code ?? ''}
            detail={`${r.property_code} · ${r.unit_code} — término em ${formatDate(r.contract_end)}`}
            amount={formatBRL(r.current_rent_cents)}
          />
        ))}
      </Section>

      <Section
        title="Aluguel 15% ou mais abaixo do mercado"
        note="Vigência longa com mark-to-market negativo — candidato à revisional do art. 19."
        severity="warn"
        count={mtmGap.length}
      >
        {mtmGap.map((r) => (
          <Row
            key={r.property_unit_id}
            href={`/contratos/${r.contract_id}`}
            code={r.contract_code ?? ''}
            detail={`${r.property_code} · ${r.unit_code} — MTM gap ${(Number(r.mtm_gap) * 100).toFixed(1).replace('.', ',')}% · mercado ${formatBRL(r.market_rent_cents)}`}
            amount={formatBRL(r.current_rent_cents)}
          />
        ))}
      </Section>

      <Section
        title="Unidades vagas"
        note="O imóvel vago permanece ativo e acumula encargos, sem exigir contrato (P-02)."
        severity="info"
        count={vacant.length}
      >
        {vacant.map((r) => (
          <Row
            key={r.property_unit_id}
            href="/portfolio"
            code={`${r.property_code} · ${r.unit_code}`}
            detail={`${r.typology} · ${r.leasable_area_m2 ?? '—'} m²`}
            amount={formatBRL(r.market_rent_cents)}
          />
        ))}
      </Section>
    </>
  );
}

function Section({
  title,
  note,
  count,
  severity,
  children,
}: {
  title: string;
  note: string;
  count: number;
  severity: 'risk' | 'warn' | 'info';
  children: React.ReactNode;
}) {
  const color =
    severity === 'risk' ? 'var(--vermilion)' : severity === 'warn' ? 'var(--brass)' : 'var(--slate)';
  return (
    <section className="card" style={{ marginBottom: '1rem' }}>
      <header
        style={{
          padding: '0.75rem 1rem',
          borderBottom: count > 0 ? '1px solid var(--rule)' : 'none',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: '1rem',
        }}
      >
        <div>
          <h2 style={{ fontSize: '0.875rem', margin: 0, fontWeight: 500 }}>{title}</h2>
          <p style={{ fontSize: '0.6875rem', color: 'var(--slate)', margin: '0.125rem 0 0' }}>
            {note}
          </p>
        </div>
        <span className="mono" style={{ fontSize: '1rem', color }}>
          {count}
        </span>
      </header>
      {/* Estado vazio com a razão, nunca ilustração decorativa (§8.6). */}
      {count === 0 ? (
        <div style={{ padding: '0.625rem 1rem', fontSize: '0.75rem', color: 'var(--slate)' }}>
          Nada pendente nesta categoria.
        </div>
      ) : (
        children
      )}
    </section>
  );
}

function Row({
  href,
  code,
  detail,
  amount,
}: {
  href: string;
  code: string;
  detail: string;
  amount: string;
}) {
  return (
    <article
      style={{
        display: 'grid',
        gridTemplateColumns: '1fr auto',
        gap: '1rem',
        padding: '0.75rem 1rem',
        borderBottom: '1px solid var(--rule)',
      }}
    >
      <div>
        <Link href={href} className="mono" style={{ fontSize: '0.8125rem' }}>
          {code}
        </Link>
        <div style={{ fontSize: '0.75rem', color: 'var(--slate)', marginTop: '0.125rem' }}>
          {detail}
        </div>
      </div>
      <div className="amount" style={{ fontSize: '0.8125rem' }}>
        {amount}
      </div>
    </article>
  );
}
