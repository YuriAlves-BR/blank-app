import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Decimal } from './money/decimal.js';
import { Money } from './money/money.js';
import { type Rounding, round } from './money/rounding.js';

/**
 * Derivação recuperável universal (§1.7, §5.1, V-01) — ADR-0002.
 *
 * Uma fórmula é uma FUNÇÃO PURA: não escreve, não lê I/O, não consulta relógio
 * (o instante entra por `context.computedAt`). É essa pureza que a torna
 * testável por propriedade (§12.2) e reexecutável em memória pelo simulador
 * (§7.6) sem persistir efeito.
 */

export const UNITS = ['BRL', 'factor', 'percent', 'ratio', 'days'] as const;
export type Unit = (typeof UNITS)[number];

export const REFERENCE_TYPES = [
  'index_publication',
  'contract',
  'contract_amendment',
  'document',
  'receivable',
  'charge_item',
  'field_value',
  'valuation',
  'calculation',
  'configuration_set',
  'property_unit',
  'inspection',
] as const;
export type ReferenceType = (typeof REFERENCE_TYPES)[number];

export interface FormulaContext {
  readonly computedAt: Date;
  readonly organizationId: string;
  readonly computedBy?: string | undefined;
  readonly actorKind: 'user' | 'system' | 'agent' | 'migration';
  readonly engineVersion: string;
}

/** Passo intermediário nomeado e ordenado, exibido linha a linha pela fita (§8.2). */
export interface Step {
  readonly key: string;
  readonly label: string;
  /** Valor de plena precisão. Nulo quando o passo é puramente descritivo. */
  readonly exact: Decimal | null;
  /** O que a fita exibe — já formatado na precisão de apresentação. */
  readonly display: string;
  readonly unit: Unit;
  readonly detail?: Record<string, unknown>;
}

/** Elo navegável até a fonte: publicação de índice, cláusula, página do documento. */
export interface Reference {
  readonly type: ReferenceType;
  readonly id: string;
  readonly role: string;
  readonly detail?: Record<string, unknown>;
}

export interface FormulaOutput {
  readonly value: Decimal;
  readonly unit: Unit;
  readonly scale: number;
  readonly rounding: Rounding;
  /** Presente e obrigatório quando `unit === 'BRL'`. */
  readonly money?: Money;
}

export interface FormulaResult {
  readonly output: FormulaOutput;
  readonly steps: readonly Step[];
  readonly references: readonly Reference[];
  readonly subject?: { type: string; id: string } | undefined;
  readonly competence?: string | undefined;
}

export interface FormulaDefinition<I> {
  readonly key: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  /** Caminho da documentação em `docs/formulas/` (§5.1). */
  readonly docPath: string;
  readonly legalBasis?: string;
  readonly outputUnit: Unit;
  readonly defaultRounding: Rounding;
  readonly scale: number;
  /** Terceiro parâmetro `any`: schemas com transform têm tipo de entrada distinto do de saída. */
  readonly inputSchema: z.ZodType<I, z.ZodTypeDef, any>;
  compute(inputs: I, ctx: FormulaContext): FormulaResult;
}

/**
 * Objeto pronto para persistência. O motor NÃO escreve — devolve o rascunho e o
 * adaptador o materializa. Isso mantém o domínio livre de infraestrutura (§3.2)
 * e permite ao simulador (§7.6) executar tudo em memória sem efeito.
 */
export interface CalculationDraft {
  readonly formulaKey: string;
  readonly formulaVersion: string;
  readonly engineVersion: string;
  readonly organizationId: string;
  readonly computedAt: Date;
  readonly computedBy?: string | undefined;
  readonly actorKind: FormulaContext['actorKind'];
  readonly inputs: unknown;
  readonly output: FormulaOutput;
  readonly steps: readonly Step[];
  readonly references: readonly Reference[];
  readonly subject?: { type: string; id: string } | undefined;
  readonly competence?: string | undefined;
  /** Determinística: reprocessar não duplica efeito (§3.3.4, ADR-0002 item 6). */
  readonly idempotencyKey: string;
}

export class FormulaNotRegisteredError extends Error {
  constructor(key: string, version?: string) {
    super(
      `fórmula ${key}${version ? `@${version}` : ''} não registrada no catálogo. ` +
        `Nenhum número derivado pode ser produzido fora do catálogo (CLAUDE.md §5.1).`,
    );
    this.name = 'FormulaNotRegisteredError';
  }
}

/** Erro de domínio que interrompe o cálculo em vez de aproximar (§5.2 passo 2). */
export class CalculationBlockedError extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown>,
  ) {
    super(reason);
    this.name = 'CalculationBlockedError';
  }
}

export class FormulaRegistry {
  private readonly byKey = new Map<string, FormulaDefinition<any>>();

