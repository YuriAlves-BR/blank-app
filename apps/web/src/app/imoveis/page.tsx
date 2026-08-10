import { apiOrFailure, displayValue } from '@/lib/api';
import { NovoImovel } from './novo';

export const dynamic = 'force-dynamic';

/**
 * Imóveis (§4.3, P-02).
 *
 * Distinta do Portfólio: lá se vê o rent roll — o que está locado, por quanto e
 * com que gap de mercado. Aqui é o **registro**: o que existe, quantas unidades
 * tem, e quantas estão vagas. Um imóvel vago permanece ativo, acumulando IPTU e
 * condomínio, sem exigir contrato.
 */

interface Property {
  id: string;
  code: string;
  typology: string;
  regime_titularidade: string;
  operational_status: string;
  registry_number: string | null;
  address: Record<string, string> | null;
  unidades: string;
  vagas: string;
}

interface Unit {
  id: string;
  unit_code: string;
  label: string | null;
  status: string;
  leasable_area_m2: string | null;
  property_id: string;
  property_code: string;
  typology: string;
}

const REGIME_LABEL: Record<string, string> = {
  proprio: 'próprio',
  terceiro_administrado: 'terceiro · administrado',
  terceiro_locado: 'terceiro · locado por nós',
};

const STATUS_COLOR: Record<string, string> = {
  vago: 'var(--brass)',
  locado: 'var(--verdigris)',
  em_reforma: 'var(--slate)',
  indisponivel: 'var(--slate)',
  uso_proprio: 'var(--slate)',
};

export default async function PropertiesPage() {
  const [{ data: properties, failure }, { data: units }] = await Promise.all([
    apiOrFailure<Property[]>('/properties', []),
    apiOrFailure<Unit[]>('/property-units', []),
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
            Imóveis
          </h1>
          <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
            O patrimônio tem vida própria: imóvel vago permanece ativo, acumulando encargos e
            avaliações, sem exigir contrato (P-02).
          </p>
        </div>
        <NovoImovel />
      </header>

      <section className="card" style={{ padding: 0, overflow: 'hidden', marginBottom: '1.5rem' }}>
        {failure ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
            Não foi possível carregar os imóveis: {failure}
          </p>
        ) : properties.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhum imóvel cadastrado. Use “novo imóvel” acima — ou traga a carteira inteira pela
            migração assistida, que reconstrói o portfólio a partir de planilhas e contratos em PDF.
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Código</th>
                <th>Tipologia</th>
                <th>Regime</th>
                <th>Matrícula</th>
                <th>Endereço</th>
                <th style={{ textAlign: 'right' }}>Unidades</th>
                <th style={{ textAlign: 'right' }}>Vagas</th>
                <th>Situação</th>
              </tr>
            </thead>
            <tbody>
              {properties.map((p) => (
                <tr key={p.id}>
                  <td className="mono">{p.code}</td>
                  <td>{p.typology}</td>
                  <td>{REGIME_LABEL[p.regime_titularidade] ?? p.regime_titularidade}</td>
                  <td className="mono">{p.registry_number ?? '—'}</td>
                  <td>
                    {p.address?.street
                      ? `${displayValue(p.address.street)}${p.address.number ? `, ${displayValue(p.address.number)}` : ''}${p.address.city ? ` — ${displayValue(p.address.city)}` : ''}`
                      : '—'}
                  </td>
                  <td className="amount">{p.unidades}</td>
                  <td className="amount" style={{ color: Number(p.vagas) > 0 ? 'var(--brass)' : undefined }}>
                    {p.vagas}
                  </td>
                  <td>{p.operational_status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>Unidades locáveis</h2>
          <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            É a estas que o contrato se vincula. Sem a separação imóvel/unidade, vacância por metro
            quadrado é incalculável (§4.3).
          </p>
        </header>
        {units.length === 0 ? (
          <p style={{ padding: '1rem', margin: 0, fontSize: '0.8125rem', color: 'var(--slate)' }}>
            Nenhuma unidade.
          </p>
        ) : (
          <table className="dense">
            <thead>
              <tr>
                <th>Imóvel</th>
                <th>Unidade</th>
                <th>Tipologia</th>
                <th style={{ textAlign: 'right' }}>Área (m²)</th>
                <th>Situação</th>
              </tr>
            </thead>
            <tbody>
              {units.map((u) => (
                <tr key={u.id}>
                  <td className="mono">{u.property_code}</td>
                  <td className="mono">{u.unit_code}</td>
                  <td>{u.typology}</td>
                  <td className="amount">{u.leasable_area_m2 ?? '—'}</td>
                  <td style={{ color: STATUS_COLOR[u.status] }}>{u.status.replace(/_/g, ' ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
