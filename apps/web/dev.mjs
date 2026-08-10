import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

/**
 * Sobe o Next lendo a porta e a URL da API do `.env` da raiz.
 *
 * Por que um wrapper e não `next dev -p 3000` direto: a porta precisa ser
 * configurável — quem já tem outro projeto ocupando a 3000 não consegue subir
 * este —, e `-p ${WEB_PORT:-3000}` no script do package.json é expansão de
 * shell POSIX: no PowerShell o Next receberia a string literal.
 *
 * O Next carrega `.env` do diretório DELE (`apps/web`), não da raiz do
 * monorepo. Como o `.env` do projeto mora na raiz, sem esta ponte a `API_URL`
 * configurada lá nunca chegaria ao servidor de renderização.
 */

const here = dirname(fileURLToPath(import.meta.url));

/** Aplica o `.env` da raiz sem sobrescrever o que já veio do ambiente. */
function loadRootEnv() {
  let dir = here;
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) break;
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
  const file = join(dir, '.env');
  if (!existsSync(file)) return;
  // `.replace` do BOM: o PowerShell grava BOM com `-Encoding utf8`, e o
  // `parseEnv` o incorpora ao nome da primeira chave, que então some.
  const texto = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  for (const [key, value] of Object.entries(parseEnv(texto))) {
    if (process.env[key] === undefined && typeof value === 'string') process.env[key] = value;
  }
}

loadRootEnv();

// `PORT` é do processo da API (§ config.ts). O web tem a sua, para que os dois
// possam conviver no mesmo `.env` sem disputar a mesma variável.
const port = process.env.WEB_PORT ?? '3000';

const child = spawn('next', ['dev', '-p', port], {
  cwd: here,
  stdio: 'inherit',
  shell: true,
  env: process.env,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
