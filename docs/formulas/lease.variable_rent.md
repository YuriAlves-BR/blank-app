# Aluguel variável — `lease.variable_rent` v1.0.0

- **Implementação:** `packages/core/src/formulas/termination.ts` · **Spec:** §5.6, V-08 ·
  **Base legal:** cláusula de aluguel percentual; Lei 8.245/91, art. 17.

```
devido_na_competência = max( mínimo_garantido , round(alíquota × faturamento, 2, política) )
a_cobrar              = max( 0 , devido_na_competência − já_cobrado )
```

A diferença é cobrada na **competência seguinte** (§5.6). `a_cobrar` nunca é negativo: faturamento
abaixo do mínimo não gera devolução — o mínimo é garantido, e já foi faturado.

O faturamento declarado é registrado em `revenue_report` com **documento comprobatório e prazo de
entrega monitorado**. Declaração sem comprovante é aceita, mas a resposta o declara explicitamente:
a apuração fica sujeita a contestação, e essa é uma informação que o gestor precisa ter antes de
cobrar, não depois.

## Casos de teste

| Faturamento | Mínimo | Alíquota | Já cobrado | A cobrar |
|---|---|---|---|---|
| R$ 500.000,00 | R$ 12.314,62 | 5% | R$ 12.314,62 | R$ 12.685,38 |
| R$ 100.000,00 | R$ 12.314,62 | 5% | R$ 12.314,62 | R$ 0,00 |
