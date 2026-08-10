import { apiOrFailure, formatBRL, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Operações (§6.8) e Jurídico (§6.10, P-17).
 *
 * A tela de chamados não é uma lista de tarefas: cada linha carrega a
 * RESPONSABILIDADE apurada na triagem (arts. 22 e 23), porque é ela que decide
 * se a despesa fica com o locador ou volta como encargo ao locatário. Um
 * chamado sem responsabilidade definida é uma conta que ninguém sabe de quem é.
 */

interface Ticket {
  id: string;
  title: string;
  category: string;
  priority: 'baixa' | 'normal' | 'alta' | 'emergencia';
  state: string;
  liability: 'locador' | 'locatario' | 'condominio' | 'indefinido' | null;
  estimated_cents: string | null;
  approved_cents: string | null;
  payable_id: string | null;
  unit_code: string | null;
  created_at: string;
}

interface LegalCase {
  id: string;
  cnj_number: string;
  jurisdiction: string;
  court: string | null;
  subject: string;
  phase: string;
  state: string;
  claim_value_cents: string | null;
  contract_code: string | null;
  next_deadline: string | null;
}

const PRIORITY_COLOR: Record<string, string> = {
  emergencia: 'var(--vermilion)',
  alta: 'var(--brass)',
  normal: 'var(--slate)',
  baixa: 'var(--slate)',
};

const LIABILITY_LABEL: Record<string, string> = {
  locador: 'locador (art. 22)',
  locatario: 'locatário (art. 23)',
  condominio: 'condomínio',
  indefinido: 'a definir',
};

export default async function OperationsPage() {
  const [{ data: tickets, failure: ticketFailure }, { data: cases }] = await Promise.all([
    apiOrFailure<Ticket[]>('/tickets', []),
    apiOrFailure<LegalCase[]>('/legal-cases', []),
  ]);

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Operações
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          Chamados de manutenção e processos judiciais, com a responsabilidade contratual e os
          prazos que alimentam os monitores.
        </p>
      </header>

      <section className="card" style={{ padding: 0, overflow: 'hidden', marginBottom: '1.5rem' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>
            Chamados de manutenção
          </h2>
          <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            A responsabilidade apurada na triagem decide se a despesa fica com o locador ou volta
            como encargo ao locatário (§6.8, arts. 22 e 23).
          </p>
        </header>

        {ticketFailure ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar os chamados: {ticketFailure}
          </p>
        ) : tickets.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhum chamado aberto. Qualquer parte do contrato pode abrir um — locador, locatário ou
            administradora.
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Chamado</th>
                <th>Unidade</th>
                <th>Categoria</th>
                <th>Prioridade</th>
                <th>Estado</th>
                <th>Responsabilidade</th>
                <th style={{ textAlign: 'right' }}>Estimado</th>
                <th style={{ textAlign: 'right' }}>Aprovado</th>
              </tr>
            </thead>
            <tbody>
              {tickets.map((t) => (
                <tr key={t.id}>
                  <td>{t.title}</td>
                  <td className="mono">{t.unit_code ?? '—'}</td>
                  <td>{t.category}</td>
                  <td style={{ color: PRIORITY_COLOR[t.priority] }}>{t.priority}</td>
                  <td>{t.state.replace(/_/g, ' ')}</td>
                  <td
                    style={{
                      color: t.liability === 'indefinido' || !t.liability ? 'var(--brass)' : undefined,
                    }}
                  >
                    {LIABILITY_LABEL[t.liability ?? 'indefinido']}
                  </td>
                  <td className="amount">{formatBRL(t.estimated_cents)}</td>
                  <td className="amount">{formatBRL(t.approved_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>Processos judiciais</h2>
          <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            Vínculo obrigatório ao imóvel ou contrato de origem (§6.10). Os prazos alimentam os
            monitores — prazo processual perdido não se recupera.
          </p>
        </header>

        {cases.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhum processo cadastrado.
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>CNJ</th>
                <th>Objeto</th>
                <th>Origem</th>
                <th>Comarca / vara</th>
                <th>Fase</th>
                <th style={{ textAlign: 'right' }}>Valor da causa</th>
                <th>Próximo prazo</th>
              </tr>
            </thead>
            <tbody>
              {cases.map((c) => {
                const dias = c.next_deadline
                  ? Math.round(
                      (Date.parse(`${c.next_deadline}T12:00:00Z`) - Date.now()) / 86_400_000,
                    )
                  : null;
                return (
                  <tr key={c.id}>
                    <td className="mono">{c.cnj_number}</td>
                    <td>{c.subject}</td>
                    <td className="mono">{c.contract_code ?? '—'}</td>
                    <td>
                      {c.jurisdiction}
                      {c.court ? ` · ${c.court}` : ''}
                    </td>
                    <td>{c.phase}</td>
                    <td className="amount">{formatBRL(c.claim_value_cents)}</td>
                    <td
                      className="mono"
                      style={{
                        color: dias !== null && dias <= 7 ? 'var(--vermilion)' : undefined,
                      }}
                    >
                      {c.next_deadline ? `${formatDate(c.next_deadline)} (${dias}d)` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
