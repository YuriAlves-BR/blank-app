/**
 * Aritmética de datas de negócio.
 *
 * L-08 da sessão zero: competência é `date`, não instante. Toda função aqui
 * opera em componentes de calendário (UTC interno apenas como veículo), nunca
 * no fuso local do processo — um servidor em UTC e outro em America/Sao_Paulo
 * devem produzir a mesma competência para a mesma entrada.
 */

export type IsoDate = string; // YYYY-MM-DD

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseIso(d: IsoDate): { y: number; m: number; d: number } {
  const m = ISO.exec(d);
  if (!m) throw new TypeError(`data inválida: ${d} (esperado YYYY-MM-DD)`);
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

export function toIso(y: number, m: number, d: number): IsoDate {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Primeiro dia da competência.
 *
 * Aceita `YYYY-MM-DD` e também `YYYY-MM`, porque competência É um mês: é assim
 * que ela aparece na URL, no filtro e na conversa entre operadores. Exigir o
 * dia obrigaria cada chamador a inventar um `-01`, e o chamador que esquecesse
 * produziria erro de parse no lugar do resultado óbvio.
 */
export function competenceOf(d: string): IsoDate {
  const monthOnly = /^(\d{4})-(\d{2})$/.exec(d);
  if (monthOnly) return toIso(Number(monthOnly[1]), Number(monthOnly[2]), 1);
  const { y, m } = parseIso(d as IsoDate);
  return toIso(y, m, 1);
}

export function addMonths(d: IsoDate, months: number): IsoDate {
  const { y, m, d: day } = parseIso(d);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  // Clamp de fim de mês: 31/01 + 1 mês = 28/02 (ou 29 em bissexto).
  const nd = Math.min(day, daysInMonth(ny, nm));
  return toIso(ny, nm, nd);
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function daysInMonthOf(d: IsoDate): number {
  const { y, m } = parseIso(d);
  return daysInMonth(y, m);
}

export function diffDays(from: IsoDate, to: IsoDate): number {
  const a = parseIso(from);
  const b = parseIso(to);
  return Math.round(
    (Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000,
  );
}

export function compareIso(a: IsoDate, b: IsoDate): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Janela de acumulação do reajuste (§5.2 passo 1, generalizada por C-07 da
 * sessão zero: N = periodicidade, não a constante 12).
 *
 * Devolve as N competências consecutivas encerradas em
 * `mês(aniversário) − lagMonths`, da mais antiga para a mais recente.
 */
export function accumulationWindow(
  anniversary: IsoDate,
  periodMonths: number,
  lagMonths: number,
): IsoDate[] {
  if (!Number.isInteger(periodMonths) || periodMonths < 12) {
    throw new RangeError(
      `periodicidade de reajuste inferior a doze meses é vedada pela Lei 10.192/2001, art. 28 (recebido: ${periodMonths})`,
    );
  }
  if (!Number.isInteger(lagMonths) || lagMonths < 0) {
    throw new RangeError(`defasagem inválida: ${lagMonths}`);
  }
  const last = competenceOf(addMonths(anniversary, -lagMonths));
  const out: IsoDate[] = [];
  for (let i = periodMonths - 1; i >= 0; i--) out.push(competenceOf(addMonths(last, -i)));
  return out;
}

/** Formata uma competência como "jun/25" para a fita de derivação (§8.2). */
const MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
export function shortCompetence(d: IsoDate): string {
  const { y, m } = parseIso(d);
  return `${MONTHS_PT[m - 1]}/${String(y).slice(2)}`;
}
export function longCompetence(d: IsoDate): string {
  const { y, m } = parseIso(d);
  return `${String(m).padStart(2, '0')}/${y}`;
}
