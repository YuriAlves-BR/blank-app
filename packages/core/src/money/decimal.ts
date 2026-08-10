import { Decimal } from 'decimal.js';

/**
 * Precisão de trabalho para fatores e percentuais.
 *
 * L-02 da sessão zero: o fator acumulado de reajuste é o produto exato de N
 * fatores mensais, SEM arredondamento intermediário. 28 dígitos significativos
 * excedem com folga qualquer necessidade do domínio (o produto de 24 fatores de
 * 6 casas cabe em ~20 dígitos) e mantêm a operação exata na prática.
 *
 * `toExpNeg`/`toExpPos` afastados para que a serialização nunca produza notação
 * científica — um valor monetário em notação exponencial num demonstrativo é
 * defeito de apresentação.
 */
Decimal.set({
  precision: 28,
  rounding: Decimal.ROUND_HALF_UP,
  toExpNeg: -30,
  toExpPos: 30,
});

export { Decimal };

export const ZERO = new Decimal(0);
export const ONE = new Decimal(1);
export const HUNDRED = new Decimal(100);
