import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CalculationEngine, type FormulaContext } from '../calculation.js';
import { Decimal } from '../money/decimal.js';
import { Money } from '../money/money.js';
import { buildSchedule, ifrs16Measurement, monthlyEquivalentRate } from './ifrs16.js';
import { allocatePayment, purgeOfDefault, settlementImputation } from './imputation.js';
import { registry } from './index.js';
import { terminationBalance, terminationPenalty, variableRent } from './termination.js';

const engine = new CalculationEngine(registry);
const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const ctx: FormulaContext = {
  computedAt: new Date('2026-08-01T12:00:00Z'),
  organizationId: uuid(1),
  actorKind: 'user',
  engineVersion: CalculationEngine.VERSION,
};

describe('imputação de pagamento (§5.3, art. 352-355 CC)', () => {
  const items = [
    { chargeItemId: uuid(10), kind: 'aluguel', description: 'aluguel 07/2026', openCents: '1231462' },
    { chargeItemId: uuid(11), kind: 'condominio', description: 'condomínio', openCents: '48000' },
    { chargeItemId: uuid(12), kind: 'multa', description: 'multa 10%', openCents: '123146' },
    { chargeItemId: uuid(13), kind: 'juros', description: 'juros de mora', openCents: '10262' },
  ];
  const base = {
    receivableId: uuid(2),
    settledOn: '2026-08-04',
    order: ['multa', 'juros', 'correcao', 'encargos', 'principal'] as const,
    items,
    rounding: 'half_up' as const,
  };

  it('pagamento parcial quita primeiro os acessórios, na ordem contratada', () => {
    const d = engine.execute(settlementImputation, { ...base, paymentCents: '200000' }, ctx);
    const keys = d.steps.filter((s) => s.key.startsWith('allocation_')).map((s) => s.label);
    expect(keys).toEqual(['multa 10%', 'juros de mora', 'condomínio', 'aluguel 07/2026']);
    // 200.000 = 123.146 (multa) + 10.262 (juros) + 48.000 (cond.) + 18.592 (aluguel)
    expect(d.output.money!.formatBRL()).toBe('R$ 2.000,00');
    expect(d.steps.find((s) => s.key === 'remaining_debt')!.display).toBe('R$ 12.128,70');
  });

  it('ordem diferente produz imputação diferente — por isso ela é do contrato', () => {
    const principalFirst = engine.execute(
      settlementImputation,
      { ...base, paymentCents: '200000', order: ['principal', 'multa', 'juros', 'encargos'] },
      ctx,
    );
    expect(
      principalFirst.steps.filter((s) => s.key.startsWith('allocation_')).map((s) => s.label),
    ).toEqual(['aluguel 07/2026']);
  });

  it('EXCEÇÃO: pagamento acima do débito vira crédito, não saldo negativo', () => {
    const d = engine.execute(settlementImputation, { ...base, paymentCents: '2000000' }, ctx);
    expect(d.steps.find((s) => s.key === 'remaining_debt')!.display).toBe('R$ 0,00');
    expect(d.steps.find((s) => s.key === 'credit')!.display).toBe('R$ 5.871,30');
  });

  it('EXCEÇÃO: pagamento zero não imputa nada e mantém o débito íntegro', () => {
    const d = engine.execute(settlementImputation, { ...base, paymentCents: '0' }, ctx);
    expect(d.output.money!.isZero).toBe(true);
    expect(d.steps.find((s) => s.key === 'remaining_debt')!.display).toBe('R$ 14.128,70');
  });

  it('PROPRIEDADE: nunca produz saldo negativo e nunca cria valor (§12.2)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 9n }),
        fc.array(fc.bigInt({ min: 0n, max: 10n ** 7n }), { minLength: 1, maxLength: 8 }),
        (payment, opens) => {
          const result = allocatePayment({
            receivableId: uuid(2),
            settledOn: '2026-08-04',
            paymentCents: Money.fromCents(payment),
            order: ['multa', 'juros', 'correcao', 'encargos', 'principal'],
            items: opens.map((o, i) => ({
              chargeItemId: uuid(100 + i),
              kind: i % 2 === 0 ? 'aluguel' : 'multa',
              description: `item ${i}`,
              openCents: Money.fromCents(o),
            })),
            rounding: 'half_up',
          });
          const applied = Money.sum(result.allocations.map((a) => a.amount));
          expect(result.remainingDebt.isNegative).toBe(false);
          expect(applied.plus(result.remainingPayment).cents).toBe(payment);
          expect(applied.cents <= opens.reduce((a, b) => a + b, 0n)).toBe(true);
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe('purga da mora (§6.6, art. 62 II)', () => {
  it('soma todos os acessórios e carrega o prazo na memória de cálculo', () => {
    const d = engine.execute(
      purgeOfDefault,
      {
        contractId: uuid(3),
        referenceOn: '2026-08-04',
        deadlineOn: '2026-08-19',
        rounding: 'half_up',
        components: [
          { label: 'aluguéis em aberto', amountCents: '2462924' },
          { label: 'multa', amountCents: '246292', calculationId: uuid(20) },
          { label: 'juros de mora', amountCents: '20524', calculationId: uuid(21) },
          { label: 'custas processuais', amountCents: '50000' },
          { label: 'honorários (10%)', amountCents: '246292' },
        ],
      },
      ctx,
    );
    expect(d.output.money!.formatBRL()).toBe('R$ 30.260,32');
    expect(d.steps.find((s) => s.key === 'purge_total')!.detail!.deadlineOn).toBe('2026-08-19');
    expect(d.references.filter((r) => r.type === 'calculation')).toHaveLength(2);
  });
});

describe('rescisão (§6.7, art. 4º)', () => {
  const base = {
    contractId: uuid(4),
    monthlyRentCents: '1231462',
    penaltyMonths: '3',
    contractStart: '2023-06-01',
    contractEnd: '2028-05-31',
    rounding: 'half_up' as const,
  };

  it('reduz a multa proporcionalmente ao período cumprido', () => {
    const d = engine.execute(
      terminationPenalty,
      { ...base, terminationOn: '2026-08-31', proportional: true },
      ctx,
    );
    const full = Money.fromCents(1231462n).times(new Decimal(3));
    expect(d.output.money!.cents).toBeLessThan(full.cents);
    const ratio = d.steps.find((s) => s.key === 'remaining_ratio')!;
    expect(ratio.display).toMatch(/^\d+\/1827$/);
  });

  it('EXCEÇÃO: encerrar no último dia é término natural, não antecipação — multa zero', () => {
    const d = engine.execute(
      terminationPenalty,
      { ...base, terminationOn: '2028-05-31', proportional: true },
      ctx,
    );
    expect(d.output.money!.isZero).toBe(true);
  });

  it('EXCEÇÃO: rescisão no primeiro dia cobra a multa integral', () => {
    const d = engine.execute(
      terminationPenalty,
      { ...base, terminationOn: '2023-06-01', proportional: true },
      ctx,
    );
    expect(d.output.money!.formatBRL()).toBe('R$ 36.943,86');
  });

  it('EXCEÇÃO: sem proporcionalidade a multa é integral e o passo registra a razão', () => {
    const d = engine.execute(
      terminationPenalty,
      { ...base, terminationOn: '2026-08-31', proportional: false },
      ctx,
    );
    expect(d.output.money!.formatBRL()).toBe('R$ 36.943,86');
    expect(d.steps.map((s) => s.key)).toContain('proportionality_waived');
  });

  it('PROPRIEDADE: a multa proporcional é monotônica decrescente no tempo cumprido', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1800 }), fc.integer({ min: 0, max: 1800 }), (d1, d2) => {
        const at = (days: number) => {
          const date = new Date(Date.UTC(2023, 5, 1 + days)).toISOString().slice(0, 10);
          return engine.execute(
            terminationPenalty,
            { ...base, terminationOn: date, proportional: true },
            ctx,
          ).output.money!.cents;
        };
        const [lo, hi] = d1 <= d2 ? [d1, d2] : [d2, d1];
        expect(at(lo) >= at(hi)).toBe(true);
      }),
      { numRuns: 120 },
    );
  });

  it('apuração consolidada produz quitação ou saldo devedor', () => {
    const d = engine.execute(
      terminationBalance,
      {
        contractId: uuid(4),
        penaltyCents: '2000000',
        openDebtCents: '1231462',
        damagesCents: '350000',
        utilitiesCents: '48000',
        guaranteeAppliedCents: '3360000',
        creditsCents: '0',
        rounding: 'half_up',
      },
      ctx,
    );
    // 20.000 + 12.314,62 + 3.500 + 480 − 33.600 = 2.694,62
    expect(d.output.money!.formatBRL()).toBe('R$ 2.694,62');
    expect(d.steps.at(-1)!.label).toContain('saldo devedor');
  });

  it('saldo negativo é rotulado como devolução, não como dívida', () => {
    const d = engine.execute(
      terminationBalance,
      {
        contractId: uuid(4),
        penaltyCents: '0',
        openDebtCents: '0',
        damagesCents: '0',
        utilitiesCents: '0',
        guaranteeAppliedCents: '336000',
        creditsCents: '0',
        rounding: 'half_up',
      },
      ctx,
    );
    expect(d.steps.at(-1)!.label).toContain('devolver');
  });
});

