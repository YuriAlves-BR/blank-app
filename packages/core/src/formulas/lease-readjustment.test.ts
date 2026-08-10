import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CalculationBlockedError,
  CalculationEngine,
  type FormulaContext,
} from '../calculation.js';
import { accumulationWindow } from '../dates.js';
import { Decimal } from '../money/decimal.js';
import { Money } from '../money/money.js';
import { registry } from './index.js';
import { accumulatedFactor, leaseReadjustment } from './lease-readjustment.js';

const engine = new CalculationEngine(registry);
const CONTRACT = '11111111-1111-4111-8111-111111111111';

const ctx: FormulaContext = {
  computedAt: new Date('2026-06-10T12:12:00Z'),
  organizationId: '22222222-2222-4222-8222-222222222222',
  computedBy: '33333333-3333-4333-8333-333333333333',
  actorKind: 'user',
  engineVersion: CalculationEngine.VERSION,
};

/**
 * Série sintética de IPCA mensal com ordem de grandeza realista. O fator
 * acumulado resultante é 1,09951965 — os números da ilustração da §8.2 são
 * exemplificativos, não um golden value; o que se verifica aqui é a derivação.
 */
const IPCA_12M = [0.24, 0.26, 0.11, 0.44, 0.56, 0.62, 1.31, 1.42, 0.83, 0.73, 1.31, 1.71];

function publications(percents: number[], anniversary: string, period: number, lag: number) {
  return accumulationWindow(anniversary, period, lag).map((competence, i) => ({
    id: `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`,
    competence,
    valuePercent: String(percents[i] ?? 0),
    source: 'IBGE/SIDRA',
    collectedAt: '2026-06-10T09:12:00Z',
    publishedAt: '2026-06-09T09:00:00Z',
  }));
}

const baseInput = {
  contractId: CONTRACT,
  baseCents: '1120000', // R$ 11.200,00
  indexCode: 'IPCA',
  periodMonths: 12,
  lagMonths: 2,
  deflationFloor: true,
  anniversaryOn: '2026-06-01',
  rounding: 'half_up' as const,
  publications: publications(IPCA_12M, '2026-06-01', 12, 2),
};

describe('caminho feliz', () => {
  it('aplica o fator acumulado e produz a derivação completa', () => {
    const draft = engine.execute(leaseReadjustment, baseInput, ctx);

    expect(draft.formulaKey).toBe('lease.readjustment.accumulated_index');
    expect(draft.formulaVersion).toBe('2.1.0');
    expect(draft.output.unit).toBe('BRL');
    expect(draft.output.money!.formatBRL()).toBe('R$ 12.314,62');

    // As doze publicações estão referenciadas e navegáveis (§8.2).
    const pubRefs = draft.references.filter((r) => r.type === 'index_publication');
    expect(pubRefs).toHaveLength(12);
    expect(pubRefs[0]!.detail!.source).toBe('IBGE/SIDRA');
    expect(pubRefs[0]!.detail!.collectedAt).toBe('2026-06-10T09:12:00Z');

    // Passos nomeados na ordem em que a fita os exibe.
    expect(draft.steps.map((s) => s.key)).toEqual([
      'base',
      'accumulated_factor',
      'readjusted_value',
      'delta',
    ]);
    expect(draft.steps[1]!.display).toBe('1.09951965');
    expect(draft.steps[3]!.display).toBe('R$ 1.114,62');
  });

  it('a janela de acumulação respeita a defasagem contratada', () => {
    // Aniversário 06/2026 com defasagem M-2 ⇒ janela encerra em 04/2026.
    expect(accumulationWindow('2026-06-01', 12, 2).at(-1)).toBe('2026-04-01');
    expect(accumulationWindow('2026-06-01', 12, 2).at(0)).toBe('2025-05-01');
    // M-1 ⇒ encerra em 05/2026.
    expect(accumulationWindow('2026-06-01', 12, 1).at(-1)).toBe('2026-05-01');
  });

  it('generaliza para periodicidade > 12 meses (C-07 da sessão zero)', () => {
    const input = {
      ...baseInput,
      periodMonths: 24,
      publications: publications([...IPCA_12M, ...IPCA_12M], '2026-06-01', 24, 2),
    };
    const draft = engine.execute(leaseReadjustment, input, ctx);
    expect(draft.references.filter((r) => r.type === 'index_publication')).toHaveLength(24);
    expect(draft.steps[1]!.detail!.publicationCount).toBe(24);
  });

  it('a chave de idempotência é determinística e sensível às entradas', () => {
    const a = engine.execute(leaseReadjustment, baseInput, ctx);
    const b = engine.execute(leaseReadjustment, baseInput, { ...ctx, computedAt: new Date() });
    expect(a.idempotencyKey).toBe(b.idempotencyKey); // instante não entra na chave
    const c = engine.execute(
      leaseReadjustment,
      { ...baseInput, baseCents: '1120001' },
      ctx,
    );
    expect(c.idempotencyKey).not.toBe(a.idempotencyKey);
  });
});

