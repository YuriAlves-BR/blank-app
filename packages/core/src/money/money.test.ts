import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Decimal } from './decimal.js';
import { Money } from './money.js';
import { round } from './rounding.js';

/**
 * §12.2 — property-based sobre todo cálculo monetário.
 * As propriedades verificadas aqui são as listadas na própria especificação.
 */

const cents = fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n });
const positiveCents = fc.bigInt({ min: 0n, max: 10n ** 12n });
const weight = fc
  .integer({ min: 1, max: 1_000_000 })
  .map((n) => new Decimal(n).dividedBy(1_000_000));

describe('Money — representação', () => {
  it('recusa centavos fracionários (ponto flutuante em moeda é defeito crítico, §3.3.1)', () => {
    expect(() => Money.fromCents(12.5)).toThrow(TypeError);
    expect(() => Money.fromCents('12,5')).toThrow(TypeError);
    expect(() => Money.fromCents('1e5')).toThrow(TypeError);
  });

  it('0,1 + 0,2 = 0,3 exatamente', () => {
    const sum = Money.fromReais('0.1').plus(Money.fromReais('0.2'));
    expect(sum.equals(Money.fromReais('0.3'))).toBe(true);
    expect(sum.cents).toBe(30n);
  });

  it('serializa como string de centavos, nunca como number (ADR-0004)', () => {
    expect(JSON.parse(JSON.stringify({ v: Money.fromCents(1234567n) })).v).toBe('1234567');
  });

  it('formata em pt-BR com separador de milhar', () => {
    expect(Money.fromCents(1_284_730n).formatBRL()).toBe('R$ 12.847,30');
    expect(Money.fromCents(-20667n).formatBRL()).toBe('−R$ 206,67');
    expect(Money.fromCents(0n).formatBRL()).toBe('R$ 0,00');
  });

  it('soma é associativa e comutativa', () => {
    fc.assert(
      fc.property(cents, cents, cents, (a, b, c) => {
        const [x, y, z] = [Money.fromCents(a), Money.fromCents(b), Money.fromCents(c)];
        expect(x.plus(y).plus(z).cents).toBe(x.plus(y.plus(z)).cents);
        expect(x.plus(y).cents).toBe(y.plus(x).cents);
      }),
    );
  });

  it('subtração é inversa da soma, sem perda', () => {
    fc.assert(
      fc.property(cents, cents, (a, b) => {
        const x = Money.fromCents(a);
        const y = Money.fromCents(b);
        expect(x.plus(y).minus(y).cents).toBe(x.cents);
      }),
    );
  });
});

describe('Money.allocate — rateio (§5.4)', () => {
  it('PROPRIEDADE: a soma dos rateios iguala o total sob qualquer fração', () => {
    fc.assert(
      fc.property(cents, fc.array(weight, { minLength: 1, maxLength: 12 }), (total, weights) => {
        const parts = Money.fromCents(total).allocate(weights);
        expect(Money.sum(parts).cents).toBe(total);
        expect(parts).toHaveLength(weights.length);
      }),
      { numRuns: 500 },
    );
  });

  it('PROPRIEDADE: arredondamento não cria nem destrói centavo no agregado', () => {
    fc.assert(
      fc.property(positiveCents, fc.integer({ min: 1, max: 9 }), (total, n) => {
        const equal = Array.from({ length: n }, () => new Decimal(1));
        const parts = Money.fromCents(total).allocate(equal);
        expect(Money.sum(parts).cents).toBe(total);
        // Nenhuma parte difere de outra por mais de o resíduo total.
        const values = parts.map((p) => p.cents);
        const spread = (values.reduce((m, v) => (v > m ? v : m), values[0]!) -
          values.reduce((m, v) => (v < m ? v : m), values[0]!));
        expect(spread <= BigInt(n)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('resíduo vai ao beneficiário marcado quando declarado (§5.4)', () => {
    const parts = Money.fromCents(10_000n).allocate([1, 1, 1], 2);
    expect(parts.map(String)).toEqual(['3333', '3333', '3334']);
    expect(Money.sum(parts).cents).toBe(10_000n);
  });

  it('sem marcação, o resíduo vai ao de maior fração (empate → menor índice)', () => {
    expect(Money.fromCents(10_000n).allocate([1, 1, 1]).map(String)).toEqual([
      '3334',
      '3333',
      '3333',
    ]);
    expect(Money.fromCents(10_000n).allocate([1, 2, 1]).map(String)).toEqual([
      '2500',
      '5000',
      '2500',
    ]);
  });

  it('preserva o sinal em total negativo (estorno de repasse)', () => {
    const parts = Money.fromCents(-10_000n).allocate([1, 1, 1]);
    expect(Money.sum(parts).cents).toBe(-10_000n);
    expect(parts.every((p) => p.isNegative)).toBe(true);
  });

  it('recusa entradas degeneradas em vez de devolver número errado', () => {
    expect(() => Money.fromCents(100n).allocate([])).toThrow(RangeError);
    expect(() => Money.fromCents(100n).allocate([0, 0])).toThrow(RangeError);
    expect(() => Money.fromCents(100n).allocate([1, -1])).toThrow(RangeError);
  });
});

describe('Money.times — arredondamento único (ADR-0004)', () => {
  it('PROPRIEDADE: é monotônico no fator', () => {
    fc.assert(
      fc.property(positiveCents, weight, weight, (base, f1, f2) => {
        const [lo, hi] = f1.lessThanOrEqualTo(f2) ? [f1, f2] : [f2, f1];
        const m = Money.fromCents(base);
        expect(m.times(lo).cents <= m.times(hi).cents).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('half_up e half_even divergem no empate exato — a divergência declarada no ADR-0004', () => {
    // R$ 10,005 → half_up = 10,01 (a conta da calculadora do locatário);
    //             half_even = 10,00.
    const base = Money.fromCents(1001n);
    expect(base.times(new Decimal('0.5'), 'half_up').cents).toBe(501n);
    expect(base.times(new Decimal('0.5'), 'half_even').cents).toBe(500n);
  });

  it('não arredonda no meio: base × F é arredondado uma vez só', () => {
    const base = Money.fromCents(1_120_000n); // R$ 11.200,00
    const factor = new Decimal('1.0982');
    const once = base.times(factor);
    const twice = base.times(new Decimal(round(factor, 4, 'half_up').toFixed(4)));
    expect(once.cents).toBe(twice.cents); // fator já tem 4 casas: coincide
    // Com fator de mais casas, arredondar antes muda o resultado — por isso não o fazemos.
    const precise = new Decimal('1.09824999');
    expect(base.times(precise).cents).not.toBe(
      base.times(new Decimal(round(precise, 2, 'half_up').toFixed(2))).cents,
    );
  });
});