  register<I>(def: FormulaDefinition<I>): this {
    const id = `${def.key}@${def.version}`;
    if (this.byKey.has(id)) throw new Error(`fórmula ${id} já registrada`);
    if (!/^\d+\.\d+\.\d+$/.test(def.version)) {
      throw new Error(`versão de fórmula deve ser semver: ${id}`);
    }
    this.byKey.set(id, def);
    return this;
  }

  get<I = unknown>(key: string, version: string): FormulaDefinition<I> {
    const def = this.byKey.get(`${key}@${version}`);
    if (!def) throw new FormulaNotRegisteredError(key, version);
    return def as FormulaDefinition<I>;
  }

  /** Maior versão registrada de uma chave. */
  latest<I = unknown>(key: string): FormulaDefinition<I> {
    const matches = [...this.byKey.values()].filter((d) => d.key === key);
    if (matches.length === 0) throw new FormulaNotRegisteredError(key);
    matches.sort((a, b) => compareSemver(b.version, a.version));
    return matches[0] as FormulaDefinition<I>;
  }

  list(): readonly FormulaDefinition<any>[] {
    return [...this.byKey.values()];
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export class CalculationEngine {
  static readonly VERSION = '0.1.0';

  constructor(private readonly registry: FormulaRegistry) {}

  /**
   * Executa e devolve o rascunho persistível.
   *
   * `dryRun` é a mesma execução sem intenção de persistir — base do simulador
   * (§7.6) e do `dry-run` do motor de reajuste (§5.2). Não há um segundo
   * caminho de cálculo: a projeção usa exatamente o código que produz o número
   * cobrado, que é a única forma de a simulação valer alguma coisa.
   */
  execute<I>(def: FormulaDefinition<I>, rawInputs: unknown, ctx: FormulaContext): CalculationDraft {
    const inputs = def.inputSchema.parse(rawInputs);
    const result = def.compute(inputs, ctx);

    if (result.output.unit === 'BRL' && !result.output.money) {
      throw new Error(
        `fórmula ${def.key}@${def.version} devolveu unidade BRL sem representação em centavos (ADR-0004)`,
      );
    }

    return {
      formulaKey: def.key,
      formulaVersion: def.version,
      engineVersion: ctx.engineVersion,
      organizationId: ctx.organizationId,
      computedAt: ctx.computedAt,
      computedBy: ctx.computedBy,
      actorKind: ctx.actorKind,
      inputs,
      output: result.output,
      steps: result.steps,
      references: result.references,
      subject: result.subject,
      competence: result.competence,
      idempotencyKey: idempotencyKey(def, inputs, ctx.organizationId),
    };
  }

  executeLatest(key: string, rawInputs: unknown, ctx: FormulaContext): CalculationDraft {
    return this.execute(this.registry.latest(key), rawInputs, ctx);
  }
}

export function idempotencyKey(
  def: { key: string; version: string },
  inputs: unknown,
  organizationId: string,
): string {
  const payload = `${organizationId}|${def.key}@${def.version}|${canonicalize(inputs)}`;
  return createHash('sha256').update(payload).digest('hex');
}

/** JSON canônico: chaves ordenadas, sem espaço. Duas execuções iguais colidem. */
export function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Decimal) return `D:${value.toFixed()}`;
  if (value instanceof Money) return `M:${value.cents}`;
  if (value instanceof Date) return `T:${value.toISOString()}`;
  if (typeof value === 'bigint') return `N:${value}`;
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// -- Auxiliares para autores de fórmula ------------------------------------

export function moneyStep(
  key: string,
  label: string,
  value: Money,
  detail?: Record<string, unknown>,
): Step {
  return {
    key,
    label,
    exact: value.toDecimal(),
    display: value.formatBRL(),
    unit: 'BRL',
    ...(detail ? { detail } : {}),
  };
}

export function factorStep(
  key: string,
  label: string,
  value: Decimal,
  scale = 8,
  detail?: Record<string, unknown>,
): Step {
  return {
    key,
    label,
    exact: value,
    display: round(value, scale, 'half_up').toFixed(scale),
    unit: 'factor',
    ...(detail ? { detail } : {}),
  };
}

export function moneyOutput(value: Money, rounding: Rounding): FormulaOutput {
  return { value: value.toDecimal(), unit: 'BRL', scale: 2, rounding, money: value };
}

export const zMoneyCents = z
  .union([z.bigint(), z.number().int(), z.string().regex(/^-?\d+$/)])
  .transform((v) => Money.fromCents(v as bigint | number | string));

export const zDecimal = z
  .union([z.instanceof(Decimal), z.number(), z.string()])
  .transform((v) => (v instanceof Decimal ? v : new Decimal(v)));

export const zRounding = z.enum([
  'half_up',
  'half_even',
  'half_down',
  'floor',
  'ceil',
  'none',
]);

export const zIsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'esperado YYYY-MM-DD');
