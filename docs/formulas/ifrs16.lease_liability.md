# IFRS 16 — `ifrs16.lease_liability` v1.0.0

Posição de **locatário** da organização (contratos `head_lease`).

- **Implementação:** `packages/core/src/formulas/ifrs16.ts` · **Spec:** §5.7, V-09 · **Base
  normativa:** CPC 06 (R2) / IFRS 16.

## Taxa mensal equivalente

```
i_mensal = (1 + i_anual)^(1/12) − 1
```

**Não** `i_anual ÷ 12`. A divisão simples subestima o desconto e, portanto, superestima o passivo
reconhecido — um erro que atravessa todo o cronograma e reaparece em cada exercício.

## Passivo e ativo de direito de uso

```
PV = Σ_{t=0}^{n−1}  pagamento ÷ (1 + i_mensal)^e(t),
       e(t) = t     se antecipado
       e(t) = t + 1 se postecipado

passivo_inicial = round(PV, 0 centavos)
ativo_direito_de_uso = passivo_inicial + custos_diretos_iniciais
```

## Cronograma

Por período, com pagamento antecipado o pagamento ocorre **antes** de incidir juros:

```
base_juros = antecipado ? saldo_abertura − pagamento : saldo_abertura
juros      = round(base_juros × i_mensal, 2, política)
saldo_fim  = antecipado ? base_juros + juros
                        : saldo_abertura + juros − pagamento
```

A amortização do direito de uso é **linear** pelo prazo, distribuída por `Money.allocate` para que
a soma das parcelas iguale o ativo ao centavo. A última competência **zera** passivo e ativo,
absorvendo o resíduo de arredondamento — um cronograma que termina em R$ 0,03 é um cronograma que
a contabilidade rejeita.

## Remensuração

Reajuste de índice, modificação de escopo e revisão de prazo produzem uma **mensuração nova** com
`supersedes` apontando para a anterior. A anterior permanece consultável: a contabilidade precisa
reconstituir o que foi reconhecido em cada exercício, e um `UPDATE` apagaria essa história.

## Casos de teste

36 meses, R$ 10.000,00/mês antecipado, 12% a.a.:

| Verificação | Esperado |
|---|---|
| `i_mensal` | entre 0,0094 e 0,0096 (≈ 0,9489%) |
| Passivo inicial | < R$ 360.000,00 nominal, > R$ 300.000,00 |
| Linhas do cronograma | 36 |
| Saldo na última competência | R$ 0,00 |
| Juros | decrescentes ao longo do cronograma |
