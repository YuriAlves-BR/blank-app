import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CalculationEngine, type FormulaContext } from '../calculation.js';
import { Money } from '../money/money.js';
import { registry } from './index.js';
import { irrfWithholding } from './irrf.js';
import { latePenalty, lateInterest } from './late-charges.js';
import { adminFee, payoutCascade, payoutDistribution } from './payout-cascade.js';

const engine = new CalculationEngine(registry);
const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const ctx: FormulaContext = {
  computedAt: new Date('2026-07-05T10:00:00Z'),
  organizationId: uuid(99),
  actorKind: 'system',
  engineVersion: CalculationEngine.VERSION,
};

/**
 * Tabela SINTÉTICA. §1.5: alíquotas de IRRF vêm de configuração versionada.
 * Nenhuma tabela real está embutida em código — nem aqui, nem em produção.
 */
const SYNTHETIC_IRRF_TABLE = {
  configurationSetId: uuid(7),
  version: 1,
  validFrom: '2026-01-01',
  legalBasis: 'TABELA SINTÉTICA DE TESTE — não é parâmetro normativo real',
  brackets: [
    { upToCents: '250000', ratePercent: '0', deductionCents: '0' },
    { upToCents: '350000', ratePercent: '7.5', deductionCents: '18750' },
    { upToCents: '450000', ratePercent: '15', deductionCents: '45000' },
    { upToCents: null, ratePercent: '27.5', deductionCents: '101250' },
  ],
};

describe('taxa de administração (§5.4)', () => {
  it('aplica o percentual sobre a base declarada', () => {
    const d = engine.execute(
      adminFee,
      {
        contractId: uuid(1),
        grossRentCents: '1231462',
        passthroughChargesCents: '68667',
        feeBase: 'aluguel_bruto',
        feePercent: '8',
        competence: '2026-07-01',
        rounding: 'half_up',
      },
      ctx,
    );
    expect(d.output.money!.formatBRL()).toBe('R$ 985,17');
  });

  it('a base "bruto com encargos" muda o resultado — por isso é entrada, não constante', () => {
    const withCharges = engine.execute(
      adminFee,
      {
        contractId: uuid(1),
        grossRentCents: '1231462',
        passthroughChargesCents: '68667',
        feeBase: 'bruto_com_encargos',
        feePercent: '8',
        competence: '2026-07-01',
        rounding: 'half_up',
      },
      ctx,
    );
    expect(withCharges.output.money!.formatBRL()).toBe('R$ 1.040,10');
  });

  it('EXCEÇÃO: piso contratual prevalece e é registrado como passo próprio', () => {
    const d = engine.execute(
      adminFee,
      {
        contractId: uuid(1),
        grossRentCents: '100000',
        passthroughChargesCents: '0',
        feeBase: 'aluguel_bruto',
        feePercent: '8',
        minimumFeeCents: '15000',
        competence: '2026-07-01',
        rounding: 'half_up',
      },
      ctx,
    );
    expect(d.output.money!.cents).toBe(15_000n);
    expect(d.steps.map((s) => s.key)).toContain('fee_floor');
  });
});

