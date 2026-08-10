import { Decimal } from './money/decimal.js';
import { diffDays } from './dates.js';
import { Money } from './money/money.js';

/**
 * Motor de conciliação (§6.5).
 *
 * "Matching por chave composta com PESOS CONFIGURÁVEIS — valor com tolerância
 * absoluta e relativa, data com janela ASSIMÉTRICA, fornecedor por similaridade,
 * histórico de recorrência. Cada vínculo automático registra o SCORE e os
 * CRITÉRIOS ACIONADOS, e é reversível em um clique."
 *
 * Função pura: o mesmo par de entradas devolve sempre o mesmo score, o que
 * torna o motor testável e a conciliação explicável ao operador que a desfaz.
 */

export interface ReconciliationPolicy {
  readonly amountToleranceCents: bigint;
  readonly amountTolerancePct: Decimal;
  /**
   * Janela ASSIMÉTRICA: um pagamento costuma cair depois do vencimento, quase
   * nunca muito antes. Tratar os dois lados igual produz falsos positivos.
   */
  readonly dateWindowBeforeDays: number;
  readonly dateWindowAfterDays: number;
  readonly weightAmount: Decimal;
  readonly weightDate: Decimal;
  readonly weightDescriptor: Decimal;
  readonly weightRecurrence: Decimal;
  readonly autoLinkThreshold: Decimal;
  readonly suggestThreshold: Decimal;
  /**
   * Duplicidade é SUSPEITADA, nunca decidida: dois movimentos idênticos dentro
   * desta janela vão para `duplicado_suspeito` e aguardam uma pessoa. Janela e
   * limiar vêm de `reconciliation_policy` — cobrança legítima repetida existe,
   * e o ponto de corte entre ela e o pagamento em duplicidade é operacional.
   */
  readonly duplicateWindowDays: number;
  readonly duplicateDescriptorSimilarity: Decimal;
}

export interface ImportedSide {
  readonly id: string;
  readonly postedOn: string;
  readonly amountCents: Money;
  readonly descriptorClean: string;
}

export interface ExpectedSide {
  readonly id: string;
  readonly kind: 'receivable' | 'payable';
  readonly dueDate: string;
  readonly openCents: Money;
  readonly counterpartName: string;
  /** Quantas vezes esta contraparte já foi conciliada com descritor parecido. */
  readonly recurrenceCount: number;
}

export interface MatchCriteria {
  readonly amount: number;
  readonly date: number;
  readonly descriptor: number;
  readonly recurrence: number;
  readonly amountDeltaCents: string;
  readonly dateDeltaDays: number;
  readonly exactAmount: boolean;
  readonly withinWindow: boolean;
}

export interface MatchResult {
  readonly importedId: string;
  readonly expectedId: string;
  readonly score: Decimal;
  readonly criteria: MatchCriteria;
  readonly decision: 'auto' | 'sugerir' | 'descartar';
  readonly state: 'conciliado' | 'parcial' | 'divergente';
}

