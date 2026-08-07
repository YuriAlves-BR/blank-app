import {
  type CalculationDraft,
  Decimal,
  type FormulaDefinition,
  Money,
} from '@imob/core';
import type { Tx } from './pool.js';

/**
 * Materialização de `Calculation` (§5.1, ADR-0002).
 *
 * O motor de cálculo é puro e devolve um rascunho; este adaptador é o único
 * lugar que escreve. A separação é o que permite ao simulador (§7.6) executar
 * as mesmas fórmulas em memória sem qualquer efeito colateral.
 */

/** Money → string de centavos, Decimal → string exata. Nunca `number`. */
export function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Money) return value.toString();
  if (value instanceof Decimal) return value.toFixed();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toJsonSafe(v)]),
    );
  }
  return value;
}

export interface PersistedCalculation {
  readonly id: string;
  readonly computedAt: Date;
  readonly deduplicated: boolean;
}

export class CalculationRepository {
  /**
   * Espelha o catálogo de fórmulas em `app.formula`, que é âncora de FK de
   * `app.calculation`: fórmula não registrada é rejeitada pelo BANCO, não
   * apenas pela aplicação (ADR-0002 item 1).
   */
  async syncCatalog(tx: Tx, formulas: readonly FormulaDefinition<any>[]): Promise<void> {
    for (const f of formulas) {
      await tx.query(
        `INSERT INTO app.formula
           (formula_key, formula_version, title, description, doc_path, legal_basis,
            output_unit, rounding, scale)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (formula_key, formula_version) DO UPDATE
           SET title = EXCLUDED.title,
               description = EXCLUDED.description,
               doc_path = EXCLUDED.doc_path,
               legal_basis = EXCLUDED.legal_basis`,
        [
          f.key,
          f.version,
          f.title,
          f.description,
          f.docPath,
          f.legalBasis ?? null,
          f.outputUnit,
          f.defaultRounding,
          f.scale,
        ],
      );
    }
  }

