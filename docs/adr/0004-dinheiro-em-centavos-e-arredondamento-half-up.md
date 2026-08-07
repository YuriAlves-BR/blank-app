# ADR-0004 — Dinheiro em centavos inteiros e arredondamento `HALF_UP` por padrão

- **Status:** aceito (contém **divergência declarada** em relação à §3.3.1)
- **Data:** 2026-08-07
- **Contexto normativo:** §1.2 (discordar quando for o caso), §3.3.1, §5.2, §12.2

## Contexto

§3.3.1 determina `numeric(18,2)` no banco, inteiro em centavos na aplicação, percentuais em
`numeric(9,6)`, e **arredondamento half-even por padrão**, com a política declarada por motor.

As duas primeiras determinações são corretas e adotadas sem ressalva. A terceira é analisada abaixo.

## Decisão

### 1. Representação (sem divergência)

- Banco: `numeric(18,2)` para moeda, `numeric(9,6)` para percentual, `numeric(18,8)` para fatores
  acumulados de índice.
- Aplicação: **`bigint` de centavos** encapsulado no *value object* `Money`. Ponto flutuante em
  moeda é rejeitado por lint e pelo tipo — `Money` não aceita `number` fracionário no construtor.
- Aritmética de fator e percentual usa decimal de precisão arbitrária (`decimal.js`, 28 dígitos
  significativos), nunca `number`.
- **Sem arredondamento intermediário** (L-02 da sessão zero): o fator acumulado é o produto exato dos
  N fatores; o arredondamento monetário ocorre **uma única vez**, na conversão final para centavos.
  O passo intermediário da `Calculation` grava tanto o valor exato quanto o exibido.

### 2. Política de arredondamento (divergência)

**Default para resultado monetário devido por/para uma contraparte: `HALF_UP`.**
**Default para agregação estatística sem contraparte (métricas de portfólio): `HALF_EVEN`.**
Em ambos os casos a política continua **declarada explicitamente em cada fórmula** e persistida em
`calculation.output.rounding` — este ponto da §3.3.1 é mantido integralmente.

Justificativa da divergência:

O produto existe para que o número seja defensável perante o locatário (§8.2: *"responde à
contestação que o mercado hoje resolve refazendo a planilha"*). Quem contesta refaz a conta na
calculadora, no Excel ou na planilha do contador — todos `HALF_UP`. Half-even diverge desses em ~50%
dos casos de empate exato, produzindo diferença de R$ 0,01 que a fita de derivação teria de explicar
com uma justificativa contábil que a contraparte não aceita como natural. O ganho do half-even —
eliminar viés sistemático de arredondamento em somas grandes — é irrelevante aqui, porque o
arredondamento ocorre uma vez por título e o viés agregado é de ordem de centavos por milhar de
títulos, contra o custo recorrente de disputa.

Em métricas de portfólio (vacância, NOI, cap rate), onde não há contraparte e há somatório de muitos
termos, half-even é o default correto e é mantido.

### 3. Propriedades verificadas (§12.2)

Testadas com `fast-check` sobre entradas arbitrárias:

- `soma dos rateios == total` para qualquer conjunto de frações que some 1 (resíduo de arredondamento
  atribuído deterministicamente ao beneficiário de maior fração, §5.4);
- reajuste é **monotônico** no fator: `F1 ≤ F2 ⇒ valor(F1) ≤ valor(F2)`;
- imputação de pagamento **nunca produz saldo negativo** e nunca cria valor;
- arredondamento **não cria nem destrói centavo no agregado** (soma das partes arredondadas iguala o
  total arredondado, sob a regra de resíduo);
- `Money` é fechado sob soma/subtração e a soma é associativa e comutativa.

## Consequências

**Positivas.** Impossível representar R$ 0,1 + R$ 0,2 ≠ R$ 0,3. O número do sistema coincide com o
número da calculadora da contraparte no caso de empate.

**Negativas.** `bigint` exige serialização explícita em JSON (o transporte usa string de centavos,
nunca `number`) e a divergência em relação à §3.3.1 precisa ser conhecida por quem ler a spec
original — registrada em `CLAUDE.md`.

## Alternativas descartadas

- **`number` com `toFixed`** — defeito crítico por definição da própria spec.
- **`decimal.js` também para moeda** — funciona, mas permite acidentalmente persistir 3+ casas e
  torna a igualdade estrutural mais frágil que `bigint`. Decimal fica restrito a fatores e percentuais.
- **Manter half-even como default único** — descartada pelo motivo acima. Custo de manter:
  uma classe recorrente de contestação de centavo, sem ganho compensatório.

## Critério de reversão

Trocar o default para half-even se um parecer contábil do cliente exigir. Custo: **baixo** — é uma
constante por fórmula, e §5.1 proíbe recálculo automático de histórico, então a troca é prospectiva
por construção.
