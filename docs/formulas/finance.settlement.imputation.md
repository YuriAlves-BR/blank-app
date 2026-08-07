# Imputação e purga da mora — `finance.settlement.imputation`, `lease.purge_of_default` v1.0.0

- **Implementação:** `packages/core/src/formulas/imputation.ts` · **Spec:** §5.3, §6.6 · **Base
  legal:** CC arts. 352–355; Lei 8.245/91, art. 62.

## `finance.settlement.imputation` — ordem de quitação

O recebimento parcial é alocado sobre os itens em aberto **na ordem declarada pelo contrato**,
tipicamente `multa → juros → correção → encargos → principal`.

```
para cada categoria c na ordem:
    para cada item i de c, na ordem de criação:
        alocado = min(restante, em_aberto_i)
        restante −= alocado
```

Invariantes verificadas por property-based testing (§12.2):

- a soma das alocações **nunca excede** o pagamento;
- nenhum item termina com saldo negativo;
- o arredondamento não cria nem destrói centavo no agregado.

A ordem é **explicitada no demonstrativo**: o locatário que paga parcialmente precisa saber que o
dinheiro foi para a multa antes do aluguel, porque é isso que determina o saldo que continua
vencendo juros.

## `lease.purge_of_default` — purga da mora (art. 62)

Valor necessário para **elidir a rescisão** por falta de pagamento: aluguéis vencidos, multa, juros,
correção, custas e honorários, apurados até a data-limite legal. Produz memória de cálculo completa
e alimenta o prazo monitorado.

## Casos de teste

| Caso | Esperado |
|---|---|
| Pagamento cobre só a multa | juros e principal permanecem integralmente em aberto |
| Pagamento excede o total | resto não alocado, nenhum item negativo |
| Pagamento zero | nenhuma alocação, nenhum efeito |
