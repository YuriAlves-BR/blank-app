/**
 * Cliente da API.
 *
 * A sessão é server-side opaca (§3.1): o token vem do backend e o front nunca
 * decodifica nada dele. Em desenvolvimento a sessão é emitida pelo endpoint
 * `auth/dev-session`, que só existe com `AUTH_DEV_MODE` ligado.
 */

const BASE = process.env.API_URL ?? 'http://localhost:3333/api';
const DEV_USER = process.env.DEV_USER_ID ?? '00000000-0000-4000-8000-000000000003';

let cachedToken: { value: string; expiresAt: number } | null = null;

async function token(force = false): Promise<string> {
  if (!force && cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  const res = await fetch(`${BASE}/auth/dev-session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: DEV_USER }),
    cache: 'no-store',
  });
  if (!res.ok) throw new ApiError(res.status, 'não foi possível abrir sessão de desenvolvimento');
  const body = (await res.json()) as { token: string };
  cachedToken = { value: body.token, expiresAt: Date.now() + 10 * 60_000 };
  return body.token;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res = await call(path, init, await token());

  // A sessão cacheada pode ter sido revogada — por reinício da API, por
  // expiração ou por logout em outra aba. Sem esta retentativa, o 401 chega às
  // telas como lista vazia, e o operador lê "nenhuma pendência" quando o certo
  // seria "não consegui perguntar". Uma vez só: se a sessão nova também for
  // recusada, o problema não é a sessão.
  if (res.status === 401) {
    res = await call(path, init, await token(true));
  }

  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      body && typeof body === 'object' && 'message' in body
        ? String((body).message)
        : `HTTP ${res.status}`;
    throw new ApiError(res.status, message, body);
  }
  return body as T;
}

function call(path: string, init: RequestInit | undefined, bearer: string): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
    },
    cache: 'no-store',
  });
}

/**
 * Leitura tolerante para painéis secundários: devolve o fallback E o motivo.
 *
 * §8.6: "erro declara o que falhou, o efeito sobre o dado e a ação corretiva."
 * Um `.catch(() => [])` espalhado pelas telas transforma indisponibilidade em
 * "nenhum registro" — a mentira mais cara que uma tela financeira pode contar,
 * porque é indistinguível de uma boa notícia.
 */
export async function apiOrFailure<T>(
  path: string,
  fallback: T,
): Promise<{ data: T; failure: string | null }> {
  try {
    return { data: await api<T>(path), failure: null };
  } catch (err) {
    return {
      data: fallback,
      failure: err instanceof ApiError ? err.message : 'a API não respondeu',
    };
  }
}

// -- Tipos de transporte ----------------------------------------------------

export interface RibbonStep {
  ordinal: number;
  key: string;
  label: string;
  exact: string | null;
  display: string;
  unit: string;
  detail: Record<string, unknown>;
}
export interface RibbonReference {
  type: string;
  id: string;
  role: string;
  detail: Record<string, unknown>;
}
export interface Ribbon {
  id: string;
  computedAt: string;
  formula: {
    key: string;
    version: string;
    title: string;
    docPath: string;
    legalBasis: string | null;
    engineVersion: string;
  };
  output: { value: string; unit: string; scale: number; rounding: string; cents: string | null; display: string };
  competence: string | null;
  subject: { type: string; id: string } | null;
  supersedesId: string | null;
  supersededById: string | null;
  steps: RibbonStep[];
  references: RibbonReference[];
}

export interface RentRollRow {
  property_unit_id: string;
  property_code: string;
  unit_code: string;
  street: string | null;
  city: string | null;
  state: string | null;
  typology: string;
  leasable_area_m2: string | null;
  unit_status: string;
  contract_id: string | null;
  contract_code: string | null;
  contract_state: string | null;
  contract_end: string | null;
  current_rent_cents: string | null;
  index_code: string | null;
  due_day: number | null;
  tenant_name: string | null;
  market_rent_cents: string | null;
  mtm_gap: string | null;
  vigencia_semaforo: string;
  janela_renovatoria_art51: boolean;
}

export interface UpcomingReadjustment {
  contract_id: string;
  contract_code: string;
  index_code: string;
  readjust_period_months: number;
  index_lag_months: number;
  current_rent_cents: string;
  proxima_data: string;
  dias_ate_aniversario: number;
  competencia_final: string;
  publicacoes_disponiveis: string;
  publicacoes_exigidas: number;
  bloqueado: boolean;
}

export interface ContractField {
  field_key: string;
  label: string | null;
  value: unknown;
  source: 'manual' | 'extracted' | 'derived' | 'imported' | 'default';
  confidence: string | null;
  criticality: 'low' | 'material' | 'blocking';
  overridden: boolean;
  extracted_value: unknown;
  verified: boolean;
  verification_mode: 'individual' | 'batch_attested';
  document_id: string | null;
  page: number | null;
  calculation_id: string | null;
  data_type: 'money' | 'percent' | 'date' | 'text' | 'enum' | 'integer' | 'boolean' | null;
}

export interface ContractDetail {
  id: string;
  code: string;
  state: string;
  origin: string;
  valid_from: string;
  valid_to: string;
  base_rent_cents: string;
  current_rent_cents: string;
  current_rent_calculation_id: string | null;
  index_code: string | null;
  readjust_period_months: number | null;
  index_lag_months: number;
  deflation_floor: boolean;
  rounding_policy: string;
  due_day: number;
  late_penalty_percent: string;
  purpose: string;
  activity_sector: string | null;
  last_readjusted_on: string | null;
  unit_code: string | null;
  property_code: string | null;
  address: Record<string, string> | null;
  parties: Array<{ role: string; legal_name: string; kind: string; tax_id: string }>;
  fields: ContractField[];
  blockingPending: Array<{ field_key: string; criticality: string; source: string }>;
  canBecomeVigente: boolean;
  amendments: Array<{
    id: string;
    sequence: number;
    kind: string;
    state: string;
    effective_from: string;
    diff: Record<string, { from: string; to: string }>;
    calculation_id: string | null;
  }>;
  beneficiaries: Array<{
    id: string;
    name: string;
    distribution_kind: string;
    percent: string | null;
    receives_residual: boolean;
    tax_regime: string;
  }>;
  guarantees: Array<{ id: string; kind: string; analysis_state: string; valid_to: string }>;
}

/** Centavos (string) → "R$ 12.314,62". Nunca `number` em moeda (ADR-0004). */
export function formatBRL(cents: string | number | null | undefined): string {
  if (cents === null || cents === undefined) return '—';
  const value = BigInt(cents);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const reais = abs / 100n;
  const rest = abs % 100n;
  const grouped = reais.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${negative ? '−' : ''}R$ ${grouped},${rest.toString().padStart(2, '0')}`;
}

export function formatPercent(value: string | null, digits = 2): string {
  if (value === null) return '—';
  return `${(Number(value) * 100).toFixed(digits).replace('.', ',')}%`;
}

/**
 * Data de NEGÓCIO (coluna `date`), não instante.
 *
 * L-08 da sessão zero: converter `2026-04-01` com `new Date()` produz meia-noite
 * UTC, que em America/Sao_Paulo é 31/03. A competência de abril apareceria como
 * março. Datas de calendário são formatadas a partir dos componentes, sem
 * qualquer aritmética de fuso.
 */
export function formatDate(value: string | null): string {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match) return `${match[3]}/${match[2]}/${match[1]}`;
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(new Date(value));
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(new Date(iso));
}

/**
 * Valor de banco (`unknown`, tipicamente vindo de `jsonb`) → texto exibível.
 *
 * `String(objeto)` produz "[object Object]", que numa tela de conferência é
 * pior que um erro: parece dado. Aqui o objeto é serializado, e o operador vê
 * o que de fato está armazenado — que é a informação de que ele precisa para
 * decidir se o campo está errado.
 *
 * Diferente de `asText` do núcleo, esta função NÃO lança: derrubar a renderização
 * de uma fila inteira por causa de um campo mal formado esconde os outros.
 */
export function displayValue(value: unknown, empty = '—'): string {
  if (value === null || value === undefined || value === '') return empty;
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'bigint':
    case 'boolean':
      return value.toString();
    default:
      // `String(objeto)` daria "[object Object]", que numa tela de conferência
      // é pior que um erro: parece dado. Serializado, o operador vê o que de
      // fato está armazenado e consegue decidir se o campo está errado.
      return JSON.stringify(value) ?? empty;
  }
}
