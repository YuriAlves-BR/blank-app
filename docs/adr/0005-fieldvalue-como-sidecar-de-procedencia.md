# ADR-0005 — `FieldValue` como *sidecar* de procedência, e atestação em lote na migração

- **Status:** aceito (resolve as lacunas L-01 e C-03 da sessão zero)
- **Data:** 2026-08-07
- **Contexto normativo:** §4.5, §6.1 (V-10), §6.2 (guardas de transição), §7.2 (V-02), §8.5 (revisor)

## Contexto

§4.5 define `FieldValue` como "o padrão central": todo campo materialmente relevante persiste valor,
origem, confiança, citação, valor extraído original, verificação e criticidade. A especificação **não
declara**, porém, qual é a fonte de verdade quando existe também a coluna tipada da entidade
(`contract.base_rent_cents` vs. `field_value(field_key='base_rent')`).

As duas leituras possíveis são incompatíveis:

- **EAV puro** (só `FieldValue`): destrói a performance das listagens densas exigidas pela §8.5,
  impede `CHECK`/`FK` tipadas, e transforma qualquer `WHERE valor_aluguel > X` em agregação.
- **Coluna pura** (só a entidade): destrói a procedência, que é o produto.

Além disso, §4.5 regra 3 ("campo `blocking` sem verificação humana impede `vigente`, sem exceção")
torna a migração assistida da §6.1 (V-10) inviável: 3.000 contratos legados × ~8 campos `blocking`
= 24.000 verificações manuais antes que qualquer contrato migrado possa ficar vigente. V-10 existe
justamente para eliminar esse custo de troca.

## Decisão

### 1. Coluna tipada é autoritativa; `FieldValue` é sidecar obrigatório

- O valor **efetivo** vive na coluna tipada da entidade — indexável, com constraint, com FK.
- `field_value` guarda a **procedência** desse valor: `source`, `confidence`, `document_id/page/bbox`,
  `extracted_value`, `overridden`, `verified_by/at`, `locked`, `criticality`, `calculation_id`.
- Ambos são escritos **na mesma transação**. Um `CONSTRAINT TRIGGER` recusa `INSERT`/`UPDATE` de
  campo declarado material sem a linha de sidecar correspondente. Não há caminho de escrita que
  produza valor sem procedência.
- O registro de quais campos são materiais, e com que criticidade, vive em
  `field_catalog(entity, field_key, criticality, json_pointer)` — dado, não código, para satisfazer
  §7.2 ("adicionar novo tipo documental não pode exigir alteração de código do pipeline").

### 2. Regras invioláveis da §4.5, implementadas onde não podem ser burladas

| Regra §4.5 | Implementação |
|---|---|
| Extração nunca sobrescreve campo verificado | Predicado na `POLICY`/trigger de update: `verified_at IS NULL OR NEW.source <> 'extracted'` |
| Divergência `value` × `extracted_value` permanentemente visível | `extracted_value` nunca é apagado; `overridden` derivado por trigger, não pela aplicação |
| `blocking` sem verificação impede `vigente` | **Guarda de transição no agregado** (§6 exige falha em nível de agregado, não de interface), implementada como função SQL `contract_blocking_pending(contract_id)` consultada pela FSM |
| Campo derivado referencia sua `Calculation` | FK `field_value.calculation_id → calculation`, `NOT NULL` quando `source = 'derived'` |

### 3. Atestação em lote (resolve C-03)

`field_value.verification_mode ∈ { individual, batch_attested }`.

- Contrato **novo**: apenas `individual`. A regra da §4.5 vale literalmente, sem override por papel.
- Contrato **migrado**: admite `batch_attested`, que exige um registro
  `migration_attestation(batch_id, attested_by, attested_at, source_description, declaration_text,
  record_count)` — um humano nominal declara que a fonte legada é autoritativa para aquele lote.
- O princípio da §4.5 é preservado: **um humano assumiu responsabilidade**, em granularidade de lote
  em vez de campo.
- A atestação é **permanentemente visível**: chip de procedência próprio (§8.1, tracejado em
  `--slate`), distinto tanto de derivado quanto de extraído-não-verificado, e o campo permanece na
  fila de verificação individual como trabalho de fundo, sem bloquear a operação.

### 4. Faixas de autonomia (§7.2) resolvidas em dado, não em código

`autonomy_policy(criticality, min_confidence, action)` versionada com vigência:

| criticality | confiança | ação |
|---|---|---|
| `low` | ≥ 0,90 | commit automático, revisão em lote assíncrona |
| `material` | ≥ 0,97 | commit automático |
| `material` | < 0,97 | fila de revisão |
| `blocking` | qualquer | **sempre** revisão humana |

Campo extraído **sem citação localizável é rejeitado pelo pipeline** (§7.2), não gravado com
confiança baixa: `CHECK (source <> 'extracted' OR (document_id IS NOT NULL AND page IS NOT NULL AND bbox IS NOT NULL))`.

## Consequências

**Positivas.** Listagens densas continuam consultando colunas indexadas. A procedência é completa e a
guarda de bloqueio é inviolável porque vive no agregado e no banco. A migração assistida deixa de ser
autocontraditória.

**Negativas.** Duas escritas por campo material (custo de ~2× em INSERT de contrato — irrelevante no
volume) e o risco de dessincronia se alguém escrever na coluna por fora do repositório. Mitigado pelo
`CONSTRAINT TRIGGER`, que é a razão de ele existir em vez de uma validação na aplicação.

## Alternativas descartadas

- **EAV puro** — custo: reescrita de toda listagem como pivô e perda de constraints tipadas.
- **Procedência em JSONB na própria linha da entidade** — mais barato, mas impede consulta
  transversal ("todos os campos `blocking` não verificados da organização"), que é a fila de trabalho
  da tela inicial (§8.5).
- **Permitir override por papel na regra `blocking`** — descartada: é a única regra que a spec
  declara absoluta, e ela é a diferença entre V-02 e a "extração cega" do benchmark.

## Critério de reversão

Se o custo de sincronia se mostrar fonte recorrente de defeito, a migração natural é para EAV puro
**apenas nas entidades de baixo volume de leitura** (documentos, cadastros auxiliares), mantendo
sidecar em contratos e financeiro. Custo: médio, localizado.
