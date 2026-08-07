# Catálogo de fórmulas

> §5.1: *"O catálogo de fórmulas é documentado em `docs/formulas/` com notação matemática,
> referência normativa e casos de teste."*

Toda derivação do sistema — sem exceção — é produzida por uma função pura registrada aqui e
persiste um objeto `Calculation` (ADR-0002). Um número derivado que apareça na interface sem
`calculation_id` é **bug bloqueante**, não um detalhe de apresentação.

## Contrato de uma fórmula

```ts
compute(inputs: I, ctx: FormulaContext): {
  output:     { value: Decimal; unit; scale; rounding; money? }
  steps:      Step[]        // passos nomeados e ordenados, exibidos pela fita (§8.2)
  references: Reference[]   // elos navegáveis até publicação, cláusula, documento
}
```

Restrições verificadas:

- **Pura.** Não escreve, não lê I/O, não consulta relógio — o instante entra por `ctx.computedAt`.
  É o que a torna testável por propriedade (§12.2) e reexecutável em memória pelo simulador (§7.6).
- **Versionada em semver.** Alterar uma fórmula incrementa a versão e **não** recalcula histórico
  (§5.1). Recálculo retroativo é operação explícita, autorizada e auditada.
- **Registrada.** `FormulaRegistry` rejeita fórmula não registrada, e `app.calculation` tem FK para
  `app.formula` — a rejeição é do banco, não só da aplicação.
- **Precisão.** Fatores e percentuais em decimal de 28 dígitos significativos, **sem arredondamento
  intermediário**; o arredondamento monetário ocorre uma única vez, no fim (L-02 da sessão zero).
- **Arredondamento declarado.** Default `half_up` para valor devido a contraparte, `half_even` para
  agregação estatística. Justificativa e divergência em relação à §3.3.1: ADR-0004.

## Fórmulas registradas

| Chave | Versão | Unidade | Referência normativa | Doc |
|---|---|---|---|---|
| `lease.readjustment.accumulated_index` | 2.1.0 | BRL | Lei 8.245/91 art. 17-18; Lei 10.192/2001 art. 28 | [↗](lease.readjustment.accumulated_index.md) |
| `lease.charge.prorata` | 1.0.0 | BRL | — | [↗](lease.charge.prorata.md) |
| `lease.late.penalty` | 1.0.0 | BRL | Lei 8.245/91 art. 17; CC art. 408 | [↗](lease.late.md) |
| `lease.late.interest` | 1.0.0 | BRL | CC art. 406 | [↗](lease.late.md) |
| `lease.late.correction` | 1.0.0 | BRL | cláusula contratual | [↗](lease.late.md) |
| `payout.admin_fee` | 1.0.0 | BRL | contrato de administração | [↗](payout.md) |
| `payout.cascade` | 1.0.0 | BRL | §5.4 | [↗](payout.md) |
| `payout.distribution` | 1.0.0 | BRL | §5.4, P-08 | [↗](payout.md) |
| `tax.irrf.withholding` | 1.0.0 | BRL | RIR/2018 art. 677 e ss. | [↗](tax.irrf.withholding.md) |

## Propriedades verificadas em CI (§12.2)

Sobre entradas arbitrárias geradas por `fast-check`:

1. A soma dos rateios iguala o total sob **qualquer** conjunto de frações.
2. O reajuste é monotônico no fator.
3. A imputação de pagamento nunca produz saldo negativo.
4. O arredondamento não cria nem destrói centavo no agregado.
5. `Money` é fechado sob soma/subtração; a soma é associativa e comutativa.
6. Fator de índice todo zero devolve exatamente a base.
7. A ordem das publicações não altera o fator acumulado.
8. A retenção de IRRF nunca é negativa nem excede a base.
9. Os juros de mora crescem monotonicamente com os dias de atraso.
