import { z } from 'zod';
import {
  type FormulaDefinition,
  type Step,
  moneyOutput,
  moneyStep,
  zIsoDate,
  zMoneyCents,
  zRounding,
} from '../calculation.js';
import { Money } from '../money/money.js';

/**
 * Imputação de pagamento (§4.6 `Settlement`, §5.3).
 *
 * "Liquidação, total ou parcial, com data, valor, instrumento, e REGRA DE
 * IMPUTAÇÃO explícita da ordem de quitação entre principal, encargos e multa."
 *
 * A ordem é do contrato, não do código. O default de mercado — multa, juros,
 * correção, encargos, principal — está semeado em `configuration_set` e é
 * confirmável pelo usuário (decisão 8 da sessão zero), nunca hardcoded aqui.
 *
 * Propriedades verificadas em §12.2: a imputação nunca produz saldo negativo e
 * nunca cria valor — a soma do que foi imputado é exatamente o valor pago, ou
 * o saldo devido quando o pagamento excede o débito.
 */

export const CHARGE_ORDER_KINDS = [
  'multa',
  'juros',
  'correcao',
  'encargos',
  'principal',
] as const;
export type ChargeOrderKind = (typeof CHARGE_ORDER_KINDS)[number];

/** Mapeia o `kind` do ChargeItem para a categoria de imputação. */
export function imputationCategory(chargeKind: string): ChargeOrderKind {
  switch (chargeKind) {
    case 'multa':
      return 'multa';
    case 'juros':
      return 'juros';
    case 'correcao':
      return 'correcao';
    case 'aluguel':
      return 'principal';
    default:
      return 'encargos';
  }
}

const itemSchema = z.object({
  chargeItemId: z.string().uuid(),
  kind: z.string(),
  description: z.string(),
  openCents: zMoneyCents,
});

const inputSchema = z.object({
  receivableId: z.string().uuid(),
  settledOn: zIsoDate,
  paymentCents: zMoneyCents,
  order: z.array(z.enum(CHARGE_ORDER_KINDS)).min(1),
  items: z.array(itemSchema).min(1),
  rounding: zRounding,
});

export type ImputationInput = z.infer<typeof inputSchema>;

export interface Allocation {
  readonly chargeItemId: string;
  readonly description: string;
  readonly amount: Money;
}

/**
 * Núcleo puro, reusado pelo caso de uso para gravar `settlement_allocation`.
 * Devolve a alocação por item e o que sobrou do pagamento (crédito).
 */
export function allocatePayment(input: ImputationInput): {
  allocations: Allocation[];
  remainingPayment: Money;
  remainingDebt: Money;
} {
  const byCategory = new Map<ChargeOrderKind, typeof input.items>();
  for (const item of input.items) {
    const category = imputationCategory(item.kind);
    const list = byCategory.get(category) ?? [];
    list.push(item);
    byCategory.set(category, list);
  }

  let available = input.paymentCents;
  const allocations: Allocation[] = [];

  for (const category of input.order) {
    for (const item of byCategory.get(category) ?? []) {
      if (available.isZero || available.isNegative) break;
      const amount = Money.min(available, item.openCents);
      if (amount.isZero) continue;
      allocations.push({
        chargeItemId: item.chargeItemId,
        description: item.description,
        amount,
      });
      available = available.minus(amount);
    }
  }

  const totalDebt = Money.sum(input.items.map((i) => i.openCents));
  const applied = Money.sum(allocations.map((a) => a.amount));
  return {
    allocations,
    remainingPayment: available,
    // Nunca negativo: se o pagamento excede o débito, a sobra vira crédito.
    remainingDebt: Money.max(Money.ZERO, totalDebt.minus(applied)),
  };
}

