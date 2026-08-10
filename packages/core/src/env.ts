import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

/**
 * Carrega o `.env` da raiz do monorepo, se existir.
 *
 * Por que em código e não por `--env-file` na linha de comando: os scripts
 * rodam com diretórios de trabalho diferentes — a raiz para `pnpm dev`,
 * `packages/db` para as migrations, `apps/api` para o servidor —, e um caminho
 * relativo fixo acerta em um e erra nos outros. Pior: o `tsx` avisa "not found"
 * pelo processo supervisor mesmo quando o filho carregou o arquivo, e um aviso
 * mentiroso no primeiro comando que a pessoa roda custa uma tarde.
 *
 * **Precedência**: variável já presente no ambiente SEMPRE vence o arquivo. O
 * `.env` é conveniência de desenvolvimento; em produção quem manda é o
 * ambiente, e um arquivo esquecido no disco não deve sobrescrever o segredo
 * injetado pelo orquestrador.
 */
export function loadRootEnv(from: string = process.cwd()): string | null {
  const root = findWorkspaceRoot(from);
  if (!root) return null;
  const file = join(root, '.env');
  if (!existsSync(file)) return null;

  // O BOM é removido antes de parsear. `Set-Content -Encoding utf8` do Windows
  // PowerShell grava BOM, e o `parseEnv` trata os três bytes como parte do
  // nome da PRIMEIRA chave, que então some do resultado,
  // enquanto todas as linhas seguintes carregam normalmente. O sintoma é
  // cruelmente parcial — as migrations acham o banco pela segunda variável e o
  // seed não acha pela primeira — e não parece com problema de arquivo.
  const parsed = parseEnv(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined && typeof value === 'string') {
      process.env[key] = value;
    }
  }
  return file;
}

/** A raiz é o diretório com `pnpm-workspace.yaml` — o marcador do monorepo. */
function findWorkspaceRoot(from: string): string | null {
  let dir = from;
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
