import { defineConfig } from 'vitest/config';

/**
 * Cobertura com limiar POR MÓDULO (§12).
 *
 * "Cobertura mínima de 85% em `finance`, `contracts`, `indices` e
 * `intelligence`. Cobertura não é meta em si; a suíte de propriedades e o
 * golden set são as garantias reais."
 *
 * O limiar é por módulo, e não global, de propósito. Um número global de 85%
 * pode ser atingido cobrindo exaustivamente o que é fácil — formatação, DTOs,
 * mapeamento — enquanto a cascata de repasse fica em 40%. O agregado esconde
 * exatamente a distribuição que importa.
 *
 * A execução é única e cobre os três pacotes juntos: os testes de aceite vivem
 * em `apps/api` mas exercitam `packages/core`, e medir cada pacote isolado
 * atribuiria zero ao motor de cálculo que eles de fato percorrem.
 *
 * PRÉ-CONDIÇÃO: banco recém-semeado. Os testes de aceite (§14) percorrem o
 * portfólio do seed com identificadores fixos — o contrato LOC-0142, a
 * competência 06/2026 — e afirmam sobre o estado que aquele roteiro produz.
 * Rodá-los sobre um banco onde eles JÁ rodaram é medir outro cenário: o título
 * já liquidado, a pendência já resolvida, o repasse já emitido. Por isso o
 * script `coverage` chama `db:refresh` antes; não é assepsia, é a diferença
 * entre medir o roteiro e medir seu resíduo.
 */
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/api/src/**/*.test.ts'],
    // Os testes de API compartilham um banco: paralelizar arquivos produz
    // interferência entre competências e sessões, não velocidade.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'coverage',
      include: ['packages/core/src/**', 'packages/db/src/**', 'apps/api/src/**'],
      exclude: [
        '**/*.test.ts',
        '**/dist/**',
        // Fakes existem para os testes; medir cobertura deles mediria o
        // instrumento, não o sistema.
        'apps/api/src/infrastructure/providers/**',
        'packages/db/src/seed*.ts',
        'packages/db/src/cli.ts',
        'apps/api/src/main.ts',
        'apps/api/src/openapi.ts',
      ],
      thresholds: {
        // §12: os quatro módulos onde um defeito custa dinheiro real.
        'apps/api/src/modules/finance.service.ts': {
          statements: 85,
          branches: 70,
          functions: 85,
          lines: 85,
        },
        'apps/api/src/modules/contracts.service.ts': {
          statements: 85,
          branches: 70,
          functions: 85,
          lines: 85,
        },
        'apps/api/src/modules/readjustment.service.ts': {
          statements: 85,
          branches: 70,
          functions: 85,
          lines: 85,
        },
        // O cadastro não está na lista nominal da §12, que foi escrita antes
        // deste módulo existir. Entra pelo mesmo critério: é a porta de entrada
        // do portfólio, e um defeito aqui contamina tudo que vem depois — o
        // contrato errado gera a cobrança errada, o repasse errado e a DIMOB
        // errada, sem que nenhum teste adiante perceba, porque todos recebem o
        // dado já dentro do banco.
        'apps/api/src/modules/registry.service.ts': {
          statements: 85,
          branches: 70,
          functions: 85,
          lines: 85,
        },
        'apps/api/src/modules/intelligence.service.ts': {
          statements: 85,
          branches: 70,
          functions: 85,
          lines: 85,
        },
        // O catálogo de fórmulas é onde a §12.2 exige property-based testing;
        // aqui a cobertura é consequência, não meta.
        'packages/core/src/formulas/**': {
          statements: 90,
          branches: 75,
          functions: 90,
          lines: 90,
        },
      },
    },
  },
});
