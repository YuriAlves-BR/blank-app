import { z } from 'zod';
import {
  type FormulaDefinition,
  moneyOutput,
  moneyStep,
  zDecimal,
  zIsoDate,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { competenceOf } from '../dates.js';
import { HUNDRED } from '../money/decimal.js';
import { Money } from '../money/money.js';

/**
 * Retenção de IRRF sobre aluguel (§5.5).
 *
 * §1.5 é categórica: "alíquotas, faixas de IRRF … vêm de configuração
 * versionada ou de pergunta ao usuário. Valor default hardcoded em regra fiscal
 * é defeito crítico." Por isso a TABELA É ENTRADA da fórmula, carregada de
 * `configuration_set` com vigência, e a `configurationSetId` entra nas
 * referências da Calculation — a memória de cálculo mostra QUAL tabela foi
 * aplicada, o que é o que torna a retenção defensável anos depois.
 *
 * Regra de incidência: fonte pagadora PJ retendo sobre aluguel pago a
 * beneficiário PF. Beneficiário PJ não sofre esta retenção.
 */

const bracketSchema = z.object({
  upToCents: z.union([zMoneyCents, z.null()]), // null = faixa aberta superior
  ratePercent: zDecimal,
  deductionCents: zMoneyCents,
});

const inputSchema = z.object({
  payoutSubjectId: z.string().uuid(),
  beneficiaryTaxRegime: z.enum(['pf', 'simples', 'presumido', 'real', 'isento']),
  payerIsLegalEntity: z.boolean(),
  grossCents: zMoneyCents,
  /** Deduções legais da base (dependentes, pensão), quando aplicáveis. */
  deductionsCents: zMoneyCents,
  competence: zIsoDate,
  /** Tabela progressiva versionada — NUNCA constante de código (§1.5). */
  table: z.object({
    configurationSetId: z.string().uuid(),
    version: z.number().int(),
    validFrom: zIsoDate,
    legalBasis: z.string(),
    brackets: z.array(bracketSchema).min(1),
  }),
  rounding: zRounding,
});

export type IrrfInput = z.infer<typeof inputSchema>;

export const irrfWithholding: FormulaDefinition<IrrfInput> = {
  key: 'tax.irrf.withholding',
  version: '1.0.0',
  title: 'Retenção de IRRF sobre aluguel',
  description:
    'Aplica a tabela progressiva mensal vigente sobre a base de cálculo, com memória de cálculo ' +
    'e referência à versão da tabela utilizada.',
  docPath: 'docs/formulas/tax.irrf.withholding.md',
  legalBasis: 'RIR/2018 art. 677 e ss.; tabela progressiva mensal vigente',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema,

  compute(input) {
    const rounding = input.rounding;
    const applies = input.payerIsLegalEntity && input.beneficiaryTaxRegime === 'pf';

    const steps = [
      moneyStep('gross', 'aluguel bruto do beneficiário', input.grossCents),
      {
        key: 'incidence',
        label: 'incidência',
        exact: null,
        display: applies
          ? 'retém — fonte PJ, beneficiário PF'
          : `não retém — beneficiário ${input.beneficiaryTaxRegime}`,
        unit: 'ratio' as const,
        detail: {
          payerIsLegalEntity: input.payerIsLegalEntity,
          beneficiaryTaxRegime: input.beneficiaryTaxRegime,
        },
      },
    ];

    if (!applies) {
      return {
        output: moneyOutput(Money.ZERO, rounding),
        steps: [...steps, moneyStep('withheld', 'IRRF retido', Money.ZERO)],
        references: [
          {
            type: 'configuration_set',
            id: input.table.configurationSetId,
            role: 'tabela IRRF consultada',
            detail: { version: input.table.version, validFrom: input.table.validFrom },
          },
        ],
        competence: competenceOf(input.competence),
      };
    }

    const base = Money.max(Money.ZERO, input.grossCents.minus(input.deductionsCents));
    steps.push(moneyStep('deductions', 'deduções legais', input.deductionsCents));
    steps.push(moneyStep('base', 'base de cálculo', base));

    // Primeira faixa cujo teto comporta a base; faixa aberta encerra a busca.
    const bracket =
      input.table.brackets.find((b) => b.upToCents === null || base.cents <= b.upToCents.cents) ??
      input.table.brackets[input.table.brackets.length - 1]!;

    const rate = bracket.ratePercent.dividedBy(HUNDRED);
    const gross = base.times(rate, rounding);
    const withheld = Money.max(Money.ZERO, gross.minus(bracket.deductionCents));

    steps.push({
      key: 'bracket',
      label: 'faixa aplicada',
      exact: bracket.ratePercent,
      display: `${bracket.ratePercent.toFixed(1)}%`,
      unit: 'percent',
      detail: {
        upToCents: bracket.upToCents ? bracket.upToCents.toString() : null,
        deductionCents: bracket.deductionCents.toString(),
        tableVersion: input.table.version,
        tableValidFrom: input.table.validFrom,
        legalBasis: input.table.legalBasis,
      },
    });
    steps.push(moneyStep('gross_tax', 'imposto pela alíquota', gross));
    steps.push(moneyStep('bracket_deduction', 'parcela a deduzir da faixa', bracket.deductionCents));
    steps.push(moneyStep('withheld', 'IRRF retido', withheld, { rounding: input.rounding }));

    // Alíquota efetiva — o que o proprietário pergunta ao ver o demonstrativo.
    if (!base.isZero) {
      steps.push({
        key: 'effective_rate',
        label: 'alíquota efetiva',
        exact: withheld.toDecimal().dividedBy(base.toDecimal()).times(HUNDRED),
        display: `${withheld.toDecimal().dividedBy(base.toDecimal()).times(HUNDRED).toFixed(2)}%`,
        unit: 'percent',
      });
    }

    return {
      output: moneyOutput(withheld, rounding),
      steps,
      references: [
        {
          type: 'configuration_set',
          id: input.table.configurationSetId,
          role: 'tabela IRRF aplicada',
          detail: {
            version: input.table.version,
            validFrom: input.table.validFrom,
            legalBasis: input.table.legalBasis,
          },
        },
      ],
      subject: { type: 'payout', id: input.payoutSubjectId },
      competence: competenceOf(input.competence),
    };
  },
};
