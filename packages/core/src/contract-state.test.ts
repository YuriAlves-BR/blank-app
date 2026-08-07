import { describe, expect, it } from 'vitest';
import {
  CONTRACT_STATES,
  InvalidTransitionError,
  type TransitionContext,
  TransitionGuardError,
  allowedTransitions,
  assertTransition,
  canTransition,
  delinquencyFromDaysLate,
  isBillable,
  isTerminal,
} from './contract-state.js';

const ready: TransitionContext = {
  pendingBlockingFields: [],
  creditAnalysisApproved: true,
  guaranteeApprovedAndValid: true,
  signedDocumentId: '55555555-5555-4555-8555-555555555555',
  indexPublicationsComplete: true,
  terminationChecklistComplete: true,
  judicialActRecorded: true,
};

describe('ciclo de vida do contrato (§6.2)', () => {
  it('percorre o caminho feliz até vigente', () => {
    expect(() => assertTransition('rascunho', 'em_analise', ready)).not.toThrow();
    expect(() => assertTransition('em_analise', 'aguardando_assinatura', ready)).not.toThrow();
    expect(() => assertTransition('aguardando_assinatura', 'vigente', ready)).not.toThrow();
    expect(() => assertTransition('vigente', 'em_reajuste', ready)).not.toThrow();
    expect(() => assertTransition('em_reajuste', 'vigente', ready)).not.toThrow();
  });

  it('`inadimplente` não é estado (C-04 da sessão zero)', () => {
    expect(CONTRACT_STATES).not.toContain('inadimplente' as never);
    // É atributo derivado do aging.
    expect(delinquencyFromDaysLate(0)).toBe('adimplente');
    expect(delinquencyFromDaysLate(1)).toBe('atraso_ate_30');
    expect(delinquencyFromDaysLate(30)).toBe('atraso_ate_30');
    expect(delinquencyFromDaysLate(61)).toBe('atraso_61_90');
    expect(delinquencyFromDaysLate(91)).toBe('atraso_90_mais');
  });

  it('EXCEÇÃO 1: campo blocking não verificado impede vigente — sem override por papel (§4.5 regra 3)', () => {
    const ctx = { ...ready, pendingBlockingFields: ['base_rent', 'index_code'] };
    expect(() => assertTransition('aguardando_assinatura', 'vigente', ctx)).toThrow(
      TransitionGuardError,
    );
    try {
      assertTransition('aguardando_assinatura', 'vigente', ctx);
    } catch (e) {
      const err = e as TransitionGuardError;
      expect(err.guard).toBe('campos_blocking_verificados');
      expect(err.detail!.pending).toEqual(['base_rent', 'index_code']);
    }
  });

  it('EXCEÇÃO 2: garantia não aprovada impede aguardar assinatura', () => {
    expect(() =>
      assertTransition('em_analise', 'aguardando_assinatura', {
        ...ready,
        guaranteeApprovedAndValid: false,
      }),
    ).toThrow(/garantia_aprovada_e_vigente/);
  });

  it('EXCEÇÃO 3: sem documento assinado não há vigência', () => {
    expect(() =>
      assertTransition('aguardando_assinatura', 'vigente', { ...ready, signedDocumentId: null }),
    ).toThrow(/documento_assinado_recebido/);
  });

  it('EXCEÇÃO 4: publicação de índice incompleta impede o reajuste (§5.2)', () => {
    expect(() =>
      assertTransition('vigente', 'em_reajuste', { ...ready, indexPublicationsComplete: false }),
    ).toThrow(/publicacoes_de_indice_completas/);
  });

  it('EXCEÇÃO 5: rescisão só encerra com o checklist da §6.2 completo', () => {
    expect(() =>
      assertTransition('em_rescisao', 'encerrado', {
        ...ready,
        terminationChecklistComplete: false,
      }),
    ).toThrow(/checklist_de_rescisao_completo/);
  });

  it('cancelamento só antes de vigente', () => {
    expect(canTransition('rascunho', 'cancelado')).toBe(true);
    expect(canTransition('aguardando_assinatura', 'cancelado')).toBe(true);
    expect(canTransition('vigente', 'cancelado')).toBe(false);
    expect(() => assertTransition('vigente', 'cancelado', ready)).toThrow(InvalidTransitionError);
  });

  it('estados terminais não têm saída', () => {
    expect(isTerminal('encerrado')).toBe(true);
    expect(isTerminal('cancelado')).toBe(true);
    expect(allowedTransitions('encerrado')).toHaveLength(0);
    expect(() => assertTransition('encerrado', 'vigente', ready)).toThrow(InvalidTransitionError);
  });

  it('purga da mora devolve o contrato de cobrança judicial a vigente (art. 62)', () => {
    expect(canTransition('em_cobranca_judicial', 'vigente')).toBe(true);
  });

  it('só os estados operantes produzem cobrança na competência', () => {
    expect(isBillable('vigente')).toBe(true);
    expect(isBillable('em_reajuste')).toBe(true);
    expect(isBillable('em_cobranca_judicial')).toBe(true);
    expect(isBillable('rascunho')).toBe(false);
    expect(isBillable('encerrado')).toBe(false);
  });
});
