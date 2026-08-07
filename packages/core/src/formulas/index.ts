import { FormulaRegistry } from '../calculation.js';
import { chargeProrata } from './charge-prorata.js';
import { irrfWithholding } from './irrf.js';
import { latePenalty, lateCorrection, lateInterest } from './late-charges.js';
import { leaseReadjustment } from './lease-readjustment.js';
import { adminFee, payoutCascade, payoutDistribution } from './payout-cascade.js';

/**
 * Catálogo de fórmulas (§5.1, ADR-0002).
 *
 * Nenhum número derivado do sistema pode ser produzido fora daqui. O catálogo é
 * espelhado na tabela `app.formula`, que é âncora de FK de `app.calculation` —
 * fórmula não registrada é rejeitada pelo banco, não apenas pela aplicação.
 */
export function buildRegistry(): FormulaRegistry {
  return new FormulaRegistry()
    .register(leaseReadjustment)
    .register(chargeProrata)
    .register(latePenalty)
    .register(lateInterest)
    .register(lateCorrection)
    .register(adminFee)
    .register(payoutCascade)
    .register(payoutDistribution)
    .register(irrfWithholding);
}

export const registry = buildRegistry();

export {
  leaseReadjustment,
  chargeProrata,
  latePenalty,
  lateInterest,
  lateCorrection,
  adminFee,
  payoutCascade,
  payoutDistribution,
  irrfWithholding,
};
export { accumulatedFactor } from './lease-readjustment.js';