describe('aluguel variável (§5.6, V-08)', () => {
  const base = {
    contractId: uuid(5),
    competence: '2026-07-01',
    minimumCents: '1000000',
    ratePercent: '6',
    alreadyChargedCents: '1000000',
    rounding: 'half_up' as const,
  };

  it('cobra a diferença quando o percentual supera o mínimo', () => {
    const d = engine.execute(variableRent, { ...base, declaredRevenueCents: '25000000' }, ctx);
    // 6% de 250.000 = 15.000 > mínimo 10.000 ⇒ diferença 5.000
    expect(d.output.money!.formatBRL()).toBe('R$ 5.000,00');
    expect(d.steps.find((s) => s.key === 'devido')!.detail!.criterion).toBe('percentual');
  });

  it('EXCEÇÃO: faturamento baixo mantém o mínimo garantido e não gera diferença', () => {
    const d = engine.execute(variableRent, { ...base, declaredRevenueCents: '5000000' }, ctx);
    expect(d.output.money!.isZero).toBe(true);
    expect(d.steps.find((s) => s.key === 'devido')!.detail!.criterion).toBe('minimo_garantido');
  });

  it('EXCEÇÃO: faturamento zero declarado ainda deve o mínimo', () => {
    const d = engine.execute(
      variableRent,
      { ...base, declaredRevenueCents: '0', alreadyChargedCents: '0' },
      ctx,
    );
    expect(d.output.money!.formatBRL()).toBe('R$ 10.000,00');
  });

  it('PROPRIEDADE: o devido nunca é inferior ao mínimo garantido', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 10n }), (revenue) => {
        const d = engine.execute(
          variableRent,
          { ...base, declaredRevenueCents: revenue.toString(), alreadyChargedCents: '0' },
          ctx,
        );
        expect(d.output.money!.cents >= 1_000_000n).toBe(true);
      }),
      { numRuns: 150 },
    );
  });
});