describe('caminhos de exceção', () => {
  it('EXCEÇÃO 1: publicação faltante BLOQUEIA e não estima (§5.2 passo 2)', () => {
    const input = { ...baseInput, publications: baseInput.publications.slice(0, 10) };
    try {
      engine.execute(leaseReadjustment, input, ctx);
      expect.unreachable('deveria ter bloqueado');
    } catch (e) {
      expect(e).toBeInstanceOf(CalculationBlockedError);
      const err = e as CalculationBlockedError;
      expect(err.detail.missingCompetences).toEqual(['2026-03-01', '2026-04-01']);
      expect(err.message).toContain('proibidas');
    }
  });

  it('EXCEÇÃO 2: periodicidade inferior a 12 meses é recusada (Lei 10.192/2001)', () => {
    expect(() =>
      engine.execute(leaseReadjustment, { ...baseInput, periodMonths: 6 }, ctx),
    ).toThrow(/Small|inferior|greater than or equal|periodMonths|12/i);
    expect(() => accumulationWindow('2026-06-01', 11, 2)).toThrow(/Lei 10\.192/);
  });

  it('EXCEÇÃO 3: publicação duplicada na mesma competência é ambiguidade e bloqueia', () => {
    const dup = [...baseInput.publications, baseInput.publications[0]!];
    expect(() => engine.execute(leaseReadjustment, { ...baseInput, publications: dup }, ctx)).toThrow(
      CalculationBlockedError,
    );
  });

  it('EXCEÇÃO 4: deflação com trava mantém o valor e registra o passo', () => {
    const deflacao = publications(new Array(12).fill(-0.5), '2026-06-01', 12, 2);
    const draft = engine.execute(
      leaseReadjustment,
      { ...baseInput, publications: deflacao, deflationFloor: true },
      ctx,
    );
    expect(draft.output.money!.cents).toBe(1_120_000n);
    expect(draft.steps.map((s) => s.key)).toContain('deflation_floor');
    expect(draft.steps.find((s) => s.key === 'delta')!.display).toBe('R$ 0,00');
  });

  it('EXCEÇÃO 5: sem trava, a deflação reduz o aluguel', () => {
    const deflacao = publications(new Array(12).fill(-0.5), '2026-06-01', 12, 2);
    const draft = engine.execute(
      leaseReadjustment,
      { ...baseInput, publications: deflacao, deflationFloor: false },
      ctx,
    );
    expect(draft.output.money!.cents).toBeLessThan(1_120_000n);
    expect(draft.steps.map((s) => s.key)).not.toContain('deflation_floor');
  });
});

describe('propriedades (§12.2)', () => {
  const pct = fc.integer({ min: -500, max: 500 }).map((n) => new Decimal(n).dividedBy(100));

  it('PROPRIEDADE: o reajuste é monotônico no fator', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 10n }),
        fc.array(pct, { minLength: 12, maxLength: 12 }),
        fc.array(pct, { minLength: 12, maxLength: 12 }),
        (base, aPcts, bPcts) => {
          const fa = accumulatedFactor(aPcts);
          const fb = accumulatedFactor(bPcts);
          const m = Money.fromCents(base);
          if (fa.lessThanOrEqualTo(fb)) {
            expect(m.times(fa).cents <= m.times(fb).cents).toBe(true);
          } else {
            expect(m.times(fb).cents <= m.times(fa).cents).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('PROPRIEDADE: fator de índice todo zero devolve exatamente a base', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 10n }), (base) => {
        const draft = engine.execute(
          leaseReadjustment,
          {
            ...baseInput,
            baseCents: base.toString(),
            publications: publications(new Array(12).fill(0), '2026-06-01', 12, 2),
          },
          ctx,
        );
        expect(draft.output.money!.cents).toBe(base);
      }),
      { numRuns: 100 },
    );
  });

  it('PROPRIEDADE: a ordem das publicações não altera o fator (produto é comutativo)', () => {
    fc.assert(
      fc.property(fc.array(pct, { minLength: 12, maxLength: 12 }), (pcts) => {
        const shuffled = [...pcts].reverse();
        expect(accumulatedFactor(pcts).toFixed(18)).toBe(accumulatedFactor(shuffled).toFixed(18));
      }),
      { numRuns: 200 },
    );
  });
});
