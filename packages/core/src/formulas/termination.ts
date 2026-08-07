import { z } from 'zod';
import {
  type FormulaDefinition,
  type Step,
  factorStep,
  moneyOutput,
  moneyStep,
  zDecimal,
  zIsoDate,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { diffDays } from '../dates.js';
import { Decimal, HUNDRED } from '../money/decimal.js';
import { Money } from '../money/money.js';

/**
 * Rescisão (§6.7).
 *
 * Art. 4º da Lei 8.245/91: na devolução antecipada, a multa é reduzida
 * PROPORCIONALMENTE ao período cumprido. A proporcionalidade não é opcional
 * quando o contrato é por prazo determinado — é regra legal, e é por isso que
 * `proportional` existe como entrada apenas para representar contratos que
 * pactuaram multa integral em hipótese não abrangida pelo artigo.
 */

const penaltySchema = z.object({
  contractId: z.string().uuid(),
  monthlyRentCents: zMoneyCents,
  /** Multa contratada, expressa em meses de aluguel. */
  penaltyMonths: zDecimal,
  contractStart: zIsoDate,
  contractEnd: zIsoDate,
  terminationOn: zIsoDate,
  proportional: z.boolean(),
  rounding: zRounding,
});

export const terminationPenalty: FormulaDefinition<z.infer<typeof penaltySchema>> = {
  key: 'lease.termination.penalty',
  version: '1.0.0',
  title: 'Multa rescisória proporcional',
  description:
    'Multa contratada em meses de aluguel, reduzida proporcionalmente ao período ainda não ' +
    'cumprido do contrato.',
  docPath: 'docs/formulas/lease.termination.md',
  legalBasis: 'Lei 8.245/91, art. 4º; CC art. 413',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: penaltySchema,

  compute(input) {
    const totalDays = diffDays(input.contractStart, input.contractEnd) + 1;
    // Art. 4º incide sobre DEVOLUÇÃO ANTECIPADA. Encerrar no último dia — ou
    // depois — é término natural do prazo, não antecipação: não há multa. Sem
    // este corte, o modelo de dias inclusivos deixaria um dia residual de multa
    // num contrato integralmente cumprido.
    const remainingDays =
      diffDays(input.terminationOn, input.contractEnd) <= 0
        ? 0
        : Math.min(totalDays, diffDays(input.terminationOn, input.contractEnd) + 1);
    const elapsedDays = totalDays - remainingDays;

    const full = input.monthlyRentCents.times(input.penaltyMonths, input.rounding);
    const ratio = totalDays > 0 ? new Decimal(remainingDays).dividedBy(totalDays) : new Decimal(0);
    const amount = input.proportional ? full.times(ratio, input.rounding) : full;

    const steps: Step[] = [
      moneyStep('monthly_rent', 'aluguel vigente', input.monthlyRentCents),
      moneyStep('full_penalty', `multa integral (${input.penaltyMonths.toFixed(2)} aluguéis)`, full),
      {
        key: 'remaining_ratio',
        label: 'período remanescente ÷ prazo total',
        exact: ratio,
        display: `${remainingDays}/${totalDays}`,
        unit: 'ratio',
        detail: {
          contractStart: input.contractStart,
          contractEnd: input.contractEnd,
          terminationOn: input.terminationOn,
          elapsedDays,
          remainingDays,
          totalDays,
        },
      },
    ];
    if (!input.proportional) {
      steps.push(
        factorStep('proportionality_waived', 'proporcionalidade não aplicada', new Decimal(1), 4, {
          note: 'cláusula pactuou multa integral; art. 4º não incide na hipótese',
        }),
      );
    }
    steps.push(moneyStep('penalty', 'multa rescisória devida', amount, { rounding: input.rounding }));

    return {
      output: moneyOutput(amount, input.rounding),
      steps,
      references: [{ type: 'contract', id: input.contractId, role: 'contrato rescindido' }],
      subject: { type: 'contract', id: input.contractId },
    };
  },
};

/**
 * Apuração consolidada da rescisão (§6.7): multa + débitos + danos − garantia.
 * Produz o termo de quitação ou o saldo devedor.
 */
const balanceSchema = z.object({
  contractId: z.string().uuid(),
  penaltyCents: zMoneyCents,
  openDebtCents: zMoneyCents,
  damagesCents: zMoneyCents,
  utilitiesCents: zMoneyCents,
  guaranteeAppliedCents: zMoneyCents,
  creditsCents: zMoneyCents,
  rounding: zRounding,
  penaltyCalculationId: z.string().uuid().optional(),
  damagesCalculationId: z.string().uuid().optional(),
});

export const terminationBalance: FormulaDefinition<z.infer<typeof balanceSchema>> = {
  key: 'lease.termination.balance',
  version: '1.0.0',
  title: 'Apuração consolidada da rescisão',
  description:
    'Multa proporcional, débitos em aberto, danos apurados na vistoria de saída e contas de ' +
    'concessionária, deduzidas a garantia executada e os créditos do locatário.',
  docPath: 'docs/formulas/lease.termination.md',
  legalBasis: 'Lei 8.245/91, arts. 4º, 22, 23 e 38',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: balanceSchema,

  compute(input) {
    const debits = Money.sum([
      input.penaltyCents,
      input.openDebtCents,
      input.damagesCents,
      input.utilitiesCents,
    ]);
    const credits = input.guaranteeAppliedCents.plus(input.creditsCents);
    const balance = debits.minus(credits);

    const references = [
      { type: 'contract' as const, id: input.contractId, role: 'contrato rescindido' },
    ];
    for (const [id, role] of [
      [input.penaltyCalculationId, 'derivação da multa proporcional'],
      [input.damagesCalculationId, 'derivação dos danos apurados'],
    ] as const) {
      if (id) references.push({ type: 'calculation' as never, id, role });
    }

    return {
      output: moneyOutput(balance, input.rounding),
      steps: [
        moneyStep('penalty', 'multa rescisória', input.penaltyCents, {
          calculationId: input.penaltyCalculationId,
        }),
        moneyStep('open_debt', 'débitos em aberto', input.openDebtCents),
        moneyStep('damages', 'danos apurados na vistoria de saída', input.damagesCents, {
          calculationId: input.damagesCalculationId,
        }),
        moneyStep('utilities', 'contas de concessionária', input.utilitiesCents),
        moneyStep('debits_total', 'total devido pelo locatário', debits),
        moneyStep('guarantee', 'garantia executada', input.guaranteeAppliedCents.negate()),
        moneyStep('credits', 'créditos do locatário', input.creditsCents.negate()),
        moneyStep(
          'balance',
          balance.isNegative ? 'saldo a devolver ao locatário' : 'saldo devedor do locatário',
          balance,
          { quittance: balance.isZero },
        ),
      ],
      references,
      subject: { type: 'contract', id: input.contractId },
    };
  },
};

/**
 * Aluguel variável com mínimo garantido (§5.6, V-08).
 *
 * `devido = max(mínimo, alíquota × faturamento_apurado)`. A diferença é cobrada
 * na competência seguinte, e o faturamento declarado exige documento
 * comprobatório com prazo monitorado.
 */
const variableSchema = z.object({
  contractId: z.string().uuid(),
  competence: zIsoDate,
  minimumCents: zMoneyCents,
  ratePercent: zDecimal,
  declaredRevenueCents: zMoneyCents,
  alreadyChargedCents: zMoneyCents,
  revenueDocumentId: z.string().uuid().optional(),
  rounding: zRounding,
});

export const variableRent: FormulaDefinition<z.infer<typeof variableSchema>> = {
  key: 'lease.variable_rent',
  version: '1.0.0',
  title: 'Aluguel variável com mínimo garantido',
  description:
    'Maior valor entre o mínimo garantido e o percentual sobre o faturamento declarado, ' +
    'deduzido o que já foi cobrado na competência.',
  docPath: 'docs/formulas/lease.variable_rent.md',
  legalBasis: 'Cláusula de aluguel percentual; Lei 8.245/91, art. 17',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: variableSchema,

  compute(input) {
    const rate = input.ratePercent.dividedBy(HUNDRED);
    const percentual = input.declaredRevenueCents.times(rate, input.rounding);
    const devido = Money.max(input.minimumCents, percentual);
    const diferenca = Money.max(Money.ZERO, devido.minus(input.alreadyChargedCents));

    const references = [
      { type: 'contract' as const, id: input.contractId, role: 'contrato de locação comercial' },
    ];
    if (input.revenueDocumentId) {
      references.push({
        type: 'document' as never,
        id: input.revenueDocumentId,
        role: 'comprovante de faturamento declarado',
      });
    }

    return {
      output: moneyOutput(diferenca, input.rounding),
      steps: [
        moneyStep('declared_revenue', 'faturamento declarado', input.declaredRevenueCents),
        factorStep('rate', 'alíquota sobre faturamento', rate, 6, {
          percent: input.ratePercent.toFixed(4),
        }),
        moneyStep('percentual', 'aluguel percentual', percentual),
        moneyStep('minimum', 'mínimo garantido', input.minimumCents),
        moneyStep('devido', 'devido na competência', devido, {
          criterion: percentual.compare(input.minimumCents) > 0 ? 'percentual' : 'minimo_garantido',
        }),
        moneyStep('already_charged', 'já cobrado na competência', input.alreadyChargedCents),
        moneyStep('difference', 'diferença a cobrar', diferenca, { rounding: input.rounding }),
      ],
      references,
      subject: { type: 'contract', id: input.contractId },
      competence: input.competence,
    };
  },
};
