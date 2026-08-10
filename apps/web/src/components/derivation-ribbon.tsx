import Link from 'next/link';
import type { Ribbon, RibbonReference, RibbonStep } from '@/lib/api';
import { displayValue, formatDate, formatDateTime } from '@/lib/api';

/**
 * A FITA DE DERIVAÇÃO — elemento assinatura da §8.2.
 *
 * "Qualquer número derivado é clicável. O clique abre um painel lateral
 * persistente que exibe, em coluna vertical de razão, cada linha navegável até
 * sua origem."
 *
 * Regra que este componente materializa: os valores exibidos vêm da
 * `Calculation` PERSISTIDA, jamais de recomputação na renderização (§5.4). É
 * isso que garante que o PDF enviado ao proprietário e esta tela mostrem
 * exatamente o mesmo número, ainda que a fórmula tenha mudado de versão.
 */

interface Props {
  ribbon: Ribbon;
  /** Cabeçalho contextual: "aluguel · Av. Paulista 1000 · cj. 904 · 06/2026". */
  context?: string;
}

export function DerivationRibbon({ ribbon, context }: Props) {
  const monthly = extractMonths(ribbon.steps);

  return (
    <aside className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <header
        style={{
          padding: '1rem 1.25rem',
          borderBottom: '1px solid var(--rule)',
          background: 'var(--verdigris-wash)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.75rem', flexWrap: 'wrap' }}>
          <span
            className="amount display"
            style={{ fontSize: 'var(--text-2xl, 2rem)', color: 'var(--verdigris)' }}
          >
            {ribbon.output.display}
          </span>
          {context ? (
            <span style={{ fontSize: '0.8125rem', color: 'var(--slate)' }}>{context}</span>
          ) : null}
        </div>
        <div style={{ marginTop: '0.375rem', fontSize: '0.6875rem', color: 'var(--slate)' }}>
          <span className="mono">{ribbon.formula.key}</span> v{ribbon.formula.version} · motor{' '}
          {ribbon.formula.engineVersion} · arredondamento{' '}
          <span className="mono">{ribbon.output.rounding}</span>
          {ribbon.competence ? ` · competência ${formatDate(ribbon.competence)}` : null}
        </div>
      </header>

      {/* Coluna vertical de razão (§8.2). */}
      <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {ribbon.steps.map((step) => (
          <li
            key={step.key}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr auto',
              gap: '0.75rem',
              alignItems: 'baseline',
              padding: '0.625rem 1.25rem',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <div>
              <div style={{ fontSize: '0.8125rem' }}>{step.label}</div>
              <StepDetail step={step} references={ribbon.references} monthly={monthly} />
            </div>
            <div
              className="amount"
              style={{
                fontSize: '0.8125rem',
                color: step.unit === 'BRL' ? 'var(--ink)' : 'var(--slate)',
              }}
            >
              {step.display}
            </div>
          </li>
        ))}
      </ol>

      <ReferenceList references={ribbon.references} />

      <footer
        style={{
          padding: '0.75rem 1.25rem',
          fontSize: '0.6875rem',
          color: 'var(--slate)',
          background: 'var(--paper)',
        }}
      >
        <div>
          Calculado em {formatDateTime(ribbon.computedAt)} · id{' '}
          <span className="mono">{ribbon.id}</span>
        </div>
        {ribbon.formula.legalBasis ? <div>Base normativa: {ribbon.formula.legalBasis}</div> : null}
        {ribbon.supersededById ? (
          // §5.1: o valor anterior permanece consultável, e a fita informa que
          // existe recálculo posterior — sem esconder o que foi aplicado.
          <div style={{ color: 'var(--brass)', marginTop: '0.25rem' }}>
            Este cálculo foi superado por{' '}
            <Link className="mono" href={`/calculations/${ribbon.supersededById}`}>
              {ribbon.supersededById.slice(0, 8)}
            </Link>
            . O valor acima é o que foi efetivamente aplicado.
          </div>
        ) : null}
      </footer>
    </aside>
  );
}

interface MonthEntry {
  competence: string;
  label: string;
  percent: string;
  factor: string;
}

