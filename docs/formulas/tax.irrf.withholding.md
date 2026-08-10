# `tax.irrf.withholding` v1.0.0

Retenção de IRRF sobre aluguel pago a pessoa física.

- **Referência normativa:** RIR/2018 art. 677 e ss.; tabela progressiva mensal vigente.
- **Implementação:** `packages/core/src/formulas/irrf.ts` · **Spec:** §5.5, §6.9, V-07.

## A tabela é ENTRADA, nunca constante de código

§1.5 é categórica: *"alíquotas, faixas de IRRF … vêm de configuração versionada ou de pergunta ao
usuário. Valor default hardcoded em regra fiscal é defeito crítico."*

A tabela chega como parâmetro, carregada de `app.configuration_set` (namespace `tax.irrf.table`) com
vigência em `daterange`, e o `configurationSetId` entra nas **referências** da `Calculation`. É isso
que permite responder, três anos depois, *qual* tabela foi aplicada àquela retenção.

A tabela semeada em desenvolvimento está marcada `is_synthetic = true` e
`requires_confirmation = true`: o sistema exige confirmação humana antes do primeiro contrato
produtivo.

## Incidência

Retém quando — e somente quando — a fonte pagadora é PJ **e** o beneficiário é PF. Beneficiário PJ
não sofre esta retenção; fonte pagadora PF também não retém. O passo `incidence` registra a decisão
por extenso, para que a ausência de retenção seja tão auditável quanto a presença.

## Notação

```
base   = max(0, bruto − deduções legais)
faixa  = primeira faixa cujo teto comporta a base (faixa aberta encerra a busca)
imposto = round(base × alíquota/100, 2, política)
retido = max(0, imposto − parcela a deduzir da faixa)
alíquota efetiva = retido / base
```

`max(0, …)` nos dois pontos garante a propriedade verificada em CI: **a retenção nunca é negativa
nem excede a base**, sob qualquer valor bruto.

## Passos

`gross` → `incidence` → `deductions` → `base` → `bracket` (com versão e vigência da tabela) →
`gross_tax` → `bracket_deduction` → `withheld` → `effective_rate`.

A alíquota efetiva é emitida porque é a primeira pergunta do proprietário ao ver o demonstrativo.

## Informe de rendimentos

Gerado a partir das retenções **efetivas** persistidas, nunca de recomputação (§5.5).
