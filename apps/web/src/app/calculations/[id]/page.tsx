import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DerivationRibbon } from '@/components/derivation-ribbon';
import { ApiError, type Ribbon, api, formatDate } from '@/lib/api';

export const dynamic = 'force-dynamic';

/**
 * Página dedicada da fita de derivação (§8.2).
 *
 * Na navegação normal a fita abre como painel lateral sobre a listagem; esta
 * rota existe para que toda derivação tenha URL própria — é o que permite colar
 * o link num e-mail de resposta ao locatário que contestou o valor.
 */
export default async function CalculationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let ribbon: Ribbon;
  try {
    ribbon = await api<Ribbon>(`/calculations/${id}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  return (
    <>
      <nav style={{ fontSize: '0.75rem', color: 'var(--slate)', marginBottom: '0.75rem' }}>
        <Link href="/">Início</Link>
        {ribbon.subject?.type === 'contract' ? (
          <>
            {' · '}
            <Link href={`/contratos/${ribbon.subject.id}`}>contrato</Link>
          </>
        ) : null}
        {' · memória de cálculo'}
      </nav>

      <header style={{ marginBottom: '1rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          {ribbon.formula.title}
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          Toda linha abaixo navega até sua origem — a cláusula do aditivo, a publicação do índice com
          fonte e horário de coleta, o documento com a página de onde o valor foi extraído.
        </p>
      </header>

      <DerivationRibbon
        ribbon={ribbon}
        context={
          ribbon.competence
            ? `competência ${formatDate(ribbon.competence)}`
            : undefined
        }
      />

      <p style={{ fontSize: '0.6875rem', color: 'var(--slate)', marginTop: '1rem' }}>
        Este painel LÊ a <code>Calculation</code> persistida; não recalcula nada. É por isso que o
        demonstrativo em PDF enviado ao proprietário e esta tela exibem exatamente o mesmo número,
        ainda que a fórmula tenha mudado de versão desde a emissão (§5.1, §5.4).
      </p>
    </>
  );
}
