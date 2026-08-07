# Repasse — `payout.admin_fee`, `payout.cascade`, `payout.distribution` v1.0.0

- **Implementação:** `packages/core/src/formulas/payout-cascade.ts` · **Spec:** §5.4, P-08, Aceite 4.

## `payout.admin_fee` — taxa de administração

```
base = grossRent                     se feeBase = aluguel_bruto
base = grossRent + encargos          se feeBase = bruto_com_encargos
taxa = max( round(base × p/100, 2, política) , piso )
```

A base é **entrada** porque contratos de administração divergem, e a diferença é material: sobre
R$ 12.314,62 + R$ 686,67 de encargos a 8%, `aluguel_bruto` dá R$ 985,17 e `bruto_com_encargos` dá
R$ 1.040,10. O piso contratual, quando atua, é registrado como passo próprio.

## `payout.cascade` — a cascata da §5.4

```
  aluguel bruto
+ encargos cobrados do locatário e repassáveis
− taxa de administração
− encargos adiantados pela administradora (IPTU, condomínio, seguro)
− retenções tributárias (IRRF quando aplicável)
− descontos contratuais e abatimentos
− provisões e retenções por acordo
= líquido a repassar
```

Cada linha é um passo nomeado com o total corrente, e as linhas que vieram de outra `Calculation`
(taxa de administração, IRRF) entram como **referência navegável** do tipo `calculation`. O
demonstrativo em PDF é gerado a partir destes passos, **não** de valores recalculados na renderização
— é essa a garantia de que o PDF do proprietário e a tela mostram o mesmo número.

## `payout.distribution` — rateio entre beneficiários (P-08)

```
partes = allocate(líquido, pesos)
```

Piso por truncamento e **resíduo atribuído deterministicamente**: ao beneficiário marcado com
`receives_residual`, ou, na ausência de marcação, ao de maior fração (empate → menor índice). Mais de
um beneficiário marcado é ambiguidade e é recusado pelo banco.

A fórmula verifica, em execução, que a soma das partes é exatamente o total, e a propriedade
correspondente é testada com `fast-check` sobre pesos arbitrários: **a soma dos rateios iguala o
total sob qualquer fração**, inclusive com total negativo (estorno de repasse).