function extractMonths(steps: RibbonStep[]): MonthEntry[] {
  const step = steps.find((s) => s.key === 'accumulated_factor');
  const months = step?.detail?.months;
  return Array.isArray(months) ? (months as MonthEntry[]) : [];
}

function StepDetail({
  step,
  references,
  monthly,
}: {
  step: RibbonStep;
  references: RibbonReference[];
  monthly: MonthEntry[];
}) {
  const style = { fontSize: '0.6875rem', color: 'var(--slate)', marginTop: '0.25rem' } as const;

  if (step.key === 'accumulated_factor') {
    const pubs = references.filter((r) => r.type === 'index_publication');
    const source = pubs[0]?.detail?.source as string | undefined;
    const collectedAt = pubs[0]?.detail?.collectedAt as string | undefined;
    return (
      <div style={style}>
        {/* As N publicações, expandidas — §8.2 mostra exatamente isto. */}
        <div className="mono" style={{ lineHeight: 1.7 }}>
          {monthly.map((m) => (
            <span key={m.competence} style={{ marginRight: '0.875rem', whiteSpace: 'nowrap' }}>
              {m.label} {m.percent}%
            </span>
          ))}
        </div>
        <div style={{ marginTop: '0.25rem' }}>
          fonte {source ?? '—'} · coletado {collectedAt ? formatDateTime(collectedAt) : '—'} ·{' '}
          {pubs.length} publicações
        </div>
      </div>
    );
  }

  if (step.key === 'deflation_floor') {
    return (
      <div style={{ ...style, color: 'var(--brass)' }}>
        fator bruto {displayValue(step.detail?.rawFactor, '')} — cláusula veda redução do aluguel
      </div>
    );
  }

  if (step.key === 'readjusted_value' && step.detail?.exact) {
    return (
      <div style={style}>
        valor exato antes do arredondamento único:{' '}
        <span className="mono">{displayValue(step.detail.exact)}</span>
      </div>
    );
  }

  if (step.key === 'base' && step.detail?.criterion) {
    return <div style={style}>{displayValue(step.detail.criterion)}</div>;
  }

  return null;
}

const REFERENCE_LABEL: Record<string, string> = {
  index_publication: 'Publicação de índice',
  contract: 'Contrato',
  contract_amendment: 'Aditivo',
  document: 'Documento',
  receivable: 'Título',
  charge_item: 'Item de cobrança',
  calculation: 'Cálculo',
  configuration_set: 'Configuração versionada',
  valuation: 'Avaliação',
};

function ReferenceList({ references }: { references: RibbonReference[] }) {
  const grouped = new Map<string, RibbonReference[]>();
  for (const ref of references) {
    const list = grouped.get(ref.type) ?? [];
    list.push(ref);
    grouped.set(ref.type, list);
  }

  return (
    <details open>
      <summary
        style={{
          padding: '0.625rem 1.25rem',
          fontSize: '0.6875rem',
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          color: 'var(--slate)',
          cursor: 'pointer',
          borderBottom: '1px solid var(--rule)',
        }}
      >
        Procedência · {references.length} referências navegáveis
      </summary>
      <div style={{ padding: '0.5rem 1.25rem 0.75rem' }}>
        {[...grouped.entries()].map(([type, refs]) => (
          <div key={type} style={{ marginBottom: '0.5rem' }}>
            <div style={{ fontSize: '0.6875rem', color: 'var(--slate)', marginBottom: '0.25rem' }}>
              {REFERENCE_LABEL[type] ?? type} ({refs.length})
            </div>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, fontSize: '0.75rem' }}>
              {refs.slice(0, 14).map((ref) => (
                <li key={ref.id} style={{ display: 'flex', gap: '0.5rem', padding: '0.125rem 0' }}>
                  <span style={{ minWidth: '13rem' }}>{ref.role}</span>
                  <span className="mono" style={{ color: 'var(--slate)' }}>
                    {ref.id.slice(0, 8)}
                  </span>
                  {typeof ref.detail?.valuePercent === 'string' ? (
                    <span className="mono" style={{ color: 'var(--slate)' }}>
                      {Number(ref.detail.valuePercent).toFixed(2)}%
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </details>
  );
}
