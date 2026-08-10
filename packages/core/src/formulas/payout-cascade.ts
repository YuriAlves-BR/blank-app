import { z } from 'zod';
import {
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
import { competenceOf } from '../dates.js';
import { HUNDRED } from '../money/decimal.js';
import { Money } from '../money/money.js';

/**
 * Cascata de repasse (§5.4) e distribuição entre beneficiários (P-08).
 *
 * O demonstrativo enviado ao proprietário é gerado A PARTIR destas Calculation,
 * nunca de valores recalculados na renderização — é isso que garante que o PDF
 * e a tela exibam exatamente o mesmo número.
 */

// -- Taxa de administração ---------------------------------------------------

const adminFeeSchema = z.object({
  contractId: z.string().uuid(),
  grossRentCents: zMoneyCents,
  passthroughChargesCents: zMoneyCents,
  /** Base configurável (§5.4): bruto ou líquido de encargos. */
  feeBase: z.enum(['aluguel_bruto', 'bruto_com_encargos']),
  feePercent: zDecimal,
  minimumFeeCents: zMoneyCents.optional(),
  competence: zIsoDate,
  rounding: zRounding,
});

export const adminFee: FormulaDefinition<z.infer<typeof adminFeeSchema>> = {
  key: 'payout.admin_fee',
  version: '1.0.0',
  title: 'Taxa de administração',
  description: 'Percentual sobre a base declarada no contrato de administração, com piso opcional.',
  docPath: 'docs/formulas/payout.md',
  legalBasis: 'Contrato de administração; Lei 6.530/78 (atividade de administração de imóveis)',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: adminFeeSchema,

  compute(input) {
    const rounding = input.rounding;
    const base =
      input.feeBase === 'bruto_com_encargos'
        ? input.grossRentCents.plus(input.passthroughChargesCents)
        : input.grossRentCents;
    const rate = input.feePercent.dividedBy(HUNDRED);
    const raw = base.times(rate, rounding);
    const fee = input.minimumFeeCents ? Money.max(raw, input.minimumFeeCents) : raw;

    const steps: Step[] = [
      moneyStep('fee_base', `base da taxa (${input.feeBase})`, base, {
        grossRent: input.grossRentCents.toString(),
        passthrough: input.passthroughChargesCents.toString(),
      }),
      factorStep('fee_rate', 'alíquota da taxa', rate, 6, {
        percent: input.feePercent.toFixed(4),
      }),
      moneyStep('fee', 'taxa de administração', fee, { rounding: input.rounding }),
    ];
    if (input.minimumFeeCents && fee.equals(input.minimumFeeCents) && !raw.equals(fee)) {
      steps.splice(2, 0, moneyStep('fee_floor', 'piso contratual aplicado', input.minimumFeeCents, {
        calculated: raw.toString(),
      }));
    }

    return {
      output: moneyOutput(fee, rounding),
      steps,
      references: [{ type: 'contract', id: input.contractId, role: 'contrato de administração' }],
      subject: { type: 'contract', id: input.contractId },
      competence: competenceOf(input.competence),
    };
  },
};

// -- Cascata -----------------------------------------------------------------

const lineSchema = z.object({
  kind: z.enum([
    'aluguel_bruto',
    'encargo_repassavel',
    'taxa_administracao',
    'encargo_adiantado',
    'retencao_irrf',
    'desconto',
    'provisao',
  ]),
  label: z.string(),
  amountCents: zMoneyCents,
  /** Calculation que produziu esta linha, quando houver (§5.4). */
  calculationId: z.string().uuid().optional(),
});

const cascadeSchema = z.object({
  contractId: z.string().uuid(),
  beneficiaryId: z.string().uuid(),
  competence: zIsoDate,
  lines: z.array(lineSchema).min(1),
  rounding: zRounding,
});

/** Sinal de cada natureza na cascata: crédito ao proprietário (+) ou dedução (−). */
const SIGN: Record<z.infer<typeof lineSchema>['kind'], 1 | -1> = {
  aluguel_bruto: 1,
  encargo_repassavel: 1,
  taxa_administracao: -1,
  encargo_adiantado: -1,
  retencao_irrf: -1,
  desconto: -1,
  provisao: -1,
};

export const payoutCascade: FormulaDefinition<z.infer<typeof cascadeSchema>> = {
  key: 'payout.cascade',
  version: '1.0.0',
  title: 'Cascata de repasse',
  description:
    'Aluguel bruto + encargos repassáveis − taxa de administração − encargos adiantados ' +
    '− retenções tributárias − descontos e provisões = líquido a repassar.',
  docPath: 'docs/formulas/payout.md',
  legalBasis: 'Contrato de administração; Lei 8.245/91, arts. 22 e 25 (encargos e sua responsabilidade)',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: cascadeSchema,

  compute(input) {
    const steps: Step[] = [];
    const references: Reference[] = [
      { type: 'contract', id: input.contractId, role: 'contrato do repasse' },
    ];

    let net = Money.ZERO;
    let ordinal = 0;
    for (const line of input.lines) {
      const signed = SIGN[line.kind] === 1 ? line.amountCents : line.amountCents.negate();
      net = net.plus(signed);
      steps.push(
        moneyStep(`line_${ordinal++}_${line.kind}`, line.label, signed, {
          kind: line.kind,
          absolute: line.amountCents.toString(),
          runningTotal: net.toString(),
          calculationId: line.calculationId,
        }),
      );
      if (line.calculationId) {
        references.push({
          type: 'calculation',
          id: line.calculationId,
          role: `derivação da linha "${line.label}"`,
        });
      }
    }

    steps.push(moneyStep('net', 'líquido a repassar', net));

    return {
      output: moneyOutput(net, input.rounding),
      steps,
      references,
      subject: { type: 'contract', id: input.contractId },
      competence: competenceOf(input.competence),
    };
  },
};

// -- Distribuição entre beneficiários (P-08) ---------------------------------

const distributionSchema = z.object({
  contractId: z.string().uuid(),
  competence: zIsoDate,
  netCents: zMoneyCents,
  beneficiaries: z
    .array(
      z.object({
        id: z.string().uuid(),
        name: z.string(),
        weight: zDecimal, // fração ideal ou percentual explícito
        receivesResidual: z.boolean(),
      }),
    )
    .min(1),
  rounding: zRounding,
});

export const payoutDistribution: FormulaDefinition<z.infer<typeof distributionSchema>> = {
  key: 'payout.distribution',
  version: '1.0.0',
  title: 'Distribuição do líquido entre beneficiários',
  description:
    'Rateia o líquido conforme a regra do contrato. O resíduo de arredondamento é atribuído ' +
    'deterministicamente ao beneficiário marcado, ou ao de maior fração.',
  docPath: 'docs/formulas/payout.md',
  legalBasis: 'Fração ideal ou regra de rateio pactuada; CC arts. 1.314 e ss. (condomínio)',
  outputUnit: 'BRL',
  defaultRounding: 'half_up',
  scale: 2,
  inputSchema: distributionSchema,

  compute(input) {
    const residualIndex = input.beneficiaries.findIndex((b) => b.receivesResidual);
    const shares = input.netCents.allocate(
      input.beneficiaries.map((b) => b.weight),
      residualIndex >= 0 ? residualIndex : undefined,
    );

    const totalWeight = input.beneficiaries.reduce(
      (acc, b) => acc.plus(b.weight),
      input.beneficiaries[0]!.weight.times(0),
    );

    const steps: Step[] = [moneyStep('net', 'líquido a distribuir', input.netCents)];
    input.beneficiaries.forEach((b, i) => {
      steps.push(
        moneyStep(`share_${i}`, b.name, shares[i]!, {
          beneficiaryId: b.id,
          weight: b.weight.toFixed(6),
          sharePercent: b.weight.dividedBy(totalWeight).times(100).toFixed(4),
          receivesResidual: b.receivesResidual,
        }),
      );
    });

    // Invariante verificada por propriedade em §12.2: a soma das partes é
    // exatamente o total, sob qualquer conjunto de pesos.
    const sum = Money.sum(shares);
    if (!sum.equals(input.netCents)) {
      throw new Error(
        `rateio não fecha: soma ${sum} ≠ total ${input.netCents} (invariante de §5.4 violada)`,
      );
    }
    steps.push(moneyStep('checksum', 'soma das partes (conferência)', sum));

    return {
      output: moneyOutput(input.netCents, input.rounding),
      steps,
      references: [{ type: 'contract', id: input.contractId, role: 'contrato do repasse' }],
      subject: { type: 'contract', id: input.contractId },
      competence: competenceOf(input.competence),
    };
  },
};
