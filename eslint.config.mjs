import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Lint do monorepo.
 *
 * As regras aqui não são estilo — o formatador cuida disso. Cada uma existe
 * para impedir uma classe de defeito que este projeto já cometeu ou que o
 * domínio torna caro:
 *
 * - `no-floating-promises` e `require-await`: um `await` esquecido num serviço
 *   que grava `Calculation` produz commit sem a derivação. O defeito aparece
 *   meses depois, na contestação.
 *
 * - `no-restricted-syntax` sobre `parseFloat`/`Number` em dinheiro: ponto
 *   flutuante em moeda é defeito CRÍTICO por decisão de projeto (§3.3.1), e
 *   uma regra é mais confiável que a lembrança de quem revisa.
 *
 * - `no-restricted-imports` de `decimal.js` fora de `packages/core/src/money`:
 *   a política de arredondamento é configurada uma única vez ali. Importar
 *   direto contorna a configuração e produz um número que não bate com o resto
 *   do sistema.
 */
export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.next/**',
      '**/node_modules/**',
      '**/*.config.*',
      'eslint.config.mjs',
      'apps/web/next-env.d.ts',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,


  {
    languageOptions: {
      parserOptions: {
        // `tsconfig.eslint.json` inclui os testes, que os tsconfigs de build
        // excluem — sem ele o lint com informação de tipo não os alcança.
        project: ['./tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Uma Promise solta num caminho que grava no razão é dado perdido.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',

      // `any` é aceito apenas onde o tipo vem do banco e é validado adiante;
      // por isso é aviso, não erro — mas continua visível.
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/require-await': 'warn',
      '@typescript-eslint/restrict-template-expressions': 'off',

      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      // §3.3.1: dinheiro é inteiro em centavos. `parseFloat` sobre um valor
      // monetário é o caminho mais curto para R$ 0,01 de diferença num
      // fechamento — e para uma tarde inteira procurando onde ele apareceu.
      'no-restricted-globals': [
        'error',
        {
          name: 'parseFloat',
          message:
            'Ponto flutuante em moeda é defeito crítico (§3.3.1). Use Money.fromCents ou Decimal.',
        },
      ],
    },
  },

  {
    // A configuração global de precisão e arredondamento do decimal.js vive em
    // `money/decimal.ts`. Importar a biblioteca por fora dela devolve uma
    // instância com os defaults da biblioteca, e o número deixa de bater.
    files: ['packages/**/*.ts', 'apps/**/*.ts', 'apps/**/*.tsx'],
    ignores: ['packages/core/src/money/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'decimal.js',
              message:
                'Importe `Decimal` de @imob/core: a precisão e o arredondamento ' +
                'são configurados uma única vez em money/decimal.ts.',
            },
          ],
        },
      ],
    },
  },

  {
    // Testes exercitam caminhos de erro de propósito e constroem entradas
    // deliberadamente malformadas.
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
    },
  },

  {
    // Scripts em JavaScript puro (o wrapper do `next dev`, por exemplo) não
    // estão em nenhum projeto TypeScript, e as regras que exigem tipo não têm
    // o que ler neles. Sem esta exceção o lint falha com erro de parsing — o
    // que reprova o arquivo por não ser TypeScript, não por estar errado.
    files: ['**/*.mjs', '**/*.cjs', '**/*.js'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      parserOptions: { project: null, projectService: false },
      // São scripts de Node, não de navegador: `process` existe.
      globals: { process: 'readonly', console: 'readonly' },
    },
  },
);
