# ADR-0008 — Semântica cromática de procedência: `--verdigris` reservado, ação primária em `--ink`

- **Status:** aceito (contém **divergência declarada** em relação à §8.1)
- **Data:** 2026-08-07
- **Contexto normativo:** §1.2, §8.1, §8.2, §8.5, §8.7 (WCAG 2.1 AA)

## Contexto

§8.1 define a regra: *"cor codifica procedência e risco, nunca hierarquia estética"*, com a intenção
declarada de que *"o usuário aprende a ler a origem do dado perifericamente, sem legenda"*.

No mesmo bloco, `--verdigris #1F6F63` é definido como *"primária; ação, valor derivado, confirmação"*
— ou seja, simultaneamente o token de **procedência derivada** e o token de **ação primária**.

Isso derrota o próprio objetivo. Numa tela de contrato com um botão "Homologar reajuste" ao lado de
uma coluna de valores derivados, botão e números ficam cromaticamente idênticos e semanticamente não
relacionados. A leitura periférica de procedência exige que a cor tenha **um** significado.

Há também um problema de acessibilidade: `#1F6F63` sobre `--paper #FAFAF8` tem contraste de ~4,9:1 —
passa em AA para texto normal por pouco, e falha o alvo confortável para o elemento de ação mais
importante da interface.

## Decisão

### Tokens de procedência (exclusivos, nunca usados para outra função)

| Token | Hex | Significado — único |
|---|---|---|
| `--verdigris` | `#1F6F63` | Valor **derivado** por cálculo rastreável. Sempre clicável, sempre abre a fita. |
| `--brass` | `#A67C2E` | Originado de **extração, não verificado**. |
| `--slate` tracejado | `#5B6572` | **Atestado em lote** na migração (ADR-0005, C-03). |
| — sem marcação — | | Entrada **manual**. |
| `--vermilion` | `#B03A2E` | Risco: inadimplência, erro, prazo perdido. Não é procedência; é estado. |

### Ação primária

Preenchimento sólido em `--ink #12161C` com texto `--paper`. Contraste 15,8:1 — folgado em AA e AAA.
Ação destrutiva em `--vermilion`, coerente com o token de risco. Ação secundária: contorno em
`--rule`.

### Regra de uso verificada

- Um lint de CSS/tokens reprova o uso de `--verdigris` em qualquer seletor de `button`, `a[role=button]`
  ou componente de ação.
- Um teste de acessibilidade em CI (§8.7: *"contraste mínimo verificado em CI"*) verifica todos os
  pares fundo/texto dos tokens.
- Um teste de componente verifica que todo elemento pintado em `--verdigris` expõe
  `data-calculation-id` — a cor **é** o contrato de que a fita abre (ADR-0002, item 8).

## Consequências

**Positivas.** A cor volta a ter um significado por hue, que é a condição para a leitura periférica
prometida. Ação primária mais acessível. A regra "verdigris ⇒ tem `calculation_id`" vira testável.

**Negativas.** Interface visualmente mais sóbria que a descrita — botões neutros em vez de verdes.
Isso é coerente com o conceito declarado na própria §8.1 ("instrumento de registro", "não
entusiasmo"), mas é uma mudança perceptível para quem leu a spec original.

## Alternativas descartadas

- **Manter verdigris duplo e distinguir por peso/forma** (botão preenchido vs. número sublinhado) —
  funciona para o usuário atento, mas quebra exatamente a leitura *periférica*, que é o requisito.
- **Criar um quarto hue para ação** — adiciona cor a uma paleta cuja disciplina é o ponto.
- **Verdigris para ação e outro hue para derivado** — inverte o problema: derivado é o conceito
  central do produto e merece o token de identidade, não a ação genérica.

## Critério de reversão

Trivial: dois valores no arquivo de tokens. Reverter se um teste de usabilidade demonstrar que a
ação primária neutra reduz a taxa de conclusão de tarefa — hipótese que não temos evidência para
sustentar hoje.
