# Apuração de danos — `inspection.damage_assessment` v1.0.0

Sustenta o **laudo comparativo** entrada × saída (§6.8) e, por consequência, a retenção ou a
liberação da garantia na rescisão (§6.7).

- **Implementação:** `packages/core/src/formulas/inspection.ts` · **Spec:** §6.8 · **Base legal:**
  Lei 8.245/91, art. 23, III.

## Notação

Para cada item `k` que piorou entre a vistoria de entrada e a de saída:

```
desgaste_k   = min(1, meses_de_uso ÷ vida_útil_k)
residual_k   = round(reposição_k × (1 − desgaste_k), 2, política)
intensidade_k= degraus_perdidos_k ÷ amplitude_da_escala
dano_k       = round(residual_k × intensidade_k, 2, política)

total = Σ dano_k
```

A escala de condição é `ausente(0) < danificado(1) < ruim(2) < regular(3) < bom(4) < novo(5)`;
a amplitude é 5.

## Por que a dedução do desgaste natural não é opcional

O art. 23, III obriga o locatário a restituir o imóvel *"no estado em que o recebeu, salvas as
deteriorações decorrentes do seu uso normal"*. Cobrar reposição integral de pintura após três anos
cobra dele o desgaste que a lei atribui ao locador — e é a origem mais comum de contestação na
devolução da caução.

O `desgaste` **satura em 1**: item que já ultrapassou a vida útil não tem valor residual a cobrar,
por mais danificado que esteja. Uma pintura de vida útil 36 meses devolvida após 36 meses de
locação gera dano zero, ainda que esteja em estado `ruim`.

## Vida útil de referência

Default do sistema, em meses, **editável por organização** — não é parâmetro normativo:

| Categoria | Meses |
|---|---|
| pintura | 36 |
| metal (torneiras, registros) | 96 |
| piso, elétrica, hidráulica, louça | 120 |
| esquadria, bancada | 180 |
| demais itens | 60 |

## Saída

**Proposta** de responsabilização, nunca apuração homologada. Homologar é ato humano (§6.8), e a
`Calculation` referencia as duas vistorias — é assim que o locatário que contesta navega da cifra
até a foto datada do item.

## Casos de teste

| Caso | Entrada | Saída | Uso | Reposição | Esperado |
|---|---|---|---|---|---|
| Saturação | novo | ruim | 36 m / vida 36 | R$ 3.000,00 | R$ 0,00 |
| Residual relevante | bom | danificado | 36 m / vida 180 | R$ 1.800,00 | > 0 e < R$ 1.800,00 |
| Sem piora | novo | novo | — | — | item ausente do laudo |
| Item acrescentado | — | novo | — | — | classificado `item_novo`, não cobrado |

Exercitados em `apps/api/src/phases-10-12.test.ts`.
