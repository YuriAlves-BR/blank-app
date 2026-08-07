/**
 * Extração documental com verificação (V-02, §7.2).
 *
 * O que distingue esta superfície da "extração cega" que o benchmark promete:
 *
 *   1. Campo SEM CITAÇÃO localizável é REJEITADO pelo pipeline — não é
 *      apresentado com confiança baixa. Um valor sem página e coordenada não é
 *      verificável, e um dado não verificável entra no sistema com aparência
 *      de dado verificado. Esse é o passivo que V-02 existe para evitar.
 *   2. O roteamento é resolvido por `criticality × confiança` a partir de
 *      POLÍTICA VERSIONADA, nunca por constante de código.
 *   3. `blocking` SEMPRE exige revisão humana. Nenhum limiar dispensa.
 */

import { stringifyUnknown } from './scalar.js';

export type Criticality = 'low' | 'material' | 'blocking';
export type Routing = 'auto_commit' | 'review_queue' | 'human_required';

export interface AutonomyPolicyEntry {
  readonly criticality: Criticality;
  readonly minConfidence: number | null;
  readonly action: Routing;
}

export interface ProposedField {
  readonly fieldKey: string;
  readonly targetEntity: string;
  readonly value: unknown;
  readonly confidence: number;
  readonly page: number | null;
  readonly bbox: readonly number[] | null;
  readonly snippet?: string;
  readonly criticality: Criticality;
}

export interface RejectedField {
  readonly fieldKey: string;
  readonly reason: string;
  readonly detail?: Record<string, unknown>;
}

export interface RoutedField extends ProposedField {
  readonly page: number;
  readonly bbox: readonly number[];
  readonly routing: Routing;
  readonly validation: Record<string, unknown>;
}

export class CitationMissingError extends Error {
  constructor(readonly fieldKey: string) {
    super(
      `campo "${fieldKey}" sem citação localizável (página e bounding box). ` +
        `O pipeline REJEITA o campo em vez de apresentá-lo com confiança baixa (CLAUDE.md §7.2).`,
    );
    this.name = 'CitationMissingError';
  }
}

/**
 * Faixa de autonomia (§7.2). `blocking` nunca resolve para commit automático,
 * ainda que a política tente — a regra é verificada aqui, não confiada ao dado.
 */
export function resolveRouting(
  criticality: Criticality,
  confidence: number,
  policy: readonly AutonomyPolicyEntry[],
): Routing {
  if (criticality === 'blocking') return 'human_required';

  const applicable = policy
    .filter((p) => p.criticality === criticality)
    .sort((a, b) => (b.minConfidence ?? -1) - (a.minConfidence ?? -1));

  for (const entry of applicable) {
    if (entry.minConfidence === null || confidence >= entry.minConfidence) {
      return entry.action === 'human_required' ? 'human_required' : entry.action;
    }
  }
  return 'review_queue';
}

// -- Validação sintática (§6.3) ---------------------------------------------

export function isValidCpf(doc: string): boolean {
  const d = doc.replace(/\D/g, '');
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const digits = d.split('').map(Number);
  let s = 0;
  for (let i = 0; i < 9; i++) s += digits[i]! * (10 - i);
  let dv1 = 11 - (s % 11);
  if (dv1 >= 10) dv1 = 0;
  s = 0;
  for (let i = 0; i < 10; i++) s += digits[i]! * (11 - i);
  let dv2 = 11 - (s % 11);
  if (dv2 >= 10) dv2 = 0;
  return digits[9] === dv1 && digits[10] === dv2;
}

