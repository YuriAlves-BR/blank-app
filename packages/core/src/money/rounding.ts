import { Decimal } from './decimal.js';

/**
 * Políticas de arredondamento (ADR-0004).
 *
 * Divergência declarada em relação à §3.3.1: o default para resultado monetário
 * devido por/para uma contraparte é `half_up`, não `half_even`. Quem contesta um
 * aluguel refaz a conta na calculadora ou no Excel — ambos `half_up`. Half-even
 * produziria divergência de R$ 0,01 em ~50% dos casos de empate exato,
 * exatamente a contestação que a fita de derivação existe para encerrar.
 *
 * `half_even` permanece como default de contextos estatísticos (métricas de
 * portfólio), onde há somatório de muitos termos e não há contraparte.
 *
 * A política é sempre DECLARADA por fórmula e persistida em
 * `calculation.output_rounding` — este ponto da §3.3.1 é mantido integralmente.
 */
export type Rounding =
  | 'half_up'
  | 'half_even'
  | 'half_down'
  | 'floor'
  | 'ceil'
  | 'none';

export const ROUNDING_MONETARY_DEFAULT: Rounding = 'half_up';
export const ROUNDING_STATISTICAL_DEFAULT: Rounding = 'half_even';

const MODES: Record<Exclude<Rounding, 'none'>, Decimal.Rounding> = {
  half_up: Decimal.ROUND_HALF_UP,
  half_even: Decimal.ROUND_HALF_EVEN,
  half_down: Decimal.ROUND_HALF_DOWN,
  floor: Decimal.ROUND_FLOOR,
  ceil: Decimal.ROUND_CEIL,
};

export function round(value: Decimal, scale: number, policy: Rounding): Decimal {
  if (policy === 'none') return value;
  return value.toDecimalPlaces(scale, MODES[policy]);
}

export function isRounding(value: string): value is Rounding {
  return value === 'none' || value in MODES;
}