describe('IRRF (§5.5)', () => {
  const base = {
    payoutSubjectId: uuid(2),
    payerIsLegalEntity: true,
    deductionsCents: '0',
    competence: '2026-07-01',
    table: SYNTHETIC_IRRF_TABLE,
    rounding: 'half_up' as const,
  };

  it('retém de beneficiário PF com fonte pagadora PJ', () => {
    const d = engine.execute(
      irrfWithholding,
      { ...base, beneficiaryTaxRegime: 'pf', grossCents: '400000' },
      ctx,
    );
    // 4.000,00 × 15% − 450,00 = 150,00
    expect(d.output.money!.formatBRL()).toBe('R$ 150,00');
    expect(d.steps.find((s) => s.key === 'effective_rate')!.display).toBe('3.75%');
    // A versão da tabela aplicada fica na memória de cálculo — é o que torna a
    // retenção defensável anos depois (§5.5).
    expect(d.references[0]!.type).toBe('configuration_set');
    expect(d.references[0]!.detail!.version).toBe(1);
  });

  it('EXCEÇÃO 1: beneficiário PJ não sofre a retenção', () => {
    const d = engine.execute(
      irrfWithholding,
      { ...base, beneficiaryTaxRegime: 'presumido', grossCents: '400000' },
      ctx,
    );
    expect(d.output.money!.isZero).toBe(true);
    expect(d.steps.find((s) => s.key === 'incidence')!.display).toContain('não retém');
  });

  it('EXCEÇÃO 2: fonte pagadora PF não retém', () => {
    const d = engine.execute(
      irrfWithholding,
      { ...base, payerIsLegalEntity: false, beneficiaryTaxRegime: 'pf', grossCents: '400000' },
      ctx,
    );
    expect(d.output.money!.isZero).toBe(true);
  });

  it('EXCEÇÃO 3: faixa isenta devolve zero, nunca negativo', () => {
    const d = engine.execute(
      irrfWithholding,
      { ...base, beneficiaryTaxRegime: 'pf', grossCents: '200000' },
      ctx,
    );
    expect(d.output.money!.cents).toBe(0n);
  });

  it('PROPRIEDADE: a retenção nunca é negativa nem excede a base', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 8n }), (gross) => {
        const d = engine.execute(
          irrfWithholding,
          { ...base, beneficiaryTaxRegime: 'pf', grossCents: gross.toString() },
          ctx,
        );
        const w = d.output.money!.cents;
        expect(w >= 0n).toBe(true);
        expect(w <= gross).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

describe('cascata e distribuição (§5.4, P-08)', () => {
  it('produz o líquido com cada linha rastreável', () => {
    const d = engine.execute(
      payoutCascade,
      {
        contractId: uuid(1),
        beneficiaryId: uuid(3),
        competence: '2026-07-01',
        rounding: 'half_up',
        lines: [
          { kind: 'aluguel_bruto', label: 'aluguel bruto', amountCents: '1231462' },
          { kind: 'encargo_repassavel', label: 'condomínio repassado', amountCents: '48000' },
          {
            kind: 'taxa_administracao',
            label: 'taxa de administração 8%',
            amountCents: '98517',
            calculationId: uuid(4),
          },
          { kind: 'encargo_adiantado', label: 'IPTU parcela 6/10', amountCents: '20667' },
          { kind: 'retencao_irrf', label: 'IRRF', amountCents: '15000', calculationId: uuid(5) },
        ],
      },
      ctx,
    );
    // 12.314,62 + 480,00 − 985,17 − 206,67 − 150,00 = 11.452,78
    expect(d.output.money!.formatBRL()).toBe('R$ 11.452,78');
    // As Calculation das linhas viram referências navegáveis na fita (§8.2).
    expect(d.references.filter((r) => r.type === 'calculation')).toHaveLength(2);
  });

  it('distribui entre beneficiários fechando a soma exatamente', () => {
    const d = engine.execute(
      payoutDistribution,
      {
        contractId: uuid(1),
        competence: '2026-07-01',
        netCents: '1145278',
        rounding: 'half_up',
        beneficiaries: [
          { id: uuid(10), name: 'Sócio A', weight: '0.333333', receivesResidual: true },
          { id: uuid(11), name: 'Sócio B', weight: '0.333333', receivesResidual: false },
          { id: uuid(12), name: 'Sócio C', weight: '0.333334', receivesResidual: false },
        ],
      },
      ctx,
    );
    const shares = d.steps
      .filter((s) => s.key.startsWith('share_'))
      .map((s) => Money.fromReais(s.exact!.toFixed(2)));
    expect(Money.sum(shares).cents).toBe(1_145_278n);
    expect(d.steps.find((s) => s.key === 'checksum')!.display).toBe('R$ 11.452,78');
  });
});

describe('encargos de mora (§5.3) — decomposição, não total', () => {
  const base = {
    receivableId: uuid(6),
    principalCents: '1231462',
    dueDate: '2026-07-10',
    settlementDate: '2026-08-04',
    graceDays: 0,
    rounding: 'half_up' as const,
  };

  it('multa e juros são Calculation SEPARADAS', () => {
    const p = engine.execute(latePenalty, { ...base, penaltyPercent: '10' }, ctx);
    const i = engine.execute(
      lateInterest,
      { ...base, monthlyRatePercent: '1', dayCountBasis: 'base_30' },
      ctx,
    );
    expect(p.formulaKey).toBe('lease.late.penalty');
    expect(i.formulaKey).toBe('lease.late.interest');
    expect(p.output.money!.formatBRL()).toBe('R$ 1.231,46');
    // 25 dias × 1%/30 = 0,8333% → R$ 102,62
    expect(i.output.money!.formatBRL()).toBe('R$ 102,62');
  });

  it('EXCEÇÃO: dentro da carência não há multa nem juros', () => {
    const within = { ...base, settlementDate: '2026-07-12', graceDays: 5 };
    expect(engine.execute(latePenalty, { ...within, penaltyPercent: '10' }, ctx).output.money!.isZero).toBe(
      true,
    );
    expect(
      engine.execute(
        lateInterest,
        { ...within, monthlyRatePercent: '1', dayCountBasis: 'base_30' },
        ctx,
      ).output.money!.isZero,
    ).toBe(true);
  });

  it('PROPRIEDADE: juros crescem monotonicamente com os dias de atraso', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 200 }), (d1, d2) => {
        const at = (days: number) =>
          engine.execute(
            lateInterest,
            {
              ...base,
              settlementDate: new Date(Date.UTC(2026, 6, 10 + days)).toISOString().slice(0, 10),
              monthlyRatePercent: '1',
              dayCountBasis: 'base_30',
            },
            ctx,
          ).output.money!.cents;
        const [lo, hi] = d1 <= d2 ? [d1, d2] : [d2, d1];
        expect(at(lo) <= at(hi)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });
});
