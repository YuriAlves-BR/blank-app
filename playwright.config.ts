import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

/**
 * Alguns ambientes (o de desenvolvimento remoto deste projeto, por exemplo) já
 * trazem o Chromium instalado e proíbem `playwright install`. Onde ele existe,
 * usamos o binário local; onde não, o Playwright resolve o seu próprio. Fixar o
 * caminho incondicionalmente faria o CI da GitHub falhar procurando um arquivo
 * que só existe aqui.
 */
const CHROMIUM_LOCAL = '/opt/pw-browsers/chromium';
const launchOptions = existsSync(CHROMIUM_LOCAL) ? { executablePath: CHROMIUM_LOCAL } : {};

/**
 * E2E dos fluxos de aceite (§12.5, §14).
 *
 * Sobe a API e o web de verdade e percorre a interface como o usuário — que é
 * a única forma de verificar o que os testes de API não alcançam: se a
 * procedência CHEGA à tela, se o bloqueio APARECE, e se o número que o sócio lê
 * é o mesmo que o motor calculou.
 *
 * Um teste de API verde e uma tela que mostra outro número é exatamente o
 * cenário que a fita de derivação (§8.2) existe para tornar impossível — e é
 * aqui que isso se verifica.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  // Um banco compartilhado: paralelizar produz interferência entre competências
  // e sessões, não velocidade.
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  timeout: 60_000,
  expect: { timeout: 10_000 },

  use: {
    baseURL: 'http://127.0.0.1:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions,
        // §8.7: o ambiente de gestão prioriza 1440px.
        viewport: { width: 1440, height: 900 },
      },
    },
  ],

  webServer: [
    {
      command: 'pnpm --filter @imob/api start',
      port: 3333,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        AUTH_DEV_MODE: 'true',
        STORAGE_DIR: '/tmp/imob-e2e-storage',
      },
    },
    {
      command: 'pnpm --filter @imob/web start',
      port: 3000,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { API_URL: 'http://127.0.0.1:3333/api' },
    },
  ],
});
