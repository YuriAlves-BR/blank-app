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
import { addMonths, competenceOf } from '../dates.js';
import { Decimal, ONE } from '../money/decimal.js';
import { Money } from '../money/money.js';

/**
 * IFRS 16 — posição de LOCATÁRIO da organização (V-09, §5.7).
 *
 * "Não uma flag": passivo de arrendamento pelo valor presente dos pagamentos,
 * ativo de direito de uso, cronograma de amortização e despesa de juros, e
 * REMENSURAÇÃO por reajuste de índice e por modificação de escopo.
 *
 * A taxa incremental de captação é entrada anual e é convertida para o período
 * mensal pela equivalência composta — não pela divisão por doze, que
 * subestimaria o passivo.
 */

export interface ScheduleLine {
  readonly periodIndex: number;
  readonly competence: string;
  readonly openingLiability: Money;
  readonly interest: Money;
  readonly payment: Money;
  readonly closingLiability: Money;
  readonly rouAmortization: Money;
  readonly closingRou: Money;
}

const inputSchema = z.object({
  contractId: z.string().uuid(),
  measurementDate: zIsoDate,
  reason: z.enum([
    'inicial',
    'remensuracao_indice',
    'modificacao_escopo',
    'remensuracao_prazo',
  ]),
  /** Taxa incremental de captação ao ano, em percentual (ex.: 12 = 12% a.a.). */
  annualRatePercent: zDecimal,
  termMonths: z.number().int().min(1),
  fixedPaymentCents: zMoneyCents,
  /** Pagamentos em início de período (antecipado) ou fim (postecipado). */
  paymentTiming: z.enum(['antecipado', 'postecipado']),
  /** Saldo do ativo de direito de uso antes da remensuração, quando houver. */
  priorRouCents: zMoneyCents.optional(),
  priorLiabilityCents: zMoneyCents.optional(),
  initialDirectCostsCents: zMoneyCents.optional(),
  rounding: zRounding,
});

export type Ifrs16Input = z.infer<typeof inputSchema>;

/**
 * O schema normaliza a entrada crua (centavos como string, taxa como texto) nos
 * tipos do domínio. `buildSchedule` opera sobre o NORMALIZADO; o motor de
 * cálculo recebe o CRU e normaliza por conta própria. Expor o parse é o que
 * permite ao chamador alimentar os dois a partir de uma única entrada, sem
 * divergir entre a memória de cálculo e o cronograma que vai ao razão.
 */
export function parseIfrs16Input(raw: unknown): Ifrs16Input {
  return inputSchema.parse(raw);
}

/** Taxa mensal equivalente à anual: (1+i)^(1/12) − 1. */
export function monthlyEquivalentRate(annualPercent: Decimal): Decimal {
  const annual = annualPercent.dividedBy(100);
  return ONE.plus(annual).pow(new Decimal(1).dividedBy(12)).minus(ONE);
}

export function buildSchedule(input: Ifrs16Input): {
  lines: ScheduleLine[];
  liability: Money;
  rouAsset: Money;
  monthlyRate: Decimal;
} {
  const monthlyRate = monthlyEquivalentRate(input.annualRatePercent);
  const payment = input.fixedPaymentCents;

  // Valor presente dos N pagamentos. Antecipado desconta a partir de t=0.
  let present = new Decimal(0);
  for (let t = 0; t < input.termMonths; t++) {
    const exponent = input.paymentTiming === 'antecipado' ? t : t + 1;
    present = present.plus(
      new Decimal(payment.cents.toString()).dividedBy(ONE.plus(monthlyRate).pow(exponent)),
    );
  }
  const liability = Money.fromCents(
    BigInt(present.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0)),
  );
  const rouAsset = liability.plus(input.initialDirectCostsCents ?? Money.ZERO);

  const lines: ScheduleLine[] = [];
  let openingLiability = liability;
  let openingRou = rouAsset;
  // Amortização linear do direito de uso pelo prazo do arrendamento.
  const rouParts = rouAsset.allocate(Array.from({ length: input.termMonths }, () => 1));

  for (let t = 0; t < input.termMonths; t++) {
    const competence = competenceOf(addMonths(input.measurementDate, t));
    const isAdvance = input.paymentTiming === 'antecipado';
    // No regime antecipado o pagamento ocorre antes de incidir juros no período.
    const baseForInterest = isAdvance ? openingLiability.minus(payment) : openingLiability;
    const interest = baseForInterest.times(monthlyRate, input.rounding);
    const closing = isAdvance
      ? baseForInterest.plus(interest)
      : openingLiability.plus(interest).minus(payment);
    const amortization = rouParts[t]!;
    const closingRou = openingRou.minus(amortization);

    lines.push({
      periodIndex: t,
      competence,
      openingLiability,
      interest,
      payment,
      // A última parcela zera o passivo: absorve o resíduo de arredondamento.
      closingLiability: t === input.termMonths - 1 ? Money.ZERO : closing,
      rouAmortization: amortization,
      closingRou: t === input.termMonths - 1 ? Money.ZERO : closingRou,
    });

    openingLiability = t === input.termMonths - 1 ? Money.ZERO : closing;
    openingRou = t === input.termMonths - 1 ? Money.ZERO : closingRou;
  }

  return { lines, liability, rouAsset, monthlyRate };
}

