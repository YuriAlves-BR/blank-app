# Rescisão — `lease.termination.penalty` e `lease.termination.balance` v1.0.0

- **Implementação:** `packages/core/src/formulas/termination.ts` · **Spec:** §6.7 · **Base legal:**
  Lei 8.245/91, arts. 4º, 22, 23 e 38; CC art. 413.

## `lease.termination.penalty` — multa proporcional

```
prazo_total     = (fim − início) + 1                     [dias, inclusivo]
remanescente    = (fim − rescisão) ≤ 0 ? 0
                                       : min(prazo_total, (fim − rescisão) + 1)
multa_integral  = round(aluguel × meses_de_multa, 2, política)
multa           = proporcional ? round(multa_integral × remanescente/prazo_total, 2, política)
                               : multa_integral
```

**Encerrar no último dia — ou depois — é término natural do prazo, não devolução antecipada.**
O art. 4º incide sobre a devolução antecipada; sem esse corte, o modelo de dias inclusivos deixaria
um dia residual de multa num contrato integralmente cumprido.

`proportional = false` existe apenas para representar contratos que pactuaram multa integral em
hipótese **não abrangida** pelo artigo. Quando o prazo é determinado, a proporcionalidade é regra
legal, não opção comercial.

## `lease.termination.balance` — apuração consolidada

```
saldo = multa + débitos_em_aberto + danos + concessionárias
        − garantia_executada − créditos_do_locatário
```

Sinal do saldo decide o documento produzido: **positivo** ⇒ saldo devedor; **zero ou negativo** ⇒
termo de quitação. A `Calculation` da multa entra por referência, não recomputada.

## Guarda de encerramento

`em_rescisao → encerrado` exige o checklist da §6.2 integralmente cumprido — vistoria de saída,
apuração de danos fechada, multa homologada, garantia liberada ou executada e concessionárias
transferidas. A guarda é a função `app.termination_checklist_pending`, consultada pelo agregado.

## Casos de teste

| Caso | Esperado |
|---|---|
| Rescisão no último dia de vigência | multa = 0 |
| Rescisão após o fim | multa = 0 |
| 28 de 60 meses remanescentes, 3 aluguéis | 0 < multa < 3 aluguéis |
| Garantia superior ao devido | saldo ≤ 0 ⇒ quitação |
