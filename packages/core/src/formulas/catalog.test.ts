import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { registry } from './index.js';

/**
 * Invariantes do catálogo de fórmulas (§5.1).
 *
 * A fita de derivação (§8.2) leva o usuário da cifra até a documentação da
 * fórmula que a produziu. Um `docPath` que aponta para arquivo inexistente
 * quebra exatamente o elo que a plataforma promete — e quebra em silêncio, na
 * tela de um sócio que está defendendo um número perante terceiros. Por isso a
 * verificação vive aqui, e não numa conferência manual.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('catálogo de fórmulas (§5.1)', () => {
  const formulas = registry.list();

  it('registra ao menos as fórmulas das fases entregues', () => {
    expect(formulas.length).toBeGreaterThanOrEqual(16);
  });

  it('toda fórmula tem documentação EXISTENTE no repositório', () => {
    const missing = formulas
      .filter((f) => !existsSync(resolve(repoRoot, f.docPath)))
      .map((f) => `${f.key} → ${f.docPath}`);
    expect(missing).toEqual([]);
  });

  it('toda fórmula declara base legal ou normativa', () => {
    // §1.5: nenhum parâmetro normativo é inventado. A contrapartida é que toda
    // fórmula diz de onde vem a regra que aplica.
    const withoutBasis = formulas.filter((f) => !f.legalBasis?.trim()).map((f) => f.key);
    expect(withoutBasis).toEqual([]);
  });

  it('toda fórmula usa versionamento semver', () => {
    const bad = formulas.filter((f) => !/^\d+\.\d+\.\d+$/.test(f.version)).map((f) => f.key);
    expect(bad).toEqual([]);
  });

  it('nenhuma chave tem duas versões registradas simultaneamente sem intenção', () => {
    // Duas versões da mesma chave é LEGÍTIMO — alteração de fórmula incrementa
    // versão e não recalcula histórico (§5.1). O que este teste guarda é que
    // isso seja visível: se aparecer, é decisão consciente, não acidente.
    const byKey = new Map<string, string[]>();
    for (const f of formulas) {
      byKey.set(f.key, [...(byKey.get(f.key) ?? []), f.version]);
    }
    const multi = [...byKey.entries()].filter(([, v]) => v.length > 1);
    expect(multi).toEqual([]);
  });

  it('toda fórmula monetária declara escala 2 e política de arredondamento', () => {
    const money = formulas.filter((f) => f.outputUnit === 'BRL');
    expect(money.length).toBeGreaterThan(0);
    for (const f of money) {
      expect(f.scale, f.key).toBe(2);
      expect(f.defaultRounding, f.key).toBeTruthy();
    }
  });
});