/** Normaliza descritor de estabelecimento: caixa, acentos, ruído de adquirente. */
export function cleanDescriptor(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\b(PAGTO|PAGAMENTO|TED|DOC|PIX|COMPRA|CARTAO|DEB|CRED|REF|LTDA|ME|EIRELI|SA)\b/g, ' ')
    .replace(/\b\d{2,}\b/g, ' ')
    .replace(/[^A-Z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Similaridade por trigramas — o mesmo critério do índice `gin_trgm_ops`. */
export function trigramSimilarity(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const padded = `  ${s} `;
    const out = new Set<string>();
    for (let i = 0; i < padded.length - 2; i++) out.add(padded.slice(i, i + 3));
    return out;
  };
  if (!a || !b) return 0;
  const ga = grams(a);
  const gb = grams(b);
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared++;
  const union = ga.size + gb.size - shared;
  return union === 0 ? 0 : shared / union;
}

export function scoreMatch(
  imported: ImportedSide,
  expected: ExpectedSide,
  policy: ReconciliationPolicy,
): MatchResult {
  const delta = imported.amountCents.abs().minus(expected.openCents.abs());
  const absDelta = delta.abs();
  const tolerance =
    policy.amountToleranceCents +
    BigInt(
      expected.openCents
        .abs()
        .toDecimal()
        .times(policy.amountTolerancePct)
        .times(100)
        .toDecimalPlaces(0, Decimal.ROUND_CEIL)
        .toFixed(0),
    );

  const exactAmount = absDelta.isZero;
  const amountScore = exactAmount
    ? 1
    : absDelta.cents <= tolerance
      ? 0.85
      : expected.openCents.isZero
        ? 0
        : Math.max(
            0,
            1 -
              Number(
                absDelta
                  .toDecimal()
                  .dividedBy(expected.openCents.abs().toDecimal())
                  .toFixed(6),
              ),
          );

  const dateDelta = diffDays(expected.dueDate, imported.postedOn);
  const withinWindow =
    dateDelta >= -policy.dateWindowBeforeDays && dateDelta <= policy.dateWindowAfterDays;
  const span = dateDelta >= 0 ? policy.dateWindowAfterDays : policy.dateWindowBeforeDays;
  const dateScore = withinWindow
    ? span === 0
      ? 1
      : Math.max(0, 1 - Math.abs(dateDelta) / (span + 1))
    : 0;

  const descriptorScore = trigramSimilarity(
    imported.descriptorClean,
    cleanDescriptor(expected.counterpartName),
  );

  // Recorrência satura: a décima ocorrência não vale mais que a quinta.
  const recurrenceScore = Math.min(1, expected.recurrenceCount / 5);

  const score = policy.weightAmount
    .times(amountScore)
    .plus(policy.weightDate.times(dateScore))
    .plus(policy.weightDescriptor.times(descriptorScore))
    .plus(policy.weightRecurrence.times(recurrenceScore));

  const decision = score.greaterThanOrEqualTo(policy.autoLinkThreshold)
    ? 'auto'
    : score.greaterThanOrEqualTo(policy.suggestThreshold)
      ? 'sugerir'
      : 'descartar';

  const state = exactAmount
    ? 'conciliado'
    : imported.amountCents.abs().compare(expected.openCents.abs()) < 0
      ? 'parcial'
      : 'divergente';

  return {
    importedId: imported.id,
    expectedId: expected.id,
    score,
    criteria: {
      amount: Number(amountScore.toFixed(4)),
      date: Number(dateScore.toFixed(4)),
      descriptor: Number(descriptorScore.toFixed(4)),
      recurrence: Number(recurrenceScore.toFixed(4)),
      amountDeltaCents: delta.toString(),
      dateDeltaDays: dateDelta,
      exactAmount,
      withinWindow,
    },
    decision,
    state,
  };
}

/** Melhor candidato por transação importada, em ordem de score. */
export function rankMatches(
  imported: ImportedSide,
  candidates: readonly ExpectedSide[],
  policy: ReconciliationPolicy,
): MatchResult[] {
  return candidates
    .map((c) => scoreMatch(imported, c, policy))
    .filter((m) => m.decision !== 'descartar')
    .sort((a, b) => b.score.comparedTo(a.score));
}

/**
 * Duplicidade suspeita (§6.5): mesmo valor, mesma conta e datas próximas.
 * Não é decidida automaticamente — vai para fila, porque cobrança duplicada
 * legítima existe (duas parcelas iguais no mesmo dia).
 */
export function detectDuplicates(
  transactions: readonly ImportedSide[],
  policy: Pick<ReconciliationPolicy, 'duplicateWindowDays' | 'duplicateDescriptorSimilarity'>,
): Array<{ a: string; b: string; reason: string }> {
  const windowDays = policy.duplicateWindowDays;
  const minSimilarity = policy.duplicateDescriptorSimilarity.toNumber();
  const out: Array<{ a: string; b: string; reason: string }> = [];
  for (let i = 0; i < transactions.length; i++) {
    for (let j = i + 1; j < transactions.length; j++) {
      const a = transactions[i]!;
      const b = transactions[j]!;
      if (a.amountCents.cents !== b.amountCents.cents) continue;
      if (Math.abs(diffDays(a.postedOn, b.postedOn)) > windowDays) continue;
      if (trigramSimilarity(a.descriptorClean, b.descriptorClean) < minSimilarity) continue;
      out.push({
        a: a.id,
        b: b.id,
        reason: `mesmo valor e descritor semelhante em ${Math.abs(diffDays(a.postedOn, b.postedOn))} dia(s)`,
      });
    }
  }
  return out;
}