export const settlementImputation: FormulaDefinition<ImputationInput> = {
  key: 'finance.settlement.imputation',
  version: '1.0.0',
  title: 'Imputação de pagamento',
  description:
    'Distribui o valor pago entre os itens do título na ordem de quitação declarada no contrato, ' +
    'sem produzir saldo negativo e sem criar valor.',
  docPath: 'docs/formulas/finance.settlement.imputation.md',
  legalBasis: 'CC arts. 352 a 355 (imputação do pagamento)',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema,

  compute(input) {
    const { allocations, remainingPayment, remainingDebt } = allocatePayment(input);
    const applied = Money.sum(allocations.map((a) => a.amount));

    const steps: Step[] = [
      moneyStep('payment', 'valor pago', input.paymentCents, { settledOn: input.settledOn }),
      {
        key: 'order',
        label: 'ordem de imputação contratada',
        exact: null,
        display: input.order.join(' → '),
        unit: 'ratio',
        detail: { order: input.order },
      },
    ];

    allocations.forEach((a, i) => {
      steps.push(
        moneyStep(`allocation_${i}`, a.description, a.amount, { chargeItemId: a.chargeItemId }),
      );
    });

    steps.push(moneyStep('applied', 'total imputado', applied));
    steps.push(moneyStep('remaining_debt', 'saldo do título após a liquidação', remainingDebt));
    if (!remainingPayment.isZero) {
      steps.push(
        moneyStep('credit', 'crédito a favor do pagador', remainingPayment, {
          note: 'pagamento excedeu o débito; a sobra não é imputada',
        }),
      );
    }

    // Invariantes verificadas em execução, não só em teste.
    if (applied.plus(remainingPayment).cents !== input.paymentCents.cents) {
      throw new Error('imputação criou ou destruiu valor — invariante da §5.3 violada');
    }
    if (remainingDebt.isNegative) {
      throw new Error('imputação produziu saldo negativo — invariante da §12.2 violada');
    }

    return {
      output: moneyOutput(applied, input.rounding),
      steps,
      references: [
        { type: 'receivable', id: input.receivableId, role: 'título liquidado' },
        ...allocations.map((a) => ({
          type: 'charge_item' as const,
          id: a.chargeItemId,
          role: `imputação em ${a.description}`,
        })),
      ],
      subject: { type: 'receivable', id: input.receivableId },
    };
  },
};

/**
 * Purga da mora (§6.6, art. 62 II da Lei 8.245/91).
 *
 * O valor de purga é o débito COM TODOS OS ACESSÓRIOS — aluguéis, multas,
 * juros, correção, custas e honorários. Errar para menos invalida a purga e o
 * locatário perde o imóvel; errar para mais é cobrança indevida. Por isso cada
 * componente entra como item explícito e a memória de cálculo é entregue junto
 * com o prazo.
 */
const purgeSchema = z.object({
  contractId: z.string().uuid(),
  legalCaseId: z.string().uuid().optional(),
  referenceOn: zIsoDate,
  deadlineOn: zIsoDate,
  components: z
    .array(
      z.object({
        label: z.string(),
        amountCents: zMoneyCents,
        calculationId: z.string().uuid().optional(),
      }),
    )
    .min(1),
  rounding: zRounding,
});

export const purgeOfDefault: FormulaDefinition<z.infer<typeof purgeSchema>> = {
  key: 'lease.default.purge',
  version: '1.0.0',
  title: 'Valor de purga da mora',
  description:
    'Soma do débito com todos os acessórios exigidos para a purga, com prazo monitorado.',
  docPath: 'docs/formulas/finance.settlement.imputation.md',
  legalBasis: 'Lei 8.245/91, art. 62, II',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: purgeSchema,

  compute(input) {
    const total = Money.sum(input.components.map((c) => c.amountCents));
    const references = [
      { type: 'contract' as const, id: input.contractId, role: 'contrato em cobrança' },
    ];
    for (const c of input.components) {
      if (c.calculationId) {
        references.push({
          type: 'calculation' as never,
          id: c.calculationId,
          role: `derivação de ${c.label}`,
        });
      }
    }

    return {
      output: moneyOutput(total, input.rounding),
      steps: [
        ...input.components.map((c, i) =>
          moneyStep(`component_${i}`, c.label, c.amountCents, { calculationId: c.calculationId }),
        ),
        moneyStep('purge_total', 'valor total da purga', total, {
          referenceOn: input.referenceOn,
          deadlineOn: input.deadlineOn,
          note: 'valor válido na data de referência; recalcular se a purga ocorrer depois',
        }),
      ],
      references,
      subject: { type: 'contract', id: input.contractId },
    };
  },
};
