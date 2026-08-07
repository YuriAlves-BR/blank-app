import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CalculationEngine, type FormulaContext } from '../calculation.js';
import { Money } from '../money/money.js';
import { registry } from './index.js';

/**
 * Prorata (§5.2 passo 8), encargos de mora (§5.3) e apuração de danos (§6.8).
 *
 * §12.2 exige property-based testing sobre TODO cálculo monetário. As
 * propriedades aqui não são genéricas: cada uma nomeia uma forma específica de
 * o dinheiro sumir ou aparecer, e é por isso que valem mais que a soma dos
 * casos de exemplo.
 */

const engine = new CalculationEngine(registry);
const uuid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const ctx: FormulaContext = {
  computedAt: new Date('2026-07-05T10:00:00Z'),
  organizationId: uuid(99),
  actorKind: 'system',
  engineVersion: CalculationEngine.VERSION,
};

const money = (draft: { output: { money?: Money } }): Money => draft.output.money!;

// ===========================================================================
describe('lease.charge.prorata (§5.2 passo 8)', () => {
  const base = {
    contractId: uuid(1),
    fullAmountCents: '300000',
    competence: '2026-07-01',
    dayCountBasis: 'dias_do_mes' as const,
    rounding: 'half_up' as const,
    reason: 'início de vigência no meio da competência',
  };

  it('mês inteiro devolve o valor cheio, sem resíduo de arredondamento', () => {
    const draft = engine.executeLatest(
      'lease.charge.prorata',
      { ...base, fromDate: '2026-07-01', toDate: '2026-07-31' },
      ctx,
    );
    expect(money(draft).toString()).toBe('300000');
  });

  it('meio mês em julho: 16 de 31 dias, intervalo FECHADO nas duas pontas', () => {
    const draft = engine.executeLatest(
      'lease.charge.prorata',
      { ...base, fromDate: '2026-07-16', toDate: '2026-07-31' },
      ctx,
    );
    // 16/31 × 300000 = 154838,7… → 154839 com half_up.
    expect(money(draft).toString()).toBe('154839');
    const fraction = draft.steps.find((s) => s.key === 'day_fraction')!;
    expect(fraction.display).toBe('16/31');
  });

  it('base 30 é ENTRADA, não constante: o mesmo intervalo dá outro valor', () => {
    const draft = engine.executeLatest(
      'lease.charge.prorata',
      { ...base, fromDate: '2026-07-16', toDate: '2026-07-31', dayCountBasis: 'base_30' },
      ctx,
    );
    // 16/30 × 300000 = 160000. Contratos divergem entre as duas bases, e §1.5
    // proíbe eleger uma delas como default de código.
    expect(money(draft).toString()).toBe('160000');
  });

  it('fevereiro: o denominador acompanha o mês, não uma constante 30', () => {
    const draft = engine.executeLatest(
      'lease.charge.prorata',
      { ...base, competence: '2026-02-01', fromDate: '2026-02-01', toDate: '2026-02-14' },
      ctx,
    );
    expect(draft.steps.find((s) => s.key === 'day_fraction')!.display).toBe('14/28');
  });

  it('EXCEÇÃO: intervalo invertido é recusado, não silenciosamente zerado', () => {
    expect(() =>
      engine.executeLatest(
        'lease.charge.prorata',
        { ...base, fromDate: '2026-07-20', toDate: '2026-07-10' },
        ctx,
      ),
    ).toThrow(RangeError);
  });

  it('EXCEÇÃO: intervalo maior que o mês satura no valor cheio', () => {
    // Um intervalo que extravasa a competência não pode cobrar mais que o
    // aluguel do mês — seria faturar 110% de um mês que tem 100%.
    const draft = engine.executeLatest(
      'lease.charge.prorata',
      { ...base, fromDate: '2026-07-01', toDate: '2026-08-15' },
      ctx,
    );
    expect(money(draft).toString()).toBe('300000');
  });

  it('PROPRIEDADE: a prorata nunca excede o valor cheio nem fica negativa', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50_000_00 }),
        fc.integer({ min: 1, max: 31 }),
        fc.integer({ min: 1, max: 31 }),
        (full, startDay, span) => {
          const from = `2026-07-${String(startDay).padStart(2, '0')}`;
          const end = Math.min(31, startDay + span - 1);
          const to = `2026-07-${String(end).padStart(2, '0')}`;
          const draft = engine.executeLatest(
            'lease.charge.prorata',
            { ...base, fullAmountCents: String(full), fromDate: from, toDate: to },
            ctx,
          );
          const value = money(draft).cents;
          return value >= 0n && value <= BigInt(full);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('PROPRIEDADE: prorata é monotônica no número de dias', () => {
    // Mais dias devidos nunca podem produzir cobrança menor. A violação disso
    // seria um contrato em que estender a vigência barateia o mês.
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), (endDay) => {
        const shorter = engine.executeLatest(
          'lease.charge.prorata',
          { ...base, fromDate: '2026-07-01', toDate: `2026-07-${String(endDay).padStart(2, '0')}` },
          ctx,
        );
        const longer = engine.executeLatest(
          'lease.charge.prorata',
          {
            ...base,
            fromDate: '2026-07-01',
            toDate: `2026-07-${String(endDay + 1).padStart(2, '0')}`,
          },
          ctx,
        );
        return money(longer).cents >= money(shorter).cents;
      }),
      { numRuns: 30 },
    );
  });
});

