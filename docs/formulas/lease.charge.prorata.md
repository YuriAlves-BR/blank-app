# `lease.charge.prorata` v1.0.0

Fração do valor cheio proporcional aos dias efetivamente devidos na competência.

- **Unidade:** BRL · **escala:** 2 · **arredondamento:** política do contrato.
- **Implementação:** `packages/core/src/formulas/charge-prorata.ts` · **Spec:** §5.2 passo 8, §6.4.

## Notação

```
d = (toDate − fromDate) + 1          intervalo fechado nas duas pontas
D = 30                     se dayCountBasis = base_30
D = dias do mês(competência)  se dayCountBasis = dias_do_mes
V = round( Vcheio × min(d, D) / D , 2 , política )
```

A base de contagem é **entrada, não constante**: contratos divergem entre "dias do mês" e "base 30",
e §1.5 proíbe parâmetro normativo hardcoded. `min(d, D)` impede que um intervalo maior que o mês
produza cobrança superior ao valor cheio.

## Passos

`full_amount` → `day_fraction` (com `fromDate`, `toDate`, denominador e motivo) → `prorata`.

## Casos

Intervalo invertido lança `RangeError` em vez de devolver valor negativo.
