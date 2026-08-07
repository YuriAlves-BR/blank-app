import Link from 'next/link';
import type { ContractField } from '@/lib/api';

/**
 * Chips de procedência (§8.1 + ADR-0008).
 *
 * Semântica rígida, um significado por token:
 *   verdigris → derivado por cálculo rastreável (sempre abre a fita)
 *   brass     → extraído, ainda NÃO verificado
 *   slate tracejado → atestado em lote na migração (sessão zero C-03)
 *   sem marcação → entrada manual
 *
 * O usuário aprende a ler a origem do dado perifericamente, sem legenda — o que
 * só funciona porque nenhuma dessas cores é usada para outra coisa.
 */

export function ProvenanceChip({ field }: { field: ContractField }) {
  if (field.source === 'derived' && field.calculation_id) {
    return (
      <Link
        href={`/calculations/${field.calculation_id}`}
        className="chip chip-derived"
        data-calculation-id={field.calculation_id}
        title="Valor derivado — abrir a memória de cálculo"
      >
        derivado
      </Link>
    );
  }

  if (field.verification_mode === 'batch_attested') {
    return (
      <span className="chip chip-attested" title="Atestado em lote na migração (ADR-0005)">
        atestado em lote
      </span>
    );
  }

  if (field.source === 'extracted' && !field.verified) {
    return (
      <span
        className="chip chip-extracted"
        title={`Extraído do documento${field.page ? `, página ${field.page}` : ''} — aguardando verificação`}
      >
        extraído {field.confidence ? `${(Number(field.confidence) * 100).toFixed(0)}%` : ''}
      </span>
    );
  }

  if (field.source === 'extracted' && field.verified) {
    return (
      <span className="chip chip-manual" title="Extraído e verificado por pessoa">
        extraído · verificado
      </span>
    );
  }

  if (field.source === 'default') {
    return (
      <span className="chip chip-extracted" title="Valor semeado de configuração, não conferido">
        default
      </span>
    );
  }

  return <span className="chip chip-manual">manual</span>;
}

/**
 * §4.5 regra 2: "divergência entre `value` e `extracted_value` é permanentemente
 * visível na interface, não descartada após correção".
 */
export function DivergenceNote({ field }: { field: ContractField }) {
  if (!field.overridden || field.extracted_value === null) return null;
  return (
    <div style={{ fontSize: '0.6875rem', color: 'var(--brass)', marginTop: '0.125rem' }}>
      extração propôs <span className="mono">{JSON.stringify(field.extracted_value)}</span> · humano
      divergiu
    </div>
  );
}

const CRITICALITY_LABEL: Record<ContractField['criticality'], string> = {
  blocking: 'bloqueante',
  material: 'material',
  low: 'baixa',
};

export function CriticalityBadge({ field }: { field: ContractField }) {
  const pending = field.criticality === 'blocking' && !field.verified;
  return (
    <span
      className={pending ? 'chip chip-risk' : 'chip chip-manual'}
      title={
        pending
          ? 'Campo bloqueante sem verificação humana: impede a transição para vigente (§4.5 regra 3)'
          : undefined
      }
    >
      {CRITICALITY_LABEL[field.criticality]}
      {pending ? ' · pendente' : ''}
    </span>
  );
}

/** Semáforo de vigência (P-12). Cor codifica risco, não estética. */
export function VigenciaSemaforo({ value }: { value: string }) {
  const map: Record<string, { label: string; className: string }> = {
    vencido: { label: 'vencido', className: 'chip chip-risk' },
    critico: { label: '≤ 90 dias', className: 'chip chip-risk' },
    atencao: { label: '≤ 180 dias', className: 'chip chip-extracted' },
    confortavel: { label: '> 180 dias', className: 'chip chip-manual' },
    indeterminado: { label: 'indeterminado', className: 'chip chip-manual' },
    sem_contrato: { label: 'vago', className: 'chip chip-manual' },
  };
  const entry = map[value] ?? { label: value, className: 'chip chip-manual' };
  return <span className={entry.className}>{entry.label}</span>;
}
