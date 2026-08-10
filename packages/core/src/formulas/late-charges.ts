import { z } from 'zod';
import {
  CalculationBlockedError,
  type FormulaDefinition,
  type Reference,
  factorStep,
  moneyOutput,
  moneyStep,
  zDecimal,
  zIsoDate,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { diffDays, longCompetence, shortCompetence } from '../dates.js';
import { Decimal, HUNDRED, ONE } from '../money/decimal.js';

/**
 * Encargos de mora (§5.3).
 *
 * Três fórmulas SEPARADAS, deliberadamente: "cada componente com Calculation
 * própria — o locatário que contesta recebe a decomposição, não o total".
 * Um único cálculo agregado devolveria o número que ele já contesta.
 */

// -- Multa: percentual de incidência única -----------------------------------

const penaltySchema = z.object({
  receivableId: z.string().uuid(),
  principalCents: zMoneyCents,
  penaltyPercent: zDecimal, // 10 = 10%
  dueDate: zIsoDate,
  settlementDate: zIsoDate,
  graceDays: z.number().int().min(0),
  rounding: zRounding,
});

export const latePenalty: FormulaDefinition<z.infer<typeof penaltySchema>> = {
  key: 'lease.late.penalty',
  version: '1.0.0',
  title: 'Multa por atraso',
  description: 'Percentual de incidência única sobre o principal em atraso, após a carência.',
  docPath: 'docs/formulas/lease.late.md',
  legalBasis: 'Lei 8.245/91, art. 17; cláusula penal moratória (CC art. 408)',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: penaltySchema,

  compute(input) {
    const daysLate = diffDays(input.dueDate, input.settlementDate);
    const overdue = daysLate > input.graceDays;
    const rate = input.penaltyPercent.dividedBy(HUNDRED);
    const amount = overdue
      ? input.principalCents.times(rate, input.rounding)
      : input.principalCents.times(0, input.rounding);

    return {
      output: moneyOutput(amount, input.rounding),
      steps: [
        moneyStep('principal', 'principal em atraso', input.principalCents),
        {
          key: 'days_late',
          label: 'dias de atraso',
          exact: new Decimal(daysLate),
          display: `${daysLate} dia(s)`,
          unit: 'days',
          detail: {
            dueDate: input.dueDate,
            settlementDate: input.settlementDate,
            graceDays: input.graceDays,
            incidiu: overdue,
          },
        },
        factorStep('penalty_rate', 'alíquota da multa', rate, 6, {
          percent: input.penaltyPercent.toFixed(2),
        }),
        moneyStep('penalty', 'multa', amount, { rounding: input.rounding }),
      ],
      references: [
        { type: 'receivable', id: input.receivableId, role: 'título em atraso' },
      ],
      subject: { type: 'receivable', id: input.receivableId },
    };
  },
};

// -- Juros de mora: pro rata die --------------------------------------------

const interestSchema = z.object({
  receivableId: z.string().uuid(),
  principalCents: zMoneyCents,
  monthlyRatePercent: zDecimal, // 1 = 1% a.m.
  dueDate: zIsoDate,
  settlementDate: zIsoDate,
  graceDays: z.number().int().min(0),
  /** Base de rateio diário — parâmetro contratual, nunca constante (§1.5). */
  dayCountBasis: z.enum(['base_30', 'dias_do_mes']),
  daysInReferenceMonth: z.number().int().min(28).max(31).optional(),
  rounding: zRounding,
});

export const lateInterest: FormulaDefinition<z.infer<typeof interestSchema>> = {
  key: 'lease.late.interest',
  version: '1.0.0',
  title: 'Juros de mora pro rata die',
  description:
    'Juros de mora ao mês rateados por dias corridos de atraso, sobre a base declarada no contrato.',
  docPath: 'docs/formulas/lease.late.md',
  legalBasis: 'CC art. 406; cláusula contratual de mora',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: interestSchema,

  compute(input) {
    const rawDays = diffDays(input.dueDate, input.settlementDate);
    const daysLate = Math.max(0, rawDays - input.graceDays);
    const denominator =
      input.dayCountBasis === 'base_30' ? 30 : (input.daysInReferenceMonth ?? 30);
    const dailyRate = input.monthlyRatePercent.dividedBy(HUNDRED).dividedBy(denominator);
    const totalRate = dailyRate.times(daysLate);
    const amount = input.principalCents.times(totalRate, input.rounding);

    return {
      output: moneyOutput(amount, input.rounding),
      steps: [
        moneyStep('principal', 'principal em atraso', input.principalCents),
        {
          key: 'days_late',
          label: 'dias corridos de mora',
          exact: new Decimal(daysLate),
          display: `${daysLate} dia(s)`,
          unit: 'days',
          detail: { rawDays, graceDays: input.graceDays, basis: input.dayCountBasis, denominator },
        },
        factorStep('daily_rate', 'taxa diária', dailyRate, 10, {
          monthlyPercent: input.monthlyRatePercent.toFixed(4),
        }),
        factorStep('total_rate', 'taxa acumulada no período', totalRate, 10),
        moneyStep('interest', 'juros de mora', amount, { rounding: input.rounding }),
      ],
      references: [{ type: 'receivable', id: input.receivableId, role: 'título em atraso' }],
      subject: { type: 'receivable', id: input.receivableId },
    };
  },
};

// -- Correção monetária ------------------------------------------------------

const correctionSchema = z.object({
  receivableId: z.string().uuid(),
  principalCents: zMoneyCents,
  indexCode: z.string(),
  /** Competências entre o vencimento e a liquidação, na ordem. */
  publications: z.array(
    z.object({
      id: z.string().uuid(),
      competence: zIsoDate,
      valuePercent: zDecimal,
      source: z.string(),
      collectedAt: z.string(),
    }),
  ),
  expectedCompetences: z.array(zIsoDate),
  rounding: zRounding,
});

export const lateCorrection: FormulaDefinition<z.infer<typeof correctionSchema>> = {
  key: 'lease.late.correction',
  version: '1.0.0',
  title: 'Correção monetária do vencimento à liquidação',
  description:
    'Aplica o índice contratado sobre o principal, do vencimento até a liquidação. ' +
    'Publicação faltante bloqueia — não se estima.',
  docPath: 'docs/formulas/lease.late.md',
  legalBasis: 'Lei 10.192/2001, art. 2º e 3º; cláusula de correção monetária',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: correctionSchema,

  compute(input) {
    const byCompetence = new Map(input.publications.map((p) => [p.competence, p]));
    const missing = input.expectedCompetences.filter((c) => !byCompetence.has(c));
    if (missing.length > 0) {
      throw new CalculationBlockedError(
        `correção monetária bloqueada: publicação de ${input.indexCode} ausente (CLAUDE.md §5.2)`,
        { receivableId: input.receivableId, missingCompetences: missing },
      );
    }

    const references: Reference[] = [
      { type: 'receivable', id: input.receivableId, role: 'título em atraso' },
    ];
    let factor = ONE;
    const months: Array<{ label: string; percent: string }> = [];
    for (const competence of input.expectedCompetences) {
      const pub = byCompetence.get(competence)!;
      factor = factor.times(ONE.plus(pub.valuePercent.dividedBy(HUNDRED)));
      months.push({ label: shortCompetence(competence), percent: pub.valuePercent.toFixed(2) });
      references.push({
        type: 'index_publication',
        id: pub.id,
        role: `correção ${longCompetence(competence)}`,
        detail: { competence, source: pub.source, collectedAt: pub.collectedAt },
      });
    }

    const corrected = input.principalCents.times(factor, input.rounding);
    const amount = corrected.minus(input.principalCents);

    return {
      output: moneyOutput(amount, input.rounding),
      steps: [
        moneyStep('principal', 'principal em atraso', input.principalCents),
        factorStep('correction_factor', `fator ${input.indexCode} acumulado`, factor, 8, {
          months,
          publicationCount: input.expectedCompetences.length,
        }),
        moneyStep('corrected', 'principal corrigido', corrected),
        moneyStep('correction', 'correção monetária', amount, { rounding: input.rounding }),
      ],
      references,
      subject: { type: 'receivable', id: input.receivableId },
    };
  },
};