describe('IFRS 16 (§5.7, V-09)', () => {
  const base = {
    contractId: uuid(6),
    measurementDate: '2026-01-01',
    reason: 'inicial' as const,
    annualRatePercent: '12',
    termMonths: 36,
    fixedPaymentCents: '1000000',
    paymentTiming: 'postecipado' as const,
    rounding: 'half_up' as const,
  };

  it('a taxa mensal é a equivalente composta, não a anual dividida por doze', () => {
    const monthly = monthlyEquivalentRate(new Decimal(12));
    expect(monthly.toFixed(8)).toBe('0.00948879');
    // 12%/12 = 1% superestimaria a taxa e subestimaria o passivo.
    expect(monthly.lessThan(new Decimal('0.01'))).toBe(true);
  });

  it('produz passivo, ativo de direito de uso e cronograma completo', () => {
    const d = engine.execute(ifrs16Measurement, base, ctx);
    const schedule = d.steps.find((s) => s.key === 'schedule')!;
    expect((schedule.detail!.lines as unknown[]).length).toBe(36);
    expect(d.output.money!.cents).toBeGreaterThan(0n);
    // O passivo é menor que a soma nominal dos pagamentos: é valor presente.
    expect(d.output.money!.cents).toBeLessThan(36n * 1_000_000n);
  });

  it('o cronograma zera o passivo e o ativo ao fim do prazo', () => {
    const { lines, liability, rouAsset } = buildSchedule({
      ...base,
      annualRatePercent: new Decimal(12),
      fixedPaymentCents: Money.fromCents(1_000_000n),
      rounding: 'half_up',
    } as never);
    expect(lines.at(-1)!.closingLiability.isZero).toBe(true);
    expect(lines.at(-1)!.closingRou.isZero).toBe(true);
    // A amortização do direito de uso soma exatamente o ativo inicial.
    expect(Money.sum(lines.map((l) => l.rouAmortization)).cents).toBe(rouAsset.cents);
    expect(liability.cents).toBeGreaterThan(0n);
  });

  it('EXCEÇÃO: pagamento antecipado produz passivo maior que o postecipado', () => {
    const posterior = engine.execute(ifrs16Measurement, base, ctx).output.money!;
    const anterior = engine.execute(
      ifrs16Measurement,
      { ...base, paymentTiming: 'antecipado' },
      ctx,
    ).output.money!;
    expect(anterior.cents).toBeGreaterThan(posterior.cents);
  });

  it('EXCEÇÃO: taxa zero torna o passivo igual à soma nominal', () => {
    const d = engine.execute(ifrs16Measurement, { ...base, annualRatePercent: '0' }, ctx);
    expect(d.output.money!.cents).toBe(36n * 1_000_000n);
  });

  it('remensuração por índice registra o efeito e o tratamento contábil', () => {
    const d = engine.execute(
      ifrs16Measurement,
      {
        ...base,
        reason: 'remensuracao_indice',
        fixedPaymentCents: '1100000',
        priorLiabilityCents: '30000000',
      },
      ctx,
    );
    const delta = d.steps.find((s) => s.key === 'remeasurement_delta')!;
    expect(delta.detail!.treatment).toBe('ajuste no ativo de direito de uso');
  });
});
