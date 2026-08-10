import Link from 'next/link';
import { apiOrFailure, formatBRL, formatDate } from '@/lib/api';
import { NovoContrato } from './novo';

export const dynamic = 'force-dynamic';

/**
 * Contratos (§4.4, P-12).
 *
 * A coluna de campos bloqueantes pendentes é o que torna a lista acionável: ela
 * mostra, sem abrir nada, quais contratos NÃO podem virar vigentes e por quê —
 * a mesma guarda que o Aceite 3 exige, visível de fora.
 */

interface ContractRow {
  id: string;
  code: string;
  kind: string;
  state: string;
  valid_from: string;
  valid_to: string;
  current_rent_cents: string | null;
  index_code: string | null;
  due_day: number | null;
  purpose: string | null;
  unit_code: string | null;
  property_code: string | null;
  tenant_name: string | null;
  blocking_pendentes: string;
}

interface Unit {
  id: string;
  unit_code: string;
  status: string;
  property_code: string;
}
interface LegalEntity {
  id: string;
  legal_name: string;
}
interface Party {
  id: string;
  legal_name: string;
  tax_id: string;
}
interface Index {
  code: string;
  name: string;
  publicacoes: string;
}

const STATE_COLOR: Record<string, string> = {
  rascunho: 'var(--slate)',
  em_analise: 'var(--brass)',
  aguardando_assinatura: 'var(--brass)',
  vigente: 'var(--verdigris)',
  em_reajuste: 'var(--verdigris)',
  em_renovacao: 'var(--verdigris)',
  inadimplente: 'var(--vermilion)',
  em_cobranca_judicial: 'var(--vermilion)',
  encerrado: 'var(--slate)',
  cancelado: 'var(--slate)',
};

/** Semáforo de vigência (P-12): a cor é do PRAZO, não da estética. */
function semaforo(validTo: string | null): { cor: string; texto: string } {
  if (!validTo) return { cor: 'var(--slate)', texto: '—' };
  const dias = Math.round((Date.parse(`${validTo}T12:00:00Z`) - Date.now()) / 86_400_000);
  if (dias < 0) return { cor: 'var(--vermilion)', texto: `vencido há ${-dias}d` };
  if (dias <= 90) return { cor: 'var(--vermilion)', texto: `${dias}d` };
  if (dias <= 180) return { cor: 'var(--brass)', texto: `${dias}d` };
  return { cor: 'var(--slate)', texto: `${dias}d` };
}

export default async function ContractsPage() {
  const [
    { data: contracts, failure },
    { data: units },
    { data: legalEntities },
    { data: parties },
    { data: indices },
  ] = await Promise.all([
    apiOrFailure<ContractRow[]>('/contracts', []),
    apiOrFailure<Unit[]>('/property-units', []),
    apiOrFailure<LegalEntity[]>('/legal-entities', []),
    apiOrFailure<Party[]>('/parties', []),
    apiOrFailure<Index[]>('/indices', []),
  ]);

  return (
    <>
      <header
        style={{
          marginBottom: '1.25rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '1rem',
        }}
      >
        <div>
          <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
            Contratos
          </h1>
          <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
            Semáforo de vigência por proximidade do término (P-12) e contador de campos bloqueantes
            que impedem a transição para vigente (§4.5).
          </p>
        </div>
        <NovoContrato
          units={units}
          legalEntities={legalEntities}
          parties={parties}
          indices={indices}
        />
      </header>

      <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {failure ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar os contratos: {failure}
          </p>
        ) : contracts.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhum contrato. Cadastre um imóvel com unidade, uma pessoa, e então use “novo contrato”.
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Código</th>
                <th>Unidade</th>
                <th>Locatário</th>
                <th>Estado</th>
                <th style={{ textAlign: 'right' }}>Aluguel vigente</th>
                <th>Índice</th>
                <th>Venc.</th>
                <th>Vigência</th>
                <th>Termina em</th>
                <th>Bloqueantes</th>
              </tr>
            </thead>
            <tbody>
              {contracts.map((c) => {
                const s = semaforo(c.valid_to);
                const pendentes = Number(c.blocking_pendentes);
                return (
                  <tr key={c.id}>
                    <td className="mono">
                      <Link href={`/contratos/${c.id}`}>{c.code}</Link>
                    </td>
                    <td className="mono">
                      {c.property_code ?? '—'}
                      {c.unit_code ? ` · ${c.unit_code}` : ''}
                    </td>
                    <td>{c.tenant_name ?? '—'}</td>
                    <td style={{ color: STATE_COLOR[c.state] }}>{c.state.replace(/_/g, ' ')}</td>
                    <td className="amount">{formatBRL(c.current_rent_cents)}</td>
                    <td className="mono">{c.index_code ?? '—'}</td>
                    <td className="amount">{c.due_day ?? '—'}</td>
                    <td className="mono" style={{ fontSize: '0.6875rem' }}>
                      {formatDate(c.valid_from)} → {formatDate(c.valid_to)}
                    </td>
                    <td className="mono" style={{ color: s.cor }}>
                      {s.texto}
                    </td>
                    <td style={{ color: pendentes > 0 ? 'var(--brass)' : undefined }}>
                      {pendentes > 0 ? `${pendentes} aguardando verificação` : '—'}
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
