/**
 * Máquina de estados do contrato de locação (§6.2), revisada por C-04 da sessão
 * zero: `inadimplente` NÃO é estado.
 *
 * Motivo: inadimplência é propriedade do agregado financeiro, não do contrato.
 * Como nó da FSM ela criaria estados-produto (um contrato pode estar
 * simultaneamente em reajuste e inadimplente) e faria o estado do contrato mudar
 * sozinho à meia-noite, sem transição provocada por ninguém. Aqui ela é atributo
 * derivado (`delinquencyStatus`), com `calculation_id` como todo derivado.
 *
 * §6 exige que a transição inválida falhe em nível de AGREGADO, não de
 * interface. Este módulo é puro e é a barreira primária; o trigger em
 * `app.contract` é a última linha (defesa em profundidade).
 */

export const CONTRACT_STATES = [
  'rascunho',
  'em_analise',
  'aguardando_assinatura',
  'vigente',
  'em_reajuste',
  'em_renovacao',
  'em_rescisao',
  'em_cobranca_judicial',
  'encerrado',
  'cancelado',
] as const;
export type ContractState = (typeof CONTRACT_STATES)[number];

export const DELINQUENCY_STATUSES = [
  'adimplente',
  'atraso_ate_30',
  'atraso_31_60',
  'atraso_61_90',
  'atraso_90_mais',
] as const;
export type DelinquencyStatus = (typeof DELINQUENCY_STATUSES)[number];

const TRANSITIONS: Record<ContractState, readonly ContractState[]> = {
  rascunho: ['em_analise', 'cancelado'],
  em_analise: ['aguardando_assinatura', 'rascunho', 'cancelado'],
  aguardando_assinatura: ['vigente', 'em_analise', 'cancelado'],
  vigente: ['em_reajuste', 'em_renovacao', 'em_rescisao', 'em_cobranca_judicial'],
  em_reajuste: ['vigente'],
  em_renovacao: ['vigente', 'encerrado'],
  em_rescisao: ['encerrado', 'vigente'],
  em_cobranca_judicial: ['vigente', 'encerrado'],
  encerrado: [],
  cancelado: [],
};

export interface TransitionContext {
  /** Campos `criticality = blocking` ainda sem verificação humana (§4.5 regra 3). */
  readonly pendingBlockingFields: readonly string[];
  readonly creditAnalysisApproved: boolean;
  readonly guaranteeApprovedAndValid: boolean;
  readonly signedDocumentId: string | null;
  /** Publicações de índice disponíveis ÷ exigidas na janela (§5.2). */
  readonly indexPublicationsComplete: boolean;
  /** §6.2: vistoria de saída, danos apurados, multa homologada, garantia liberada. */
  readonly terminationChecklistComplete: boolean;
  readonly judicialActRecorded: boolean;
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: ContractState,
    readonly to: ContractState,
  ) {
    super(`transição inválida: ${from} → ${to} (CLAUDE.md §6.2)`);
    this.name = 'InvalidTransitionError';
  }
}

export class TransitionGuardError extends Error {
  constructor(
    readonly from: ContractState,
    readonly to: ContractState,
    readonly guard: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(`guarda "${guard}" impede ${from} → ${to}`);
    this.name = 'TransitionGuardError';
  }
}

export function canTransition(from: ContractState, to: ContractState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function allowedTransitions(from: ContractState): readonly ContractState[] {
  return TRANSITIONS[from];
}

/**
 * Lança quando a transição é impossível ou quando uma guarda não é satisfeita.
 * Não devolve booleano: o chamador não deve poder ignorar o resultado.
 */
export function assertTransition(
  from: ContractState,
  to: ContractState,
  ctx: TransitionContext,
): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);

  if (to === 'aguardando_assinatura') {
    if (!ctx.creditAnalysisApproved) {
      throw new TransitionGuardError(from, to, 'analise_cadastral_concluida');
    }
    if (!ctx.guaranteeApprovedAndValid) {
      throw new TransitionGuardError(from, to, 'garantia_aprovada_e_vigente');
    }
    if (ctx.pendingBlockingFields.length > 0) {
      throw new TransitionGuardError(from, to, 'campos_blocking_verificados', {
        pending: ctx.pendingBlockingFields,
      });
    }
  }

  if (to === 'vigente' && from === 'aguardando_assinatura') {
    if (!ctx.signedDocumentId) {
      throw new TransitionGuardError(from, to, 'documento_assinado_recebido');
    }
    // §4.5 regra 3: sem exceção, sem override por papel. Reconferida aqui porque
    // um campo pode ter sido invalidado por reprocessamento entre as transições.
    if (ctx.pendingBlockingFields.length > 0) {
      throw new TransitionGuardError(from, to, 'campos_blocking_verificados', {
        pending: ctx.pendingBlockingFields,
      });
    }
  }

  if (to === 'em_reajuste' && !ctx.indexPublicationsComplete) {
    throw new TransitionGuardError(from, to, 'publicacoes_de_indice_completas');
  }

  if (to === 'encerrado' && from === 'em_rescisao' && !ctx.terminationChecklistComplete) {
    throw new TransitionGuardError(from, to, 'checklist_de_rescisao_completo');
  }

  if (to === 'em_cobranca_judicial' && !ctx.judicialActRecorded) {
    throw new TransitionGuardError(from, to, 'ato_processual_registrado');
  }
}

/** Estados em que o contrato produz cobrança na competência. */
export function isBillable(state: ContractState): boolean {
  return (
    state === 'vigente' ||
    state === 'em_reajuste' ||
    state === 'em_renovacao' ||
    state === 'em_rescisao' ||
    state === 'em_cobranca_judicial'
  );
}

export function isTerminal(state: ContractState): boolean {
  return TRANSITIONS[state].length === 0;
}

/** Faixa de aging → status derivado. Nunca escrito à mão (C-04). */
export function delinquencyFromDaysLate(daysLate: number): DelinquencyStatus {
  if (daysLate <= 0) return 'adimplente';
  if (daysLate <= 30) return 'atraso_ate_30';
  if (daysLate <= 60) return 'atraso_31_60';
  if (daysLate <= 90) return 'atraso_61_90';
  return 'atraso_90_mais';
}
