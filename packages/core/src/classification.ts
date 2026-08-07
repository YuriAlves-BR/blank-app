import { cleanDescriptor, trigramSimilarity } from './reconciliation.js';

/**
 * Classificação em cascata (§6.5).
 *
 * A ordem é normativa, não uma preferência:
 *   1. regra determinística do usuário — MAIOR precedência, sempre;
 *   2. memória de classificação — o par descritor/conta usado historicamente;
 *   3. inferência por LLM — APENAS como último recurso e SEMPRE com confirmação.
 *
 * "Confirmação humana promove a decisão a regra, reduzindo monotonicamente o
 * trabalho a cada ciclo." A promoção é o que faz a cascata melhorar sozinha:
 * o que hoje custa um LLM, amanhã é uma regra de custo zero.
 */

export type ClassificationSource = 'regra' | 'memoria' | 'llm' | 'manual';

export interface ClassificationRule {
  readonly id: string;
  readonly precedence: number;
  readonly matcher: 'contains' | 'regex' | 'exact' | 'prefix';
  readonly pattern: string;
  readonly chartAccountId: string;
  readonly costCenterId?: string | null;
  readonly supplierPartyId?: string | null;
  readonly propertyId?: string | null;
}

export interface ClassificationMemoryEntry {
  readonly descriptorClean: string;
  readonly chartAccountId: string;
  readonly costCenterId?: string | null;
  readonly supplierPartyId?: string | null;
  readonly occurrences: number;
}

export interface ClassificationOutcome {
  readonly source: ClassificationSource;
  readonly chartAccountId: string | null;
  readonly costCenterId: string | null;
  readonly supplierPartyId: string | null;
  readonly propertyId: string | null;
  readonly confidence: number;
  /** `true` quando o resultado NÃO pode ser aplicado sem confirmação humana. */
  readonly requiresConfirmation: boolean;
  readonly evidence: Record<string, unknown>;
}

export const UNCLASSIFIED: ClassificationOutcome = {
  source: 'manual',
  chartAccountId: null,
  costCenterId: null,
  supplierPartyId: null,
  propertyId: null,
  confidence: 0,
  requiresConfirmation: true,
  evidence: { reason: 'nenhuma regra, memória ou inferência aplicável' },
};

function ruleMatches(rule: ClassificationRule, descriptor: string): boolean {
  const target = descriptor.toUpperCase();
  const pattern = rule.pattern.toUpperCase();
  switch (rule.matcher) {
    case 'exact':
      return target === pattern;
    case 'prefix':
      return target.startsWith(pattern);
    case 'contains':
      return target.includes(pattern);
    case 'regex':
      try {
        return new RegExp(rule.pattern, 'i').test(descriptor);
      } catch {
        // Regex inválida é defeito de configuração, não de dado: não deve
        // derrubar a classificação do lote inteiro.
        return false;
      }
  }
}

/**
 * Etapas 1 e 2 da cascata, ambas determinísticas e de custo zero. Só devolve
 * `null` quando nenhuma delas resolve — e é aí que o LLM entra, uma única vez.
 */
export function classifyDeterministic(
  descriptorRaw: string,
  rules: readonly ClassificationRule[],
  memory: readonly ClassificationMemoryEntry[],
  memoryThreshold = 0.82,
): ClassificationOutcome | null {
  const descriptor = cleanDescriptor(descriptorRaw);

  // 1. Regra do usuário. Menor `precedence` decide primeiro.
  const matched = [...rules]
    .sort((a, b) => a.precedence - b.precedence)
    .find((r) => ruleMatches(r, descriptorRaw) || ruleMatches(r, descriptor));

  if (matched) {
    return {
      source: 'regra',
      chartAccountId: matched.chartAccountId,
      costCenterId: matched.costCenterId ?? null,
      supplierPartyId: matched.supplierPartyId ?? null,
      propertyId: matched.propertyId ?? null,
      confidence: 1,
      requiresConfirmation: false,
      evidence: { ruleId: matched.id, matcher: matched.matcher, pattern: matched.pattern },
    };
  }

  // 2. Memória. Exato vence; senão, o mais similar acima do limiar, com
  //    desempate por número de ocorrências.
  const exact = memory.filter((m) => m.descriptorClean === descriptor);
  const best =
    exact.sort((a, b) => b.occurrences - a.occurrences)[0] ??
    memory
      .map((m) => ({ m, sim: trigramSimilarity(descriptor, m.descriptorClean) }))
      .filter((x) => x.sim >= memoryThreshold)
      .sort((a, b) => b.sim - a.sim || b.m.occurrences - a.m.occurrences)[0]?.m;

  if (best) {
    const similarity =
      best.descriptorClean === descriptor
        ? 1
        : trigramSimilarity(descriptor, best.descriptorClean);
    return {
      source: 'memoria',
      chartAccountId: best.chartAccountId,
      costCenterId: best.costCenterId ?? null,
      supplierPartyId: best.supplierPartyId ?? null,
      propertyId: null,
      confidence: Number((similarity * Math.min(1, best.occurrences / 3)).toFixed(4)),
      // Memória exata e recorrente aplica direto; similar exige confirmação.
      requiresConfirmation: !(similarity === 1 && best.occurrences >= 3),
      evidence: {
        descriptorClean: descriptor,
        matchedDescriptor: best.descriptorClean,
        similarity: Number(similarity.toFixed(4)),
        occurrences: best.occurrences,
      },
    };
  }

  return null;
}

/**
 * Promoção a regra (§6.5). A confirmação humana de uma classificação vinda de
 * memória ou de LLM vira regra determinística, e o mesmo descritor nunca mais
 * custa uma inferência.
 */
export function promoteToRule(
  descriptorRaw: string,
  outcome: Pick<ClassificationOutcome, 'chartAccountId' | 'costCenterId' | 'supplierPartyId'>,
): Omit<ClassificationRule, 'id'> | null {
  const descriptor = cleanDescriptor(descriptorRaw);
  if (!outcome.chartAccountId || descriptor.length < 4) return null;
  return {
    // Precedência 50: acima do default 100 das regras semeadas, abaixo de
    // regras que o usuário escreveu explicitamente com precedência menor.
    precedence: 50,
    matcher: 'contains',
    pattern: descriptor,
    chartAccountId: outcome.chartAccountId,
    costCenterId: outcome.costCenterId ?? null,
    supplierPartyId: outcome.supplierPartyId ?? null,
    propertyId: null,
  };
}