// ===========================================================================
describe('lease.late.* (§5.3) — decomposição, não total', () => {
  const base = {
    receivableId: uuid(2),
    principalCents: '1000000',
    dueDate: '2026-07-10',
    settlementDate: '2026-07-25',
    graceDays: 0,
    rounding: 'half_up' as const,
  };

  it('multa incide UMA vez, independentemente dos dias de atraso', () => {
    const curto = engine.executeLatest(
      'lease.late.penalty',
      { ...base, penaltyPercent: '10', settlementDate: '2026-07-11' },
      ctx,
    );
    const longo = engine.executeLatest(
      'lease.late.penalty',
      { ...base, penaltyPercent: '10', settlementDate: '2026-12-31' },
      ctx,
    );
    expect(money(curto).toString()).toBe('100000');
    expect(money(longo).toString()).toBe('100000');
  });

  it('dentro da carência NÃO há multa', () => {
    const draft = engine.executeLatest(
      'lease.late.penalty',
      { ...base, penaltyPercent: '10', settlementDate: '2026-07-13', graceDays: 5 },
      ctx,
    );
    expect(money(draft).toString()).toBe('0');
  });

  it('pagamento no vencimento não gera multa', () => {
    const draft = engine.executeLatest(
      'lease.late.penalty',
      { ...base, penaltyPercent: '10', settlementDate: '2026-07-10' },
      ctx,
    );
    expect(money(draft).toString()).toBe('0');
  });

  it('juros são pro rata die e crescem com o atraso', () => {
    const quinze = engine.executeLatest(
      'lease.late.interest',
      { ...base, monthlyRatePercent: '1', dayCountBasis: 'base_30' as const },
      ctx,
    );
    // 15 dias × (1%/30) × 1.000.000 = 5.000 centavos.
    expect(money(quinze).toString()).toBe('5000');

    const trinta = engine.executeLatest(
      'lease.late.interest',
      {
        ...base,
        monthlyRatePercent: '1',
        dayCountBasis: 'base_30' as const,
        settlementDate: '2026-08-09',
      },
      ctx,
    );
    expect(money(trinta).cents).toBeGreaterThan(money(quinze).cents);
  });

  it('a base de contagem dos juros muda o resultado — e é entrada (§1.5)', () => {
    const base30 = engine.executeLatest(
      'lease.late.interest',
      { ...base, monthlyRatePercent: '1', dayCountBasis: 'base_30' as const },
      ctx,
    );
    const diasDoMes = engine.executeLatest(
      'lease.late.interest',
      {
        ...base,
        monthlyRatePercent: '1',
        dayCountBasis: 'dias_do_mes' as const,
        daysInReferenceMonth: 31,
      },
      ctx,
    );
    expect(money(base30).cents).not.toBe(money(diasDoMes).cents);
  });

  it('correção monetária acumula as publicações do período', () => {
    const draft = engine.executeLatest(
      'lease.late.correction',
      {
        ...base,
        indexCode: 'IPCA',
        publications: [
          {
            id: uuid(11),
            competence: '2026-07-01',
            valuePercent: '0.5',
            source: 'IBGE/SIDRA',
            collectedAt: '2026-08-09T12:00:00.000Z',
          },
        ],
        expectedCompetences: ['2026-07-01'],
      },
      ctx,
    );
    // 0,5% sobre 1.000.000 = 5.000 centavos de correção.
    expect(money(draft).toString()).toBe('5000');
    // A publicação usada entra como referência navegável (V-01).
    expect(draft.references.some((r) => r.type === 'index_publication')).toBe(true);
  });

  it('EXCEÇÃO: publicação faltante BLOQUEIA a correção, não estima', () => {
    // §5.2 passo 2 vale aqui também: estimativa, interpolação ou substituição
    // silenciosa de índice são proibidas. Corrigir por um índice incompleto
    // devolve um número que ninguém consegue defender depois.
    expect(() =>
      engine.executeLatest(
        'lease.late.correction',
        {
          ...base,
          indexCode: 'IPCA',
          publications: [],
          expectedCompetences: ['2026-07-01', '2026-08-01'],
        },
        ctx,
      ),
    ).toThrow();
  });

  it('PROPRIEDADE: nenhum componente de mora é negativo', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_00 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 0, max: 90 }),
        (principal, percent, atraso) => {
          const settlement = new Date(Date.UTC(2026, 6, 10 + atraso)).toISOString().slice(0, 10);
          const multa = engine.executeLatest(
            'lease.late.penalty',
            {
              ...base,
              principalCents: String(principal),
              penaltyPercent: String(percent),
              settlementDate: settlement,
            },
            ctx,
          );
          const juros = engine.executeLatest(
            'lease.late.interest',
            {
              ...base,
              principalCents: String(principal),
              monthlyRatePercent: '1',
              dayCountBasis: 'base_30' as const,
              settlementDate: settlement,
            },
            ctx,
          );
          return money(multa).cents >= 0n && money(juros).cents >= 0n;
        },
      ),
      { numRuns: 150 },
    );
  });
});