export function isValidCnpj(doc: string): boolean {
  const d = doc.replace(/\D/g, '');
  if (!/^\d{14}$/.test(d) || /^(\d)\1{13}$/.test(d)) return false;
  const digits = d.split('').map(Number);
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const dv = (weights: number[], upTo: number): number => {
    let s = 0;
    for (let i = 0; i < upTo; i++) s += digits[i]! * weights[i]!;
    const r = s % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return digits[12] === dv(w1, 12) && digits[13] === dv(w2, 13);
}

/** Número CNJ: NNNNNNN-DD.AAAA.J.TR.OOOO, com DV módulo 97 base 10. */
export function isValidCnj(value: string): boolean {
  const m = /^(\d{7})-(\d{2})\.(\d{4})\.(\d)\.(\d{2})\.(\d{4})$/.exec(value);
  if (!m) return false;
  const [, seq, dv, year, segment, court, origin] = m;
  const base = `${seq}${year}${segment}${court}${origin}00`;
  let rest = 0;
  for (const ch of base) rest = (rest * 10 + Number(ch)) % 97;
  return 98 - rest === Number(dv);
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly checks: Record<string, boolean>;
  readonly messages: string[];
}

/**
 * Validação sintática e semântica por tipo de campo (§6.3). O resultado é DADO
 * gravado em `extraction_field.validation`, não log: o revisor precisa saber
 * por que o pipeline desconfiou.
 */
export function validateField(
  fieldKey: string,
  dataType: string,
  value: unknown,
  context: { knownTaxIds?: readonly string[] } = {},
): ValidationResult {
  const checks: Record<string, boolean> = {};
  const messages: string[] = [];
  // O valor extraído é `unknown` por natureza — vem de um documento. Objeto
  // aqui é extração malformada, e serializar torna isso visível na validação
  // em vez de virar "[object Object]" e falhar em todos os dígitos verificadores.
  const text = stringifyUnknown(value);

  if (fieldKey.includes('cpf') || (dataType === 'text' && /^\d{11}$/.test(text))) {
    checks.cpf_dv = isValidCpf(text);
    if (!checks.cpf_dv) messages.push('CPF com dígito verificador inválido');
  }
  if (fieldKey.includes('cnpj') || (dataType === 'text' && /^\d{14}$/.test(text))) {
    checks.cnpj_dv = isValidCnpj(text);
    if (!checks.cnpj_dv) messages.push('CNPJ com dígito verificador inválido');
  }
  if (dataType === 'money') {
    checks.money_integer = /^-?\d+$/.test(text);
    if (!checks.money_integer) messages.push('valor monetário deve chegar em centavos inteiros');
    checks.money_plausible = checks.money_integer && Math.abs(Number(text)) < 1e12;
    if (!checks.money_plausible) messages.push('valor monetário fora da faixa plausível');
  }
  if (dataType === 'date') {
    checks.date_format = /^\d{4}-\d{2}-\d{2}$/.test(text);
    if (!checks.date_format) messages.push('data fora do formato YYYY-MM-DD');
    if (checks.date_format) {
      const year = Number(text.slice(0, 4));
      checks.date_plausible = year >= 1900 && year <= 2200;
      if (!checks.date_plausible) messages.push('ano fora da faixa plausível');
    }
  }
  if (dataType === 'percent') {
    const n = Number(text.replace(',', '.'));
    checks.percent_range = Number.isFinite(n) && n >= -100 && n <= 1000;
    if (!checks.percent_range) messages.push('percentual fora da faixa plausível');
  }
  // Validação SEMÂNTICA: cruzamento com o cadastro existente (§6.3).
  if (context.knownTaxIds && (checks.cpf_dv || checks.cnpj_dv)) {
    checks.known_party = context.knownTaxIds.includes(text.replace(/\D/g, ''));
    if (!checks.known_party) {
      messages.push('documento não encontrado no cadastro — parte possivelmente nova');
    }
  }

  return { ok: Object.values(checks).every(Boolean), checks, messages };
}

/**
 * Roteia os campos propostos, rejeitando os que não têm citação verificável.
 * Devolve os dois lados: o que segue e o que foi recusado, com o motivo.
 */
export function routeExtraction(
  proposed: readonly ProposedField[],
  policy: readonly AutonomyPolicyEntry[],
  fieldTypes: Readonly<Record<string, string>> = {},
  context: { knownTaxIds?: readonly string[] } = {},
): { routed: RoutedField[]; rejected: RejectedField[] } {
  const routed: RoutedField[] = [];
  const rejected: RejectedField[] = [];

  for (const field of proposed) {
    if (field.page === null || field.bbox === null || field.bbox.length !== 4) {
      rejected.push({
        fieldKey: field.fieldKey,
        reason: 'sem citação localizável (página e bounding box)',
        detail: { page: field.page, bbox: field.bbox },
      });
      continue;
    }
    if (!(field.confidence >= 0 && field.confidence <= 1)) {
      rejected.push({ fieldKey: field.fieldKey, reason: 'confiança fora de [0,1]' });
      continue;
    }

    const validation = validateField(
      field.fieldKey,
      fieldTypes[field.fieldKey] ?? 'text',
      field.value,
      context,
    );

    // Falha de validação SINTÁTICA (DV, formato) rejeita: um CPF inválido não
    // é um campo de baixa confiança, é um campo errado.
    const syntacticKeys = ['cpf_dv', 'cnpj_dv', 'money_integer', 'date_format'];
    const syntacticFailure = syntacticKeys.some(
      (k) => k in validation.checks && validation.checks[k] === false,
    );
    if (syntacticFailure) {
      rejected.push({
        fieldKey: field.fieldKey,
        reason: `validação sintática falhou: ${validation.messages.join('; ')}`,
        detail: validation.checks,
      });
      continue;
    }

    routed.push({
      ...field,
      page: field.page,
      bbox: field.bbox,
      routing: resolveRouting(field.criticality, field.confidence, policy),
      validation: { ...validation.checks, messages: validation.messages },
    });
  }

  return { routed, rejected };
}

/** Métricas obrigatórias por tipo documental (§7.2), expostas em painel. */
export interface ExtractionMetrics {
  readonly fieldCount: number;
  readonly rejectedCount: number;
  readonly autoCommitted: number;
  readonly queued: number;
  readonly humanRequired: number;
  readonly meanConfidence: number;
}

export function extractionMetrics(
  routed: readonly RoutedField[],
  rejected: readonly RejectedField[],
): ExtractionMetrics {
  const mean =
    routed.length === 0
      ? 0
      : routed.reduce((a, f) => a + f.confidence, 0) / routed.length;
  return {
    fieldCount: routed.length + rejected.length,
    rejectedCount: rejected.length,
    autoCommitted: routed.filter((f) => f.routing === 'auto_commit').length,
    queued: routed.filter((f) => f.routing === 'review_queue').length,
    humanRequired: routed.filter((f) => f.routing === 'human_required').length,
    meanConfidence: Number(mean.toFixed(4)),
  };
}

/**
 * Ciclo documental (§6.3). Falha em qualquer etapa mantém o documento
 * ACESSÍVEL com estado explícito — documento nunca desaparece por erro de
 * pipeline.
 */
export const DOCUMENT_STATES = [
  'recebido',
  'antivirus',
  'validado',
  'parseado',
  'extraido',
  'em_revisao',
  'concluido',
  'falha_antivirus',
  'falha_tipo',
  'falha_parsing',
  'falha_extracao',
] as const;
export type DocumentState = (typeof DOCUMENT_STATES)[number];

const DOCUMENT_TRANSITIONS: Record<DocumentState, readonly DocumentState[]> = {
  recebido: ['antivirus', 'falha_antivirus'],
  antivirus: ['validado', 'falha_tipo', 'falha_antivirus'],
  validado: ['parseado', 'falha_parsing'],
  parseado: ['extraido', 'falha_extracao'],
  extraido: ['em_revisao', 'concluido'],
  em_revisao: ['concluido', 'extraido'],
  concluido: ['parseado'], // reprocessamento preserva histórico (§6.3)
  falha_antivirus: [],
  falha_tipo: ['validado'],
  falha_parsing: ['parseado'],
  falha_extracao: ['parseado'],
};

export function canTransitionDocument(from: DocumentState, to: DocumentState): boolean {
  return DOCUMENT_TRANSITIONS[from].includes(to);
}

export function assertDocumentTransition(from: DocumentState, to: DocumentState): void {
  if (!canTransitionDocument(from, to)) {
    throw new Error(`transição documental inválida: ${from} → ${to} (CLAUDE.md §6.3)`);
  }
}

/** Validação de tipo por magic bytes (§6.3, §10) — extensão não é evidência. */
const MAGIC: Array<{ mime: string; bytes: number[]; offset?: number }> = [
  { mime: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46] },
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  // XLSX/DOCX são ZIP; o discriminador fino fica no serviço documental.
  { mime: 'application/zip', bytes: [0x50, 0x4b, 0x03, 0x04] },
];

export function detectMimeByMagic(head: Uint8Array): string | null {
  for (const entry of MAGIC) {
    const offset = entry.offset ?? 0;
    if (entry.bytes.every((b, i) => head[offset + i] === b)) return entry.mime;
  }
  return null;
}
