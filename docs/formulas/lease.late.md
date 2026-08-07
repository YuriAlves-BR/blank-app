# Encargos de mora — `lease.late.penalty`, `lease.late.interest`, `lease.late.correction` v1.0.0

Três fórmulas **separadas**, deliberadamente.

§5.3: *"Cada componente com `Calculation` própria — o locatário que contesta recebe a decomposição,
não o total."* Um cálculo agregado devolveria exatamente o número que está sendo contestado.

- **Implementação:** `packages/core/src/formulas/late-charges.ts` · **Spec:** §5.3, §6.6.

## `lease.late.penalty` — multa

Referência: Lei 8.245/91 art. 17; cláusula penal moratória (CC art. 408).

```
atraso = settlementDate − dueDate
M = (atraso > carência) ? round(P × p/100, 2, política) : 0
```

Incidência **única**. Dentro da carência não há multa.

## `lease.late.interest` — juros de mora pro rata die

Referência: CC art. 406; cláusula contratual.

```
d = max(0, (settlementDate − dueDate) − carência)
D = 30 (base_30) ou dias do mês de referência
taxa_diária = (j/100) / D
J = round( P × taxa_diária × d , 2 , política )
```

A base `D` é **entrada**: contratos divergem entre base 30 e dias do mês.

## `lease.late.correction` — correção monetária

```
F = ∏ (1 + iₜ/100)   sobre as competências entre vencimento e liquidação
C = round(P × F, 2, política) − P
```

Publicação faltante **bloqueia** (`CalculationBlockedError`), pela mesma razão do motor de reajuste:
corrigir por índice estimado é inventar dívida.

## Ordem de imputação

Configurável por contrato (`lease_terms.imputation_order`, default
`multa → juros → correção → encargos → principal`) e **explicitada no demonstrativo**. A imputação é
verificada por propriedade: nunca produz saldo negativo e nunca cria valor.

## Casos

`packages/core/src/formulas/payout-irrf.test.ts` — multa 10% sobre R$ 12.314,62 com 25 dias de
atraso ⇒ R$ 1.231,46; juros 1% a.m. base 30 sobre os mesmos 25 dias ⇒ R$ 102,62. Dentro da carência,
ambos zero. Propriedade: juros monotônicos nos dias de atraso.
