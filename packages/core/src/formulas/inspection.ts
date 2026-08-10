import { z } from 'zod';
import {
  type FormulaDefinition,
  type Step,
  factorStep,
  moneyOutput,
  moneyStep,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { Decimal } from '../money/decimal.js';
import { Money } from '../money/money.js';

/**
 * Apuração de danos do laudo comparativo entrada × saída (§6.8).
 *
 * O valor proposto por item é
 *
 *     dano = custo_reposição × (1 − desgaste_natural) × intensidade
 *
 * onde `desgaste_natural = min(1, meses_de_uso ÷ vida_útil)` e `intensidade` é
 * a fração da escala de condição perdida entre entrada e saída.
 *
 * O art. 23, III da Lei 8.245/91 obriga o locatário a devolver o imóvel no
 * estado em que o recebeu, **salvas as deteriorações decorrentes do uso
 * normal**. Cobrar reposição integral de pintura após cinco anos é cobrar do
 * locatário o desgaste que a lei atribui ao locador — e é a origem mais comum
 * de contestação na devolução da caução. Deduzir o uso normal item a item, com
 * a vida útil declarada, é o que torna a proposta defensável.
 *
 * A saída é PROPOSTA de responsabilização. Homologar é ato humano (§6.8).
 */

const itemSchema = z.object({
  key: z.string().min(1),
  entryCondition: z.string(),
  exitCondition: z.string(),
  /** Degraus perdidos na escala de condição, ≥ 1 para um item deteriorado. */
  conditionDrop: z.number().int().min(1),
  /** Amplitude da escala — o denominador da intensidade. */
  conditionScale: z.number().int().min(1),
  replacementCents: zMoneyCents,
  usefulLifeMonths: z.number().int().min(1),
});

const damagesSchema = z.object({
  entryInspectionId: z.string().uuid(),
  exitInspectionId: z.string().uuid(),
  monthsOfUse: z.number().int().min(0),
  items: z.array(itemSchema),
  rounding: zRounding,
});

export type InspectionDamagesInput = z.infer<typeof damagesSchema>;

export const inspectionDamages: FormulaDefinition<InspectionDamagesInput> = {
  key: 'inspection.damage_assessment',
  version: '1.0.0',
  title: 'Apuração de danos com dedução do desgaste natural',
  description:
    'Para cada item deteriorado entre a vistoria de entrada e a de saída, propõe o valor de ' +
    'responsabilização do locatário deduzindo a parcela da vida útil já consumida pelo uso normal.',
  docPath: 'docs/formulas/inspection.damage_assessment.md',
  legalBasis: 'Lei 8.245/91, art. 23, III',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: damagesSchema,

  compute(input) {
    const steps: Step[] = [];
    let total = Money.ZERO;

    for (const item of input.items) {
      const replacement = item.replacementCents;
      // O desgaste satura em 1: item que já ultrapassou a vida útil não tem
      // valor residual a cobrar, por mais danificado que esteja.
      const wear = Decimal.min(
        new Decimal(1),
        new Decimal(input.monthsOfUse).dividedBy(item.usefulLifeMonths),
      );
      const residualRatio = new Decimal(1).minus(wear);
      const intensity = new Decimal(item.conditionDrop).dividedBy(item.conditionScale);

      const residual = replacement.times(residualRatio, input.rounding);
      const amount = residual.times(intensity, input.rounding);
      total = total.plus(amount);

      steps.push(
        factorStep(
          `wear:${item.key}`,
          `${item.key} — desgaste natural (${input.monthsOfUse}/${item.usefulLifeMonths} meses)`,
          wear,
          6,
          {
            entryCondition: item.entryCondition,
            exitCondition: item.exitCondition,
            conditionDrop: item.conditionDrop,
            replacementCents: replacement.toString(),
            legalNote: 'art. 23, III — deterioração de uso normal não é do locatário',
          },
        ),
      );
      steps.push(
        moneyStep(`damage:${item.key}`, `${item.key} — dano proposto`, amount, {
          rounding: input.rounding,
          residualCents: residual.toString(),
          intensity: intensity.toFixed(6),
        }),
      );
    }

    steps.push(
      moneyStep('total', 'total proposto de responsabilização', total, {
        rounding: input.rounding,
        itemCount: input.items.length,
      }),
    );

    return {
      output: moneyOutput(total, input.rounding),
      steps,
      references: [
        { type: 'inspection', id: input.entryInspectionId, role: 'vistoria de entrada' },
        { type: 'inspection', id: input.exitInspectionId, role: 'vistoria de saída' },
      ],
      subject: { type: 'inspection', id: input.exitInspectionId },
    };
  },
};
