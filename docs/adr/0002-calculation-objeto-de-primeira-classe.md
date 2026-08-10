# ADR-0002 — `Calculation` como objeto de primeira classe e catálogo de fórmulas versionado

- **Status:** aceito
- **Data:** 2026-08-07
- **Contexto normativo:** §1.7 (regra de ouro), §5.1 (V-01), §8.2 (fita de derivação), §9 (fechamento em 15 min)

## Contexto

A tese competitiva do produto (§2.3, V-01) é que *nenhum número existe sem derivação recuperável*.
Isso não é uma funcionalidade de relatório: é uma restrição sobre **como todo cálculo do sistema é
escrito**. Se um único caminho de código produzir um valor derivado sem `Calculation`, a promessa da
fita de derivação passa a ser condicional — e uma garantia condicional sobre número financeiro não
vale nada perante uma contestação.

## Decisão

1. **Catálogo de fórmulas.** Toda derivação é uma função **pura** registrada em
   `packages/core/src/formulas` sob uma `formula_key` estável e uma `formula_version` em semver.
   Registro em runtime via `FormulaRegistry`; nenhuma fórmula é invocável sem estar registrada.

2. **Assinatura obrigatória.** Uma fórmula recebe `(inputs, context)` e devolve
   `{ output, steps, references }` — jamais escreve, jamais lê I/O, jamais consulta relógio
   (o instante entra por `context.computedAt`). Isso a torna determinística e testável por
   propriedade (§12.2).

3. **Persistência.** Executar uma fórmula pelo `CalculationEngine` **sempre** persiste uma
   `calculation` com: inputs tipados, referências (`index_publication`, `contract`, `document`,
   `contract_amendment`), saída com unidade/precisão/política de arredondamento, passos intermediários
   nomeados e ordenados, `engine_version`, autor e instante.

4. **Imutabilidade.** `calculation` não admite `UPDATE` nem `DELETE` (revogado no banco). Recálculo
   legítimo cria uma nova linha com `supersedes` apontando para a anterior.

5. **Versionamento não retroage.** Alterar uma fórmula incrementa a versão e **não** recalcula
   histórico. Recálculo retroativo é um caso de uso explícito, autorizado, auditado e em lote.

6. **Chave de idempotência.** Toda `calculation` carrega `idempotency_key` determinística derivada de
   `(formula_key, formula_version, hash canônico dos inputs, escopo)`. Reprocessar não duplica.

7. **Particionamento.** `calculation` é particionada por range mensal em `computed_at` desde a
   primeira migration (L-06 da sessão zero). O caminho de escrita do fechamento usa `COPY` em lote,
   não `INSERT` por linha.

8. **Contrato com a interface.** Um número derivado renderizado sem `calculation_id` é **bug
   bloqueante**. O tipo `Derived<T>` em `packages/core` carrega o id junto do valor, e o componente
   de moeda do front recusa (em desenvolvimento, com erro visível) um valor derivado sem id.

## Consequências

**Positivas.** A fita de derivação (§8.2) é uma consulta, não uma reconstrução. O demonstrativo em
PDF e a tela leem a mesma `Calculation` (§5.4), eliminando por construção a divergência entre os dois.
Property-based testing torna-se natural, porque as fórmulas são puras.

**Negativas.** Custo de escrita: ~6 linhas de `calculation` por cobrança, ~2,2M linhas/ano no volume
alvo. Mitigado por particionamento e `COPY`. Custo cognitivo: escrever `a + b` inline é mais rápido
que declarar uma fórmula — a disciplina precisa ser sustentada por revisão e pelo lint que proíbe
aritmética monetária fora de `packages/core`.

## Alternativas descartadas

- **Registrar apenas um log textual do cálculo** (o que o benchmark faz). Descartada: texto não é
  navegável até a fonte, não é recomputável, e não sustenta o simulador (V-05), que reexecuta as
  mesmas fórmulas em memória.
- **Recomputar sob demanda ao abrir a fita.** Descartada: a fórmula pode ter mudado de versão desde a
  emissão; recomputar exibiria um número diferente do cobrado — precisamente a falha que o produto
  vende como resolvida.
- **Event sourcing do domínio inteiro.** Resolveria a auditabilidade, a um custo de complexidade
  desproporcional ao problema. `Calculation` entrega a rastreabilidade onde ela importa (números)
  sem impor o modelo ao domínio inteiro.

## Critério de reversão

Não há reversão parcial: remover `Calculation` remove a tese do produto. Se o custo de escrita se
mostrar proibitivo em medição de carga (§12.6), a mitigação é *degradar a granularidade* — agrupar
passos em menos linhas — nunca abandonar a persistência.
