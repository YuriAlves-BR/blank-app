# `lease.readjustment.accumulated_index` v2.1.0

Reajuste de aluguel por fator de índice acumulado.

- **Referência normativa:** Lei 8.245/91, art. 17 e 18; Lei 10.192/2001, art. 28.
- **Unidade de saída:** BRL · **escala:** 2 · **arredondamento:** política do contrato (default `half_up`).
- **Implementação:** `packages/core/src/formulas/lease-readjustment.ts`
- **Especificação:** §5.2, §8.2, Aceite 6.

## Notação

Sejam:

- `B` — base de cálculo em centavos (valor original **ou** último reajustado, conforme a cláusula);
- `N` — periodicidade de reajuste em meses, `N ≥ 12`;
- `L` — defasagem do índice em meses (`M−L`);
- `A` — data do aniversário contratual;
- `C = {c₁ … c_N}` — as `N` competências consecutivas encerradas em `mês(A) − L`;
- `iₜ` — variação percentual publicada para a competência `cₜ`.

Fator acumulado:

```
F = ∏ (1 + iₜ / 100)          para t = 1 … N
```

Trava de deflação (quando a cláusula veda redução):

```
F' = max(F, 1)   se trava ativa
F' = F           caso contrário
```

Valor reajustado, com arredondamento **único**:

```
V = round( B × F' , 2 , política )
```

## Procedimento (§5.2)

1. Resolver a janela `C` de `N` competências após aplicar a defasagem `L`.
2. **Verificar disponibilidade integral.** Publicação faltante **interrompe** o processo, gera
   pendência e notifica. Estimativa, interpolação ou substituição silenciosa de índice são
   **proibidas** — a fórmula lança `CalculationBlockedError` com a lista exata das competências
   ausentes, e a API responde `409 READJUSTMENT_BLOCKED`, nunca `200` com um número estimado.
3. Calcular `F` sem arredondamento intermediário (28 dígitos significativos).
4. Aplicar a trava de deflação, registrando o passo quando ela atuar.
5. `V = B × F'`, arredondado uma única vez.
6. Materializar a `Calculation` com as `N` `IndexPublication` referenciadas e os passos intermediários.
7. Gerar `ContractAmendment` do tipo reajuste **em estado de proposta**. O sistema propõe; o humano homologa.
8. Aplicar às cobranças a partir da competência correta, com prorata quando o aniversário não
   coincidir com o vencimento (`lease.charge.prorata`).

## Generalização em relação à §5.2.1 (sessão zero, C-07)

A especificação fixa "doze publicações consecutivas", mas recebe `periodicidade` como entrada e veda
apenas periodicidade **inferior** a doze meses. Periodicidade de 24 meses é lícita e existe em
carteira comercial. A janela é `N = periodicidade`, com `N ≥ 12` validado tanto na fórmula quanto no
`CHECK` de `app.lease_terms`.

## Passos emitidos

| chave | significado |
|---|---|
| `base` | base contratual antes do reajuste |
| `accumulated_factor` | `F`, com as `N` competências e percentuais em `detail.months`, fonte e horário de coleta |
| `deflation_floor` | emitido **apenas** quando a trava atua, com o fator bruto preservado |
| `readjusted_value` | `V`, com o valor exato antes do arredondamento em `detail.exact` |
| `delta` | variação absoluta e percentual |

## Referências emitidas

- `contract` — o contrato reajustado;
- `index_publication` — uma por competência, com `source`, `collectedAt`, `publishedAt` e o percentual;
- `contract_amendment` — quando o aditivo já existe.

## Casos de teste

`packages/core/src/formulas/lease-readjustment.test.ts`

**Caminho feliz.** Base R$ 11.200,00, IPCA 12 competências, defasagem M−2, aniversário 01/06/2026 ⇒
`F = 1,09951965`, `V = R$ 12.314,62`, 12 publicações referenciadas, quatro passos nomeados.

**Exceções cobertas:**

1. Publicação faltante bloqueia e devolve as competências ausentes — não estima.
2. Periodicidade inferior a 12 meses é recusada (Lei 10.192/2001).
3. Publicação duplicada na mesma competência é ambiguidade e bloqueia.
4. Deflação com trava mantém o valor e registra o passo `deflation_floor`.
5. Deflação sem trava reduz o aluguel.

**Propriedades (fast-check):** monotonicidade no fator; índice todo zero devolve exatamente a base;
o produto é comutativo (a ordem das publicações não altera `F`).

## Critério de mudança de versão

- Correção de defeito que altere resultado ⇒ **major**, porque o histórico não é recalculado e os
  dois comportamentos passam a coexistir no banco.
- Passo intermediário novo, sem alterar `output` ⇒ **minor**.
- Texto de rótulo ⇒ **patch**.