  /**
   * Persiste o rascunho. Idempotente por `idempotencyKey` (§3.3.4): reexecutar
   * o mesmo cálculo devolve a Calculation existente em vez de duplicá-la.
   */
  async persist(
    tx: Tx,
    draft: CalculationDraft,
    options: { supersedesId?: string; supersedesComputedAt?: Date; supersedeReason?: string } = {},
  ): Promise<PersistedCalculation> {
    const existing = await tx.maybeOne<{ calculation_id: string; calculation_computed_at: Date }>(
      `SELECT calculation_id, calculation_computed_at
         FROM app.calculation_key
        WHERE organization_id = $1 AND idempotency_key = $2`,
      [draft.organizationId, draft.idempotencyKey],
    );
    if (existing) {
      return {
        id: existing.calculation_id,
        computedAt: existing.calculation_computed_at,
        deduplicated: true,
      };
    }

    // As partições mensais (L-06 da sessão zero) são criadas pela rotina de
    // manutenção `pnpm db:partitions`, executada pelo migrator. O caminho de
    // escrita da aplicação NÃO executa DDL — `app_rw` não tem CREATE no schema,
    // de propósito. A partição DEFAULT garante que nada se perca se a rotina
    // atrasar.
    const row = await tx.one<{ id: string; computed_at: Date }>(
      `INSERT INTO app.calculation (
         computed_at, organization_id, formula_key, formula_version, engine_version,
         inputs, output_value, output_unit, output_scale, output_rounding, output_cents,
         computed_by, actor_kind, supersedes_id, supersedes_at, supersede_reason,
         subject_type, subject_id, competence)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING id, computed_at`,
      [
        draft.computedAt,
        draft.organizationId,
        draft.formulaKey,
        draft.formulaVersion,
        draft.engineVersion,
        JSON.stringify(toJsonSafe(draft.inputs)),
        draft.output.value.toFixed(8),
        draft.output.unit,
        draft.output.scale,
        draft.output.rounding,
        draft.output.money ? draft.output.money.toString() : null,
        draft.computedBy ?? null,
        draft.actorKind,
        options.supersedesId ?? null,
        options.supersedesComputedAt ?? null,
        options.supersedeReason ?? null,
        draft.subject?.type ?? null,
        draft.subject?.id ?? null,
        draft.competence ?? null,
      ],
    );

    await tx.query(
      `INSERT INTO app.calculation_key
         (organization_id, idempotency_key, calculation_id, calculation_computed_at)
       VALUES ($1,$2,$3,$4)`,
      [draft.organizationId, draft.idempotencyKey, row.id, row.computed_at],
    );

    let ordinal = 0;
    for (const step of draft.steps) {
      await tx.query(
        `INSERT INTO app.calculation_step
           (organization_id, calculation_id, calculation_computed_at, ordinal,
            step_key, label, exact_value, display_value, unit, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          draft.organizationId,
          row.id,
          row.computed_at,
          ordinal++,
          step.key,
          step.label,
          step.exact ? step.exact.toFixed(18) : null,
          step.display,
          step.unit,
          JSON.stringify(toJsonSafe(step.detail ?? {})),
        ],
      );
    }

    for (const ref of draft.references) {
      await tx.query(
        `INSERT INTO app.calculation_reference
           (organization_id, calculation_id, calculation_computed_at, ref_type, ref_id, role, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        [
          draft.organizationId,
          row.id,
          row.computed_at,
          ref.type,
          ref.id,
          ref.role,
          JSON.stringify(toJsonSafe(ref.detail ?? {})),
        ],
      );
    }

    return { id: row.id, computedAt: row.computed_at, deduplicated: false };
  }

  /**
   * A fita de derivação (§8.2). É uma CONSULTA, não uma reconstrução: o número
   * exibido é o mesmo que foi cobrado, mesmo que a fórmula tenha mudado de
   * versão desde então.
   */
  async ribbon(tx: Tx, calculationId: string): Promise<DerivationRibbon | null> {
    const calc = await tx.maybeOne<RibbonHeadRow>(
      `SELECT c.id, c.computed_at, c.formula_key, c.formula_version, c.engine_version,
              c.output_value, c.output_unit, c.output_scale, c.output_rounding, c.output_cents,
              c.competence, c.subject_type, c.subject_id, c.supersedes_id, c.computed_by,
              c.actor_kind, f.title, f.doc_path, f.legal_basis
         FROM app.calculation c
         JOIN app.formula f
           ON f.formula_key = c.formula_key AND f.formula_version = c.formula_version
        WHERE c.id = $1`,
      [calculationId],
    );
    if (!calc) return null;

    const steps = await tx.query<RibbonStepRow>(
      `SELECT ordinal, step_key, label, exact_value, display_value, unit, detail
         FROM app.calculation_step
        WHERE calculation_id = $1
        ORDER BY ordinal`,
      [calculationId],
    );

    const references = await tx.query<RibbonRefRow>(
      `SELECT ref_type, ref_id, role, detail
         FROM app.calculation_reference
        WHERE calculation_id = $1
        ORDER BY ref_type, role`,
      [calculationId],
    );

    // Cálculo que substituiu este, se houver: a fita mostra que existe versão
    // mais recente sem esconder a que foi efetivamente aplicada (§5.1).
    const supersededBy = await tx.maybeOne<{ id: string; computed_at: Date }>(
      `SELECT id, computed_at FROM app.calculation WHERE supersedes_id = $1 LIMIT 1`,
      [calculationId],
    );

    return {
      id: calc.id,
      computedAt: calc.computed_at,
      formula: {
        key: calc.formula_key,
        version: calc.formula_version,
        title: calc.title,
        docPath: calc.doc_path,
        legalBasis: calc.legal_basis,
        engineVersion: calc.engine_version,
      },
      output: {
        value: calc.output_value,
        unit: calc.output_unit,
        scale: calc.output_scale,
        rounding: calc.output_rounding,
        cents: calc.output_cents,
        display:
          calc.output_unit === 'BRL' && calc.output_cents !== null
            ? Money.fromCents(calc.output_cents).formatBRL()
            : calc.output_value,
      },
      competence: calc.competence,
      subject: calc.subject_type ? { type: calc.subject_type, id: calc.subject_id! } : null,
      supersedesId: calc.supersedes_id,
      supersededById: supersededBy?.id ?? null,
      steps: steps.map((s) => ({
        ordinal: s.ordinal,
        key: s.step_key,
        label: s.label,
        exact: s.exact_value,
        display: s.display_value,
        unit: s.unit,
        detail: s.detail,
      })),
      references: references.map((r) => ({
        type: r.ref_type,
        id: r.ref_id,
        role: r.role,
        detail: r.detail,
      })),
    };
  }
}

interface RibbonHeadRow extends Record<string, unknown> {
  id: string;
  computed_at: Date;
  formula_key: string;
  formula_version: string;
  engine_version: string;
  output_value: string;
  output_unit: string;
  output_scale: number;
  output_rounding: string;
  output_cents: string | null;
  competence: string | null;
  subject_type: string | null;
  subject_id: string | null;
  supersedes_id: string | null;
  computed_by: string | null;
  actor_kind: string;
  title: string;
  doc_path: string;
  legal_basis: string | null;
}
interface RibbonStepRow extends Record<string, unknown> {
  ordinal: number;
  step_key: string;
  label: string;
  exact_value: string | null;
  display_value: string;
  unit: string;
  detail: Record<string, unknown>;
}
interface RibbonRefRow extends Record<string, unknown> {
  ref_type: string;
  ref_id: string;
  role: string;
  detail: Record<string, unknown>;
}

export interface DerivationRibbon {
  id: string;
  computedAt: Date;
  formula: {
    key: string;
    version: string;
    title: string;
    docPath: string;
    legalBasis: string | null;
    engineVersion: string;
  };
  output: {
    value: string;
    unit: string;
    scale: number;
    rounding: string;
    cents: string | null;
    display: string;
  };
  competence: string | null;
  subject: { type: string; id: string } | null;
  supersedesId: string | null;
  supersededById: string | null;
  steps: Array<{
    ordinal: number;
    key: string;
    label: string;
    exact: string | null;
    display: string;
    unit: string;
    detail: Record<string, unknown>;
  }>;
  references: Array<{ type: string; id: string; role: string; detail: Record<string, unknown> }>;
}
