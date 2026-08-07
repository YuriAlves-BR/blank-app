import { z } from 'zod';
import {
  CalculationBlockedError,
  type FormulaDefinition,
  type Reference,
  type Step,
  factorStep,
  moneyOutput,
  moneyStep,
  zDecimal,
  zIsoDate,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { accumulationWindow, longCompetence, shortCompetence } from '../dates.js';
import { Decimal, HUNDRED, ONE } from '../money/decimal.js';
import { Money } from '../money/money.js';

/**
 * Motor de reajuste por índice acumulado (§5.2).
 *
 * Comportamento que define o produto: **publicação faltante INTERROMPE o
 * processo**. Estimativa, interpolação ou substituição silenciosa de índice são
 * proibidas (§5.2 passo 2) — o motor lança `CalculationBlockedError` com a lista
 * exata das competências ausentes, que vira pendência e notificação.
 *
 * Precisão (L-02 da sessão zero): o fator é o produto EXATO dos N fatores
 * mensais, sem arredondamento intermediário; o arredondamento monetário ocorre
 * uma única vez, no fim, conforme a política do contrato.
 */

const publicationSchema = z.object({
  id: z.string().uuid(),
  competence: zIsoDate,
  valuePercent: zDecimal,
  source: z.string(),
  collectedAt: z.string(),
  publishedAt: z.string().optional(),
});

const inputSchema = z.object({
  contractId: z.string().uuid(),
  baseCents: zMoneyCents,
  indexCode: z.string(),
  /** C-07: N = periodicidade em meses; a constante 12 da §5.2.1 é um caso. */
  periodMonths: z.number().int().min(12),
  lagMonths: z.number().int().min(0).max(6),
  /** Trava de deflação: veda redução quando o fator acumulado é menor que 1. */
  deflationFloor: z.boolean(),
  anniversaryOn: zIsoDate,
  rounding: zRounding,
  publications: z.array(publicationSchema),
  amendmentId: z.string().uuid().optional(),
});

export type LeaseReadjustmentInput = z.infer<typeof inputSchema>;

export const leaseReadjustment: FormulaDefinition<LeaseReadjustmentInput> = {
  key: 'lease.readjustment.accumulated_index',
  version: '2.1.0',
  title: 'Reajuste de aluguel por índice acumulado',
  description:
    'Aplica o fator acumulado de N publicações consecutivas do índice contratado sobre a base ' +
    'vigente, com trava de deflação opcional e arredondamento único no resultado.',
  docPath: 'docs/formulas/lease.readjustment.accumulated_index.md',
  legalBasis: 'Lei 8.245/91, art. 17 e 18; Lei 10.192/2001, art. 28',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema,

  compute(input) {
    const rounding = input.rounding;
    const window = accumulationWindow(input.anniversaryOn, input.periodMonths, input.lagMonths);

    // Passo 2 (§5.2): verificação de disponibilidade integral.
    const byCompetence = new Map(input.publications.map((p) => [p.competence, p]));
    const missing = window.filter((c) => !byCompetence.has(c));
    if (missing.length > 0) {
      throw new CalculationBlockedError(
        `reajuste bloqueado: ${missing.length} publicação(ões) de ${input.indexCode} ausente(s) na janela de acumulação. ` +
          `Estimativa, interpolação ou substituição de índice são proibidas (CLAUDE.md §5.2).`,
        {
          contractId: input.contractId,
          indexCode: input.indexCode,
          missingCompetences: missing,
          window,
        },
      );
    }
    // Publicação duplicada na mesma competência é ambiguidade, não redundância.
    if (byCompetence.size !== input.publications.length) {
      throw new CalculationBlockedError(
        'reajuste bloqueado: mais de uma publicação para a mesma competência',
        { contractId: input.contractId, indexCode: input.indexCode },
      );
    }

    const steps: Step[] = [];
    const references: Reference[] = [
      { type: 'contract', id: input.contractId, role: 'contrato reajustado' },
    ];

    steps.push(
      moneyStep('base', 'base contratual', input.baseCents, {
        criterion: 'valor vigente antes do reajuste',
      }),
    );

    // Passo 3 (§5.2): F = Π(1 + i_t/100), sem arredondamento intermediário.
    let factor = ONE;
    const monthly: Array<{ competence: string; label: string; percent: string; factor: string }> = [];
    for (const competence of window) {
      const pub = byCompetence.get(competence)!;
      const monthFactor = ONE.plus(pub.valuePercent.dividedBy(HUNDRED));
      factor = factor.times(monthFactor);
      monthly.push({
        competence,
        label: shortCompetence(competence),
        percent: pub.valuePercent.toFixed(2),
        factor: monthFactor.toFixed(8),
      });
      references.push({
        type: 'index_publication',
        id: pub.id,
        role: `publicação ${longCompetence(competence)}`,
        detail: {
          competence,
          valuePercent: pub.valuePercent.toFixed(6),
          source: pub.source,
          collectedAt: pub.collectedAt,
          publishedAt: pub.publishedAt,
        },
      });
    }

    steps.push(
      factorStep(
        'accumulated_factor',
        `reajuste ${input.indexCode} ${input.periodMonths}m acumulado`,
        factor,
        8,
        {
          indexCode: input.indexCode,
          periodMonths: input.periodMonths,
          lagMonths: input.lagMonths,
          publicationCount: window.length,
          months: monthly,
          source: input.publications[0]?.source,
        },
      ),
    );

    // Passo 4 (§5.2): trava de deflação.
    let appliedFactor = factor;
    let deflationApplied = false;
    if (input.deflationFloor && factor.lessThan(ONE)) {
      appliedFactor = ONE;
      deflationApplied = true;
      steps.push(
        factorStep('deflation_floor', 'trava de deflação aplicada', ONE, 8, {
          rawFactor: factor.toFixed(8),
          clause: 'cláusula veda redução do aluguel',
        }),
      );
    }

    // Passo 5: arredondamento ÚNICO, no fim.
    const newValue = input.baseCents.times(appliedFactor, rounding);
    steps.push(
      moneyStep('readjusted_value', 'valor reajustado', newValue, {
        formula: `${this.key} v${this.version}`,
        rounding: input.rounding,
        exact: input.baseCents.toDecimal().times(appliedFactor).toFixed(10),
      }),
    );

    const delta = newValue.minus(input.baseCents);
    steps.push(
      moneyStep('delta', 'variação absoluta', delta, {
        percent: appliedFactor.minus(ONE).times(HUNDRED).toFixed(4),
        deflationApplied,
      }),
    );

    if (input.amendmentId) {
      references.push({
        type: 'contract_amendment',
        id: input.amendmentId,
        role: 'aditivo de reajuste',
      });
    }

    return {
      output: moneyOutput(newValue, input.rounding),
      steps,
      references,
      subject: { type: 'contract', id: input.contractId },
      competence: window[window.length - 1]!,
    };
  },
};

/** Fator acumulado isolado — reusado pelo simulador (§7.6) sem produzir moeda. */
export function accumulatedFactor(percents: readonly Decimal[]): Decimal {
  return percents.reduce<Decimal>((f, p) => f.times(ONE.plus(p.dividedBy(HUNDRED))), ONE);
}
