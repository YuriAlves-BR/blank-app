import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadRootEnv } from './env.js';

/**
 * O `.env` da raiz é a porta de entrada do projeto: se ele não carrega, nada
 * sobe. Estes testes existem porque o modo como ele falhava era pior que uma
 * falha limpa — carregava PELA METADE.
 */

let raiz: string;
const salvas = ['DATABASE_URL', 'DATABASE_MIGRATOR_URL', 'JA_DEFINIDA'] as const;
const originais: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of salvas) {
    originais[k] = process.env[k];
    delete process.env[k];
  }
  raiz = mkdtempSync(join(tmpdir(), 'imob-env-'));
  writeFileSync(join(raiz, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  mkdirSync(join(raiz, 'packages', 'db'), { recursive: true });
});

afterEach(() => {
  rmSync(raiz, { recursive: true, force: true });
  for (const k of salvas) {
    if (originais[k] === undefined) delete process.env[k];
    else process.env[k] = originais[k];
  }
});

describe('loadRootEnv', () => {
  it('acha a raiz do monorepo subindo a partir de um subdiretório', () => {
    writeFileSync(join(raiz, '.env'), 'DATABASE_URL=postgres://x@127.0.0.1:5433/imob\n');
    const file = loadRootEnv(join(raiz, 'packages', 'db'));

    expect(file).toBe(join(raiz, '.env'));
    expect(process.env.DATABASE_URL).toBe('postgres://x@127.0.0.1:5433/imob');
  });

  it('carrega a PRIMEIRA chave mesmo com BOM no início do arquivo', () => {
    // `Set-Content -Encoding utf8` do Windows PowerShell grava BOM. Sem
    // removê-lo, `parseEnv` o incorpora ao nome da primeira chave: ela some e
    // TODAS as seguintes carregam. O sintoma é cruelmente parcial — as
    // migrations acham o banco pela segunda variável, o seed não acha pela
    // primeira, e nada no erro sugere problema de arquivo.
    writeFileSync(
      join(raiz, '.env'),
      '\uFEFF' +
        'DATABASE_URL=postgres://x@127.0.0.1:5433/imob\n' +
        'DATABASE_MIGRATOR_URL=postgres://y@127.0.0.1:5433/imob\n',
    );
    loadRootEnv(join(raiz, 'packages', 'db'));

    expect(process.env.DATABASE_URL).toBe('postgres://x@127.0.0.1:5433/imob');
    expect(process.env.DATABASE_MIGRATOR_URL).toBe('postgres://y@127.0.0.1:5433/imob');
  });

  it('variável já presente no ambiente VENCE o arquivo', () => {
    // Em produção quem manda é o ambiente. Um `.env` esquecido no disco não
    // pode sobrescrever o segredo injetado pelo orquestrador.
    process.env.JA_DEFINIDA = 'do-ambiente';
    writeFileSync(join(raiz, '.env'), 'JA_DEFINIDA=do-arquivo\n');
    loadRootEnv(join(raiz, 'packages', 'db'));

    expect(process.env.JA_DEFINIDA).toBe('do-ambiente');
  });

  it('sem `.env` não falha nem inventa: devolve null', () => {
    expect(loadRootEnv(join(raiz, 'packages', 'db'))).toBeNull();
  });

  it('fora de um monorepo devolve null em vez de subir até a raiz do disco', () => {
    const solto = mkdtempSync(join(tmpdir(), 'imob-solto-'));
    try {
      expect(loadRootEnv(solto)).toBeNull();
    } finally {
      rmSync(solto, { recursive: true, force: true });
    }
  });
});