// ===========================================================================
describe('inspection.damage_assessment (§6.8, art. 23 III)', () => {
  const base = {
    entryInspectionId: uuid(3),
    exitInspectionId: uuid(4),
    rounding: 'half_up' as const,
  };
  const item = (over: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
    key: 'sala/pintura',
    entryCondition: 'novo',
    exitCondition: 'ruim',
    conditionDrop: 3,
    conditionScale: 5,
    replacementCents: '300000',
    usefulLifeMonths: 36,
    ...over,
  });

  it('o desgaste natural SATURA: item além da vida útil não gera cobrança', () => {
    const draft = engine.executeLatest(
      'inspection.damage_assessment',
      { ...base, monthsOfUse: 48, items: [item()] },
      ctx,
    );
    // 48 meses de uso numa pintura de vida útil 36: o valor residual é zero, e
    // cobrar reposição integral seria cobrar do locatário o desgaste que o
    // art. 23 III atribui ao locador.
    expect(money(draft).toString()).toBe('0');
  });

  it('vida útil longa preserva valor residual proporcional', () => {
    const draft = engine.executeLatest(
      'inspection.damage_assessment',
      {
        ...base,
        monthsOfUse: 36,
        items: [item({ key: 'copa/bancada', usefulLifeMonths: 180, replacementCents: '180000' })],
      },
      ctx,
    );
    // 36/180 = 20% consumido; sobram 80% × intensidade 3/5 = 48% de 180.000.
    expect(money(draft).toString()).toBe('86400');
  });

  it('item novo (uso zero) cobra o dano na intensidade cheia', () => {
    const draft = engine.executeLatest(
      'inspection.damage_assessment',
      { ...base, monthsOfUse: 0, items: [item({ conditionDrop: 5, conditionScale: 5 })] },
      ctx,
    );
    expect(money(draft).toString()).toBe('300000');
  });

  it('sem itens deteriorados o total é zero e o cálculo ainda existe', () => {
    const draft = engine.executeLatest(
      'inspection.damage_assessment',
      { ...base, monthsOfUse: 12, items: [] },
      ctx,
    );
    expect(money(draft).toString()).toBe('0');
    // Mesmo zero é número derivado: precisa de procedência (V-01).
    expect(draft.references).toHaveLength(2);
  });

  it('o passo de desgaste explicita a dedução — é o que torna a proposta defensável', () => {
    const draft = engine.executeLatest(
      'inspection.damage_assessment',
      { ...base, monthsOfUse: 18, items: [item()] },
      ctx,
    );
    const wear = draft.steps.find((s) => s.key === 'wear:sala/pintura')!;
    expect(wear.detail?.legalNote).toMatch(/art\. 23/);
    expect(wear.exact!.toFixed(4)).toBe('0.5000'); // 18/36
  });

  it('PROPRIEDADE: o dano nunca excede o custo de reposição', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_00 }),
        fc.integer({ min: 0, max: 240 }),
        fc.integer({ min: 1, max: 5 }),
        (replacement, months, drop) => {
          const draft = engine.executeLatest(
            'inspection.damage_assessment',
            {
              ...base,
              monthsOfUse: months,
              items: [item({ replacementCents: String(replacement), conditionDrop: drop })],
            },
            ctx,
          );
          const value = money(draft).cents;
          return value >= 0n && value <= BigInt(replacement);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('PROPRIEDADE: mais tempo de uso nunca aumenta o dano cobrado', () => {
    // A dedução do desgaste é monotônica. Se não fosse, um imóvel devolvido
    // mais tarde poderia custar mais ao locatário pelo mesmo estrago.
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), (months) => {
        const cedo = engine.executeLatest(
          'inspection.damage_assessment',
          { ...base, monthsOfUse: months, items: [item({ usefulLifeMonths: 120 })] },
          ctx,
        );
        const tarde = engine.executeLatest(
          'inspection.damage_assessment',
          { ...base, monthsOfUse: months + 6, items: [item({ usefulLifeMonths: 120 })] },
          ctx,
        );
        return money(tarde).cents <= money(cedo).cents;
      }),
      { numRuns: 60 },
    );
  });

  it('PROPRIEDADE: o total é a soma exata dos itens, sem centavo criado', () => {
    // §12.2: arredondamento não cria nem destrói centavo no agregado.
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 500_00 }), { minLength: 1, maxLength: 6 }),
        (values) => {
          const items = values.map((v, i) =>
            item({ key: `comodo${i}/item`, replacementCents: String(v) }),
          );
          const total = engine.executeLatest(
            'inspection.damage_assessment',
            { ...base, monthsOfUse: 12, items },
            ctx,
          );
          const soma = values.reduce((acc, v) => {
            const one = engine.executeLatest(
              'inspection.damage_assessment',
              { ...base, monthsOfUse: 12, items: [item({ replacementCents: String(v) })] },
              ctx,
            );
            return acc + money(one).cents;
          }, 0n);
          return money(total).cents === soma;
        },
      ),
      { numRuns: 40 },
    );
  });
});
