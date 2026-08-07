import { FormulaRegistry } from '../calculation.js';
import { chargeProrata } from './charge-prorata.js';
import { irrfWithholding } from './irrf.js';
import { latePenalty, lateCorrection, lateInterest } from './late-charges.js';
import { leaseReadjustment } from './lease-readjustment.js';
import { ifrs16Measurement } from './ifrs16.js';
import { inspectionDamages } from './inspection.js';
import { purgeOfDefault, settlementImputation } from './imputation.js';
import { adminFee, payoutCascade, payoutDistribution } from './payout-cascade.js';
import { terminationBalance, terminationPenalty, variableRent } from './termination.js';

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
    .register(irrfWithholding)
    .register(settlementImputation)
    .register(purgeOfDefault)
    .register(terminationPenalty)
    .register(terminationBalance)
    .register(variableRent)
    .register(ifrs16Measurement)
    .register(inspectionDamages);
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
  settlementImputation,
  purgeOfDefault,
  terminationPenalty,
  terminationBalance,
  variableRent,
  ifrs16Measurement,
  inspectionDamages,
};
export { allocatePayment, imputationCategory, CHARGE_ORDER_KINDS } from './imputation.js';
export type { Allocation, ChargeOrderKind, ImputationInput } from './imputation.js';
export { buildSchedule, monthlyEquivalentRate, parseIfrs16Input } from './ifrs16.js';
export type { InspectionDamagesInput } from './inspection.js';
export type { Ifrs16Input, ScheduleLine } from './ifrs16.js';
export { accumulatedFactor } from './lease-readjustment.js';
