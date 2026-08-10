import { z } from 'zod';
import {
  type FormulaDefinition,
  moneyOutput,
  moneyStep,
  zIsoDate,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { competenceOf, daysInMonthOf, diffDays, longCompetence } from '../dates.js';
import { Decimal } from '../money/decimal.js';

/**
 * Prorata de cobrança (§5.2 passo 8, §6.4).
 *
 * Usada quando a vigência começa ou termina no meio da competência, e quando o
 * aniversário de reajuste não coincide com o vencimento.
 *
 * A base de contagem é ENTRADA, não constante: contratos divergem entre "dias do
 * mês" e "base 30". §1.5 — parâmetro normativo não é default hardcoded.
 */
const inputSchema = z.object({
  contractId: z.string().uuid(),
  fullAmountCents: zMoneyCents,
  competence: zIsoDate,
  /** Intervalo efetivamente devido, fechado à esquerda e à direita. */
  fromDate: zIsoDate,
  toDate: zIsoDate,
  dayCountBasis: z.enum(['dias_do_mes', 'base_30']),
  rounding: zRounding,
  reason: z.string(),
});

export type ProrataInput = z.infer<typeof inputSchema>;

export const chargeProrata: FormulaDefinition<ProrataInput> = {
  key: 'lease.charge.prorata',
  version: '1.0.0',
  title: 'Prorata de cobrança por dias',
  description:
    'Fração do valor cheio proporcional aos dias efetivamente devidos na competência, ' +
    'com base de contagem declarada no contrato.',
  docPath: 'docs/formulas/lease.charge.prorata.md',
  legalBasis: 'CC art. 128; cláusula contratual de vigência e dia de vencimento',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema,

  compute(input) {
    const competence = competenceOf(input.competence);
    const denominator =
      input.dayCountBasis === 'base_30' ? 30 : daysInMonthOf(competence);
    // Intervalo fechado nas duas pontas: 01→31 de um mês de 31 dias = 31 dias.
    const days = diffDays(input.fromDate, input.toDate) + 1;
    if (days < 0) {
      throw new RangeError(
        `intervalo de prorata invertido: ${input.fromDate} → ${input.toDate}`,
      );
    }
    const effectiveDays = Math.min(days, denominator);
    const fraction = new Decimal(effectiveDays).dividedBy(denominator);
    const amount = input.fullAmountCents.times(fraction, input.rounding);

    return {
      output: moneyOutput(amount, input.rounding),
      steps: [
        moneyStep('full_amount', 'valor cheio da competência', input.fullAmountCents, {
          competence: longCompetence(competence),
        }),
        {
          key: 'day_fraction',
          label: `dias devidos ÷ base (${input.dayCountBasis})`,
          exact: fraction,
          display: `${effectiveDays}/${denominator}`,
          unit: 'ratio',
          detail: {
            fromDate: input.fromDate,
            toDate: input.toDate,
            rawDays: days,
            denominator,
            reason: input.reason,
          },
        },
        moneyStep('prorata', 'valor proporcional', amount, { rounding: input.rounding }),
      ],
      references: [{ type: 'contract', id: input.contractId, role: 'contrato da cobrança' }],
      subject: { type: 'contract', id: input.contractId },
      competence,
    };
  },
};
