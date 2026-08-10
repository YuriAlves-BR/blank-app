import { apiOrFailure, formatDate } from '@/lib/api';
import { NovaPessoa } from './nova';

export const dynamic = 'force-dynamic';

/**
 * Pessoas (§4.2, P-01).
 *
 * A coluna de papéis é o ponto: a mesma pessoa aparece uma vez só, com todos os
 * vínculos que acumulou. É a diferença entre cadastro unificado e três fichas
 * da mesma pessoa que ninguém sabe que são a mesma.
 */

interface Party {
  id: string;
  kind: 'pf' | 'pj';
  tax_id: string;
  legal_name: string;
  trade_name: string | null;
  tax_regime: string | null;
  address: Record<string, string> | null;
  is_synthetic: boolean;
  created_at: string;
  papeis: string[];
}

function mascarar(kind: string, doc: string): string {
  if (kind === 'pf' && doc.length === 11) {
    return `${doc.slice(0, 3)}.${doc.slice(3, 6)}.${doc.slice(6, 9)}-${doc.slice(9)}`;
  }
  if (kind === 'pj' && doc.length === 14) {
    return `${doc.slice(0, 2)}.${doc.slice(2, 5)}.${doc.slice(5, 8)}/${doc.slice(8, 12)}-${doc.slice(12)}`;
  }
  return doc;
}

export default async function PeoplePage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;
  const { data: parties, failure } = await apiOrFailure<Party[]>(
    `/parties${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    [],
  );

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
            Pessoas
          </h1>
          <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
            Cadastro unificado: a mesma pessoa é locatária num contrato e fiadora em outro, sem
            duplicação (P-01).
          </p>
        </div>
        <NovaPessoa />
      </header>

      <form style={{ marginBottom: '1rem' }}>
        <input
          name="q"
          defaultValue={q ?? ''}
          placeholder="buscar por nome ou documento"
          style={{
            width: '22rem',
            padding: '0.375rem 0.5rem',
            fontSize: '0.8125rem',
            fontFamily: 'inherit',
            border: '1px solid var(--rule)',
            borderRadius: 4,
            background: 'var(--surface)',
            color: 'var(--ink)',
          }}
        />
      </form>

      <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {failure ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar as pessoas: {failure}
          </p>
        ) : parties.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            {q
              ? `Nenhuma pessoa encontrada para “${q}”.`
              : 'Nenhuma pessoa cadastrada. Use “nova pessoa” acima — ou importe a carteira inteira pela migração assistida.'}
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Nome</th>
                <th>Tipo</th>
                <th>Documento</th>
                <th>Regime</th>
                <th>Papéis</th>
                <th>Cidade</th>
                <th>Cadastro</th>
              </tr>
            </thead>
            <tbody>
              {parties.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.legal_name}
                    {p.is_synthetic ? (
                      <span style={{ color: 'var(--brass)', fontSize: '0.6875rem' }}> sintético</span>
                    ) : null}
                    {p.trade_name ? (
                      <span style={{ display: 'block', fontSize: '0.6875rem', color: 'var(--slate)' }}>
                        {p.trade_name}
                      </span>
                    ) : null}
                  </td>
                  <td>{p.kind === 'pf' ? 'física' : 'jurídica'}</td>
                  <td className="mono">{mascarar(p.kind, p.tax_id)}</td>
                  <td>{p.tax_regime ?? '—'}</td>
                  <td>{p.papeis.length ? p.papeis.join(' · ') : '—'}</td>
                  <td>{p.address?.city ?? '—'}</td>
                  <td className="mono">{formatDate(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