export const ifrs16Measurement: FormulaDefinition<Ifrs16Input> = {
  key: 'ifrs16.lease_liability',
  version: '1.0.0',
  title: 'Mensuração de passivo de arrendamento e ativo de direito de uso',
  description:
    'Valor presente dos pagamentos fixos pela taxa incremental de captação, ativo de direito de ' +
    'uso e cronograma de amortização e despesa de juros.',
  docPath: 'docs/formulas/ifrs16.lease_liability.md',
  legalBasis: 'CPC 06 (R2) / IFRS 16',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema,

  compute(input) {
    const { lines, liability, rouAsset, monthlyRate } = buildSchedule(input);
    const totalInterest = Money.sum(lines.map((l) => l.interest));
    const totalPayments = Money.sum(lines.map((l) => l.payment));

    const steps: Step[] = [
      moneyStep('fixed_payment', 'pagamento fixo mensal', input.fixedPaymentCents, {
        timing: input.paymentTiming,
        termMonths: input.termMonths,
      }),
      factorStep('monthly_rate', 'taxa mensal equivalente', monthlyRate, 10, {
        annualPercent: input.annualRatePercent.toFixed(6),
        method: '(1+i_a)^(1/12) − 1',
      }),
      moneyStep('liability', 'passivo de arrendamento (valor presente)', liability),
      moneyStep('rou_asset', 'ativo de direito de uso', rouAsset, {
        initialDirectCosts: (input.initialDirectCostsCents ?? Money.ZERO).toString(),
      }),
      moneyStep('total_payments', 'total de pagamentos no prazo', totalPayments),
      moneyStep('total_interest', 'despesa de juros no prazo', totalInterest),
      {
        key: 'schedule',
        label: `cronograma de ${lines.length} competências`,
        exact: null,
        display: `${lines.length} períodos`,
        unit: 'ratio',
        detail: {
          reason: input.reason,
          lines: lines.map((l) => ({
            periodIndex: l.periodIndex,
            competence: l.competence,
            opening: l.openingLiability.toString(),
            interest: l.interest.toString(),
            payment: l.payment.toString(),
            closing: l.closingLiability.toString(),
            rouAmortization: l.rouAmortization.toString(),
            closingRou: l.closingRou.toString(),
          })),
        },
      },
    ];

    if (input.priorLiabilityCents) {
      const delta = liability.minus(input.priorLiabilityCents);
      steps.push(
        moneyStep('remeasurement_delta', 'efeito da remensuração no passivo', delta, {
          reason: input.reason,
          priorLiability: input.priorLiabilityCents.toString(),
          // Remensuração por índice ajusta o ativo contra o passivo; por
          // modificação de escopo pode gerar resultado. O tratamento contábil
          // é declarado, não inferido.
          treatment:
            input.reason === 'remensuracao_indice'
              ? 'ajuste no ativo de direito de uso'
              : 'avaliar reconhecimento em resultado',
        }),
      );
    }

    return {
      output: moneyOutput(liability, input.rounding),
      steps,
      references: [
        { type: 'contract', id: input.contractId, role: 'head lease (posição de locatário)' },
      ],
      subject: { type: 'contract', id: input.contractId },
      competence: competenceOf(input.measurementDate),
    };
  },
};
