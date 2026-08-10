'use client';

import { useState, type ReactNode } from 'react';

/**
 * Primitivas de formulário do cadastro.
 *
 * Duas decisões que valem para todas as telas de entrada:
 *
 * 1. **Dinheiro é digitado em reais e enviado em centavos.** Ninguém digita
 *    "112000" para R$ 1.120,00. A conversão acontece uma vez, aqui, com
 *    aritmética de inteiro — nunca `parseFloat`, que a §3.3.1 trata como
 *    defeito crítico.
 *
 * 2. **O erro do backend é exibido como ele veio.** As recusas do domínio já
 *    são escritas para humano ("periodicidade inferior a doze meses é vedada
 *    pela Lei 10.192/2001"), e reescrevê-las na tela só afastaria a mensagem da
 *    regra que a produziu. O `code` serve para destacar o campo (§8.6).
 */

export interface ApiFailure {
  code?: string;
  message?: string;
  detail?: string;
}

/** "1.120,00" ou "1120.00" ou "1120" → "112000" centavos, sem ponto flutuante. */
export function toCents(input: string): string | null {
  const limpo = input.trim().replace(/\s/g, '');
  if (limpo === '') return null;
  // Formato brasileiro: ponto é milhar, vírgula é decimal. Se houver vírgula,
  // ela manda; sem vírgula, um único ponto com 1–2 casas também é decimal.
  let normal = limpo;
  if (limpo.includes(',')) {
    normal = limpo.replace(/\./g, '').replace(',', '.');
  }
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(normal);
  if (!m) return null;
  const centavos = (m[3] ?? '').padEnd(2, '0');
  return `${m[1]}${m[2]}${centavos}`.replace(/^(-?)0+(?=\d)/, '$1');
}

/**
 * Leitura de campo de formulário.
 *
 * `FormData.get` devolve `string | File`, e `String(arquivo)` produz
 * "[object File]" — que num campo de texto pareceria dado. Um input de arquivo
 * acrescentado a um destes formulários passaria despercebido até alguém achar
 * "[object File]" gravado como razão social.
 */
export function campo(form: FormData, nome: string): string {
  const v = form.get(nome);
  return typeof v === 'string' ? v.trim() : '';
}

export function Field({
  label,
  hint,
  required,
  invalid,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  invalid?: boolean;
  children: ReactNode;
}) {
  return (
    <label style={{ display: 'block', marginBottom: '0.75rem' }}>
      <span
        style={{
          display: 'block',
          fontSize: '0.6875rem',
          color: invalid ? 'var(--vermilion)' : 'var(--slate)',
          marginBottom: '0.1875rem',
          textTransform: 'uppercase',
          letterSpacing: '0.02em',
        }}
      >
        {label}
        {required ? ' *' : ''}
      </span>
      {children}
      {hint ? (
        <span
          style={{
            display: 'block',
            fontSize: '0.6875rem',
            color: 'var(--slate)',
            marginTop: '0.1875rem',
          }}
        >
          {hint}
        </span>
      ) : null}
    </label>
  );
}

export const inputStyle: React.CSSProperties = {
  width: '100%',
  padding: '0.375rem 0.5rem',
  fontSize: '0.8125rem',
  fontFamily: 'inherit',
  color: 'var(--ink)',
  background: 'var(--surface)',
  border: '1px solid var(--rule)',
  borderRadius: 4,
};

export const monoInputStyle: React.CSSProperties = {
  ...inputStyle,
  fontFamily: 'var(--font-mono, ui-monospace), monospace',
  fontVariantNumeric: 'tabular-nums',
};

export function Failure({ failure }: { failure: ApiFailure | null }) {
  if (!failure) return null;
  return (
    <div
      role="alert"
      style={{
        border: '1px solid var(--vermilion)',
        borderRadius: 4,
        padding: '0.5rem 0.75rem',
        marginBottom: '0.75rem',
        fontSize: '0.8125rem',
        color: 'var(--vermilion)',
      }}
    >
      {/* §8.6: declara o que falhou e a ação corretiva. Sem "ops", sem código
          sem tradução. A mensagem vem do domínio porque é lá que a regra vive. */}
      <strong>{failure.message ?? 'não foi possível salvar'}</strong>
      {failure.code ? (
        <span className="mono" style={{ display: 'block', fontSize: '0.6875rem', opacity: 0.8 }}>
          {failure.code}
        </span>
      ) : null}
    </div>
  );
}

export function Submit({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <button
      type="submit"
      disabled={busy}
      style={{
        padding: '0.4375rem 0.875rem',
        fontSize: '0.8125rem',
        fontFamily: 'inherit',
        // ADR-0008: a ação primária usa `--ink`. `--verdigris` é exclusivo de
        // procedência derivada — pintar um botão com ele diria ao usuário que
        // salvar produz um número calculado.
        background: busy ? 'var(--slate)' : 'var(--ink)',
        color: 'var(--paper)',
        border: 'none',
        borderRadius: 4,
        cursor: busy ? 'progress' : 'pointer',
      }}
    >
      {busy ? 'salvando…' : children}
    </button>
  );
}

/** POST pelo proxy: o token é server-side e nunca chega ao navegador (§3.1). */
export async function postJson<T>(
  path: string,
  body: unknown,
): Promise<{ ok: true; data: T } | { ok: false; failure: ApiFailure }> {
  const res = await fetch(`/api/proxy${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const f = (data ?? {}) as ApiFailure;
    return { ok: false, failure: { code: f.code, message: f.message ?? `HTTP ${res.status}` } };
  }
  return { ok: true, data: data as T };
}

/** Estado comum dos formulários: ocupado, erro e recarga da lista. */
export function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  return { busy, setBusy, failure, setFailure };
}
