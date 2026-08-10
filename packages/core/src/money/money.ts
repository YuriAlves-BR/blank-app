import { Decimal, ONE, ZERO } from './decimal.js';
import { ROUNDING_MONETARY_DEFAULT, type Rounding, round } from './rounding.js';

const CENTS_PER_UNIT = new Decimal(100);

/**
 * Dinheiro como inteiro de centavos (§3.3.1, ADR-0004).
 *
 * O construtor é privado e não existe caminho que aceite `number` fracionário:
 * `Money.fromCents(12.5)` lança. Ponto flutuante em moeda é defeito crítico por
 * definição da própria especificação, e o tipo é o lugar onde isso deixa de
 * depender de disciplina.
 */
export class Money {
  private constructor(readonly cents: bigint) {}

  static readonly ZERO = new Money(0n);

  static fromCents(value: bigint | number | string): Money {
    if (typeof value === 'bigint') return new Money(value);
    if (typeof value === 'number') {
      if (!Number.isInteger(value)) {
        throw new TypeError(
          `Money.fromCents recebeu ${value}: centavos devem ser inteiros (CLAUDE.md §3.3.1)`,
        );
      }
      if (!Number.isSafeInteger(value)) {
        throw new RangeError(`Money.fromCents recebeu ${value}: fora do inteiro seguro`);
      }
      return new Money(BigInt(value));
    }
    if (!/^-?\d+$/.test(value)) {
      throw new TypeError(`Money.fromCents recebeu "${value}": esperado inteiro em centavos`);
    }
    return new Money(BigInt(value));
  }

  /** Converte um valor em reais (Decimal exato) para centavos, arredondando UMA vez. */
  static fromReais(value: Decimal | string, rounding: Rounding = ROUNDING_MONETARY_DEFAULT): Money {
    const d = value instanceof Decimal ? value : new Decimal(value);
    const cents = round(d.times(CENTS_PER_UNIT), 0, rounding);
    return new Money(BigInt(cents.toFixed(0)));
  }

  get isZero(): boolean {
    return this.cents === 0n;
  }
  get isNegative(): boolean {
    return this.cents < 0n;
  }

  plus(other: Money): Money {
    return new Money(this.cents + other.cents);
  }
  minus(other: Money): Money {
    return new Money(this.cents - other.cents);
  }
  negate(): Money {
    return new Money(-this.cents);
  }
  abs(): Money {
    return new Money(this.cents < 0n ? -this.cents : this.cents);
  }

  /** Multiplica por um fator exato e arredonda uma única vez, no fim. */
  times(factor: Decimal | string | number, rounding: Rounding = ROUNDING_MONETARY_DEFAULT): Money {
    const f = factor instanceof Decimal ? factor : new Decimal(factor);
    return new Money(BigInt(round(this.toDecimalCents().times(f), 0, rounding).toFixed(0)));
  }

  /** `percent` em forma decimal: 0.1 = 10%. */
  percent(percent: Decimal | string | number, rounding: Rounding = ROUNDING_MONETARY_DEFAULT): Money {
    return this.times(percent, rounding);
  }

  compare(other: Money): -1 | 0 | 1 {
    return this.cents < other.cents ? -1 : this.cents > other.cents ? 1 : 0;
  }
  equals(other: Money): boolean {
    return this.cents === other.cents;
  }
  static max(a: Money, b: Money): Money {
    return a.cents >= b.cents ? a : b;
  }
  static min(a: Money, b: Money): Money {
    return a.cents <= b.cents ? a : b;
  }
  static sum(values: readonly Money[]): Money {
    return values.reduce<Money>((acc, m) => acc.plus(m), Money.ZERO);
  }

  /**
   * Rateio (§5.4). Invariante: a soma das partes é EXATAMENTE o total, sob
   * qualquer conjunto de pesos — verificado por propriedade em §12.2.
   *
   * Pisos por truncamento e o resíduo inteiro atribuído deterministicamente ao
   * beneficiário de maior peso (empate → menor índice), conforme §5.4. Quando
   * `residualIndex` é informado (beneficiário marcado com `receives_residual`),
   * ele prevalece.
   */
  allocate(weights: readonly (Decimal | number | string)[], residualIndex?: number): Money[] {
    if (weights.length === 0) throw new RangeError('rateio exige ao menos um peso');
    const ws = weights.map((w) => (w instanceof Decimal ? w : new Decimal(w)));
    if (ws.some((w) => w.isNegative())) throw new RangeError('peso negativo em rateio');
    const total = ws.reduce<Decimal>((a, w) => a.plus(w), ZERO);
    if (total.isZero()) throw new RangeError('soma dos pesos é zero em rateio');

    const target = this.toDecimalCents();
    const parts = ws.map((w) => {
      const exact = target.times(w).dividedBy(total);
      // Truncamento em direção a zero preserva o sinal do total.
      return BigInt(exact.toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed(0));
    });

    const assigned = parts.reduce((a, p) => a + p, 0n);
    const residual = this.cents - assigned;

    let idx = residualIndex;
    if (idx === undefined || idx < 0 || idx >= ws.length) {
      idx = 0;
      for (let i = 1; i < ws.length; i++) {
        if (ws[i]!.greaterThan(ws[idx]!)) idx = i;
      }
    }
    parts[idx] = parts[idx]! + residual;
    return parts.map((c) => new Money(c));
  }

  /** Valor em reais, exato. */
  toDecimal(): Decimal {
    return new Decimal(this.cents.toString()).dividedBy(CENTS_PER_UNIT);
  }
  private toDecimalCents(): Decimal {
    return new Decimal(this.cents.toString());
  }

  /** Serialização de transporte: string de centavos, nunca `number` (ADR-0004). */
  toJSON(): string {
    return this.cents.toString();
  }
  toString(): string {
    return this.cents.toString();
  }

  format(): string {
    return this.toDecimal().toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }
  formatBRL(): string {
    const sign = this.isNegative ? '−' : '';
    return `${sign}R$ ${this.abs().format()}`;
  }
}

/**
 * Atalho de construção. A seta preserva o `this` da classe — exportar o método
 * solto o desvincularia, e `money(100)` falharia em runtime com um erro que não
 * menciona nem `Money` nem `fromCents`.
 */
export const money = (cents: bigint | number | string): Money => Money.fromCents(cents);
export { ONE, ZERO };
