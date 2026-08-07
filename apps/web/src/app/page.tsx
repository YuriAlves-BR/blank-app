import Link from 'next/link';
import { apiOrFailure, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Início — INBOX DE PENDÊNCIAS (§8.5).
 *
 * "Não é um painel de gráficos. É uma fila de trabalho ordenada por criticidade
 * e prazo. O gestor abre o sistema e vê o que precisa fazer, não o que
 * aconteceu."
 *
 * A fila vem do motor de monitores (§7.5), cuja detecção é DETERMINÍSTICA: cada
 * pendência nasce de uma consulta SQL sobre a camada semântica, com regra
 * nomeada e base legal. Nenhum modelo participa da detecção — o LLM só entra na
 * redação da minuta, e só quando o operador pede.
 */

interface Pendencia {
  id: string;
  monitor_key: string;
  monitor_title: string;
  legal_basis: string | null;
  severity: 'critica' | 'atencao' | 'info';
  subject_type: string;
  subject_id: string;
  summary: string;
  due_date: string | null;
  suggested_action: string;
  draft_template_key: string | null;
  state: string;
  detail: Record<string, unknown>;
  first_seen_at: string;
}

const SEVERITY_ORDER: Record<string, number> = { critica: 0, atencao: 1, info: 2 };

const SEVERITY_LABEL: Record<string, string> = {
  critica: 'crítica',
  atencao: 'atenção',
  info: 'informativa',
};

export default async function Home() {
  const { data: pendencias, failure } = await apiOrFailure<Pendencia[]>('/pendencias', []);
  const open = pendencias.filter((p) => p.state === 'aberta' || p.state === 'em_andamento');

  // Agrupadas por NATUREZA (§8.5), não por ordem de chegada: o operador trabalha
  // por tipo de tarefa, e alternar entre naturezas a cada item é o que torna
  // uma fila cansativa.
  const groups = new Map<string, Pendencia[]>();
  for (const p of open) {
    groups.set(p.monitor_key, [...(groups.get(p.monitor_key) ?? []), p]);
  }
  const ordered = [...groups.entries()].sort((a, b) => {
    const sa = SEVERITY_ORDER[a[1][0]!.severity] ?? 9;
    const sb = SEVERITY_ORDER[b[1][0]!.severity] ?? 9;
    return sa - sb || b[1].length - a[1].length;
  });

  return (
    <>
      <header style={{ marginBottom: '1.5rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          O que exige ação hoje
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          {failure
            ? 'Não foi possível consultar a fila.'
            : open.length === 0
              ? 'Nenhuma pendência aberta. Rode os monitores para reavaliar o portfólio.'
              : `${open.length} item(ns) na fila, agrupados por natureza e ordenados por criticidade.`}
        </p>
      </header>

      {failure ? (
        <FailureState failure={failure} />
      ) : open.length === 0 ? (
        <EmptyState />
      ) : (
        ordered.map(([key, items]) => (
          <MonitorGroup key={key} items={items} />
        ))
      )}

      <p
        style={{
          marginTop: '2rem',
          fontSize: '0.6875rem',
          color: 'var(--slate)',
          borderTop: '1px solid var(--rule)',
          paddingTop: '0.75rem',
        }}
      >
        Detecção determinística (§7.5): cada item acima vem de uma regra SQL nomeada sobre a camada
        semântica. Nenhum modelo participa da detecção.
      </p>
    </>
  );
}

function MonitorGroup({ items }: { items: Pendencia[] }) {
  const first = items[0]!;
  const color =
    first.severity === 'critica'
      ? 'var(--vermilion)'
      : first.severity === 'atencao'
        ? 'var(--brass)'
        : 'var(--slate)';

  return (
    <section className="card" style={{ marginBottom: '1.25rem', padding: 0, overflow: 'hidden' }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: '0.625rem',
          padding: '0.75rem 1rem',
          borderBottom: '1px solid var(--rule)',
        }}
      >
        <span
          aria-hidden
          style={{ width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0 }}
        />
        <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>{first.monitor_title}</h2>
        <span className="mono" style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>
          {items.length}
        </span>
        <span style={{ fontSize: '0.6875rem', color, marginLeft: 'auto' }}>
          {SEVERITY_LABEL[first.severity]}
        </span>
      </header>

      {first.legal_basis ? (
        <p
          style={{
            margin: 0,
            padding: '0.5rem 1rem',
            fontSize: '0.6875rem',
            color: 'var(--slate)',
            borderBottom: '1px solid var(--rule)',
          }}
        >
          {first.legal_basis}
        </p>
      ) : null}

      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {items.map((p) => (
          <li
            key={p.id}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr auto',
              gap: '1rem',
              alignItems: 'start',
              padding: '0.75rem 1rem',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <div>
              <div style={{ fontSize: '0.8125rem' }}>
                {p.subject_type === 'contract' ? (
                  <Link href={`/contratos/${p.subject_id}`}>{p.summary}</Link>
                ) : (
                  p.summary
                )}
              </div>
              {/* Ação primária executável sem sair da fila (§8.5). */}
              <div style={{ fontSize: '0.75rem', color: 'var(--slate)', marginTop: '0.25rem' }}>
                {p.suggested_action}
              </div>
            </div>
            <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
              {p.due_date ? (
                <>
                  <div className="mono" style={{ fontSize: '0.75rem' }}>
                    {formatDate(p.due_date)}
                  </div>
                  <div style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>prazo</div>
                </>
              ) : (
                <span style={{ fontSize: '0.6875rem', color: 'var(--slate)' }}>sem prazo</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Falha NÃO é estado vazio (§8.6). Uma fila que não pôde ser consultada e uma
 * fila sem itens parecem iguais na tela e são opostas na realidade: a segunda
 * é uma boa notícia, a primeira é trabalho invisível se acumulando.
 */
function FailureState({ failure }: { failure: string }) {
  return (
    <div
      className="card"
      style={{ padding: '1.25rem', borderColor: 'var(--vermilion)' }}
    >
      <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--vermilion)' }}>
        A fila de pendências não pôde ser carregada.
      </p>
      <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
        {failure}
      </p>
      <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
        Isto <strong>não</strong> significa que não há pendências — significa que não foi possível
        perguntar. Verifique a disponibilidade da API e recarregue.
      </p>
    </div>
  );
}

/**
 * Estado vazio com a ação DISPONÍVEL no próprio estado (§8.6). Ilustração
 * decorativa sem próximo passo é ruído.
 */
function EmptyState() {
  return (
    <div className="card" style={{ padding: '1.5rem', textAlign: 'center' }}>
      <p style={{ margin: 0, fontSize: '0.875rem' }}>Nenhuma pendência registrada.</p>
      <p style={{ margin: '0.5rem 0 1rem', fontSize: '0.75rem', color: 'var(--slate)' }}>
        Os monitores avaliam o portfólio sob demanda ou por agendamento. Avaliar agora percorre as
        regras do catálogo e abre as pendências que estiverem valendo.
      </p>
      <form action="/api/monitors/evaluate" method="post">
        <button type="submit" className="btn btn-primary">
          Avaliar monitores agora
        </button>
      </form>
    </div>
  );
}
