# Sessão Zero — Leitura crítica, decisões e arquitetura

> Produzido conforme §1.1 da especificação (`CLAUDE.md`). Este documento é pré-requisito de
> qualquer codificação. As decisões da Seção 15 estão adotadas como **defaults de registro**
> reversíveis, cada uma com custo de reversão declarado, para que a Fase 0 não fique bloqueada.
> Qualquer default pode ser revertido pelo usuário; o custo está quantificado em cada item.

---

## Parte A — Leitura crítica da especificação

A especificação é internamente coerente em quase toda a sua extensão e o modelo de domínio é
sólido. Os pontos abaixo são os que **quebram, se implementados literalmente**, ou que estão
subespecificados a ponto de duas implementações razoáveis divergirem de forma incompatível.
Cada item traz a resolução adotada.

### A.1 Contradições

---

**C-01 · `Prisma ou Drizzle` (§3.1) é incompatível com as invariantes da §3.3 se a escolha for Prisma.**

As invariantes de §3.3 e §4.3 dependem de recursos que o schema declarativo do Prisma não expressa:
`daterange` com `EXCLUDE USING gist`, políticas RLS, triggers de auditoria, constraints de soma de
fração ideal, particionamento declarativo. Todos cairiam em `migration.sql` manual — que o
*diffing* do próprio Prisma passa a considerar *drift* e tenta reverter a cada `migrate dev`.

> **Resolução.** Migrations em **SQL puro versionado** (`db/migrations/NNNN_*.{up,down}.sql`),
> com **Drizzle** apenas como camada de tipos e query builder sobre o schema já existente.
> O banco é a fonte de verdade do schema, não o ORM. ADR-0001.
> *Custo de reverter para Prisma:* alto após a Fase 4 (perda das constraints de exclusão e RLS
> declarativa); baixo agora.

---

**C-02 · `half-even por padrão` (§3.3.1) contradiz a prática contratual brasileira e o próprio objetivo do produto.**

A especificação existe para que o número do sistema seja **defensável perante o locatário**.
O locatário, o contador e o síndico refazem a conta na calculadora e no Excel — ambos arredondam
`HALF_UP` (arredondamento comercial, o mesmo da NBR 5891 para fins comerciais e o implícito em
praticamente toda cláusula de reajuste). Adotar half-even como default garante divergência de
R$ 0,01 em ~50% dos casos de empate contra a conta do contraparte — exatamente a contestação que a
fita de derivação deveria eliminar.

> **Discordância declarada (§1.2).** Default de arredondamento monetário = **`HALF_UP`**.
> `HALF_EVEN` permanece disponível e é o default apenas em contextos estatísticos/agregação
> (métricas de portfólio), onde o viés sistemático do half-up importa e não há contraparte.
> A política continua **declarada explicitamente por fórmula** (§3.3.1 mantida nesse ponto) e
> gravada em `calculation.output.rounding`.
> *Custo da alternativa:* manter half-even custa uma classe recorrente de disputa de centavo sem
> ganho contábil, pois o volume por competência já elimina o viés na prática.
> *Custo de reversão:* baixo — é uma constante de configuração por fórmula; cálculos históricos
> não são recalculados (§5.1), então a troca é prospectiva. ADR-0004.

---

**C-03 · §4.5 regra 3 (`blocking` sem verificação impede `vigente`, sem exceção) torna a §6.1 (migração assistida, V-10) impossível.**

Migrar 3.000 contratos legados exigiria verificação humana campo a campo de todos os campos
`blocking` de todos eles antes que qualquer contrato pudesse ficar vigente. Isso é o mesmo custo de
troca de sistema que V-10 existe para eliminar. As duas regras, literais, se anulam.

> **Resolução.** Introduzir `field_value.verification_mode ∈ {individual, batch_attested}`.
> A migração permite **atestação em lote**: o operador declara, com registro assinado e nominal,
> que a fonte legada (planilha/contrato PDF do sistema anterior) é autoritativa para um lote
> identificado. O princípio da §4.5 é preservado — *um humano assumiu a responsabilidade* — mas em
> granularidade de lote. A atestação é permanentemente visível na interface (chip distinto, nem
> `--brass` nem ausência de marcação) e o campo continua marcado como não verificado
> individualmente para efeito de fila de trabalho. Contrato **novo** (não migrado) mantém a regra
> literal: verificação individual, sem override por papel.
> ADR-0005. *Custo de reversão:* baixo (é um enum e uma guarda).

---

**C-04 · `inadimplente` como estado do contrato (§6.2) conflita com os demais estados.**

Um contrato pode estar simultaneamente `em_reajuste` e inadimplente; pode estar `em_renovacao` e
inadimplente. Modelar inadimplência como nó da FSM força estados-produto ou perda de informação, e
faz o estado do contrato depender de um `SELECT` sobre o *aging* de recebíveis — que muda sozinho à
meia-noite, sem transição emitida por ninguém.

> **Discordância declarada.** `inadimplente` sai da FSM e vira **atributo derivado** do agregado
> financeiro (`contract.delinquency_status`, materializado pela camada semântica com
> `calculation_id`). A FSM mantém apenas transições provocadas por ato: `em_cobranca_judicial`
> permanece estado, porque decorre de uma decisão registrada, não de uma data.
> FSM resultante em A.4. *Custo de reversão:* médio após a Fase 6 (relatórios e monitores passam a
> ler o atributo); baixo agora.

---

**C-05 · Soma de frações ideais = 1 (§4.3) é falsa sob usufruto e nua-propriedade, que a própria linha exige suportar.**

Usufrutuário e nu-proprietário detêm posições sobre o *mesmo* 100% do bem, com naturezas distintas.
Somá-los dá 2, não 1.

> **Resolução.** `ownership.nature ∈ {plena, nua, usufruto, fiduciaria}` e a invariante de soma = 1
> passa a valer **por natureza, por imóvel, por instante**, com a regra adicional de que
> `plena` é mutuamente exclusiva com `nua`/`usufruto` no mesmo recorte. Implementado como
> `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` (não é expressável em `CHECK`) somado a
> `EXCLUDE USING gist` contra sobreposição de vigência do mesmo titular na mesma natureza.
> Verificado em migration. *Custo de reversão:* baixo.

---

**C-06 · §8.1 usa `--verdigris` para duas semânticas incompatíveis, quebrando a própria regra que enuncia.**

O token é definido como *"primária; ação, valor derivado, confirmação"*, logo abaixo da regra
*"cor codifica procedência e risco, nunca hierarquia estética"*. Um botão primário e um número
derivado ficam cromaticamente idênticos e semanticamente não relacionados. O usuário não consegue
"ler a origem do dado perifericamente" (objetivo declarado) se a mesma cor também significa
"clique aqui".

> **Discordância declarada.** `--verdigris` fica **exclusivamente** para procedência derivada.
> Ação primária usa preenchimento em `--ink` (neutro de alto contraste) — melhor em WCAG
> (contraste 15.8:1 contra `--paper`, contra 4.9:1 do verdigris) e sem colisão semântica.
> Os três chips de procedência ficam: `--verdigris` derivado · `--brass` extraído não verificado ·
> `--slate` tracejado atestado em lote (C-03) · sem marcação = manual.
> *Custo de reversão:* trivial (dois tokens em CSS).

---

**C-07 · §5.2.1 fixa "doze publicações" mas §5.2 recebe `periodicidade` como entrada.**

Periodicidade inferior a 12 meses é vedada (Lei 10.192/2001, art. 28), mas **superior** é lícita e
existe em carteira (24 meses em contratos comerciais longos). A janela de acumulação deve ser
`N = periodicidade_meses`, não a constante 12.

> **Resolução.** Fórmula generalizada para `N`; validação recusa `N < 12`. A fita continua
> exibindo "N publicações". Implementado e testado.

---

**C-08 · LGPD art. 18 IX (eliminação) × §3.3.6 (soft delete com integridade) × §10 (auditoria append-only, 5 anos).**

As três regras, literais, são mutuamente inexequíveis: o titular pede eliminação, o registro
financeiro liquidado não pode ser apagado nem logicamente, e a trilha não é deletável por
nenhum papel.

> **Resolução.** Eliminação é implementada como **pseudonimização irreversível dos atributos
> identificantes** da `Party` (nome, documento, contatos, endereço → *tombstone* com hash salgado
> retido para deduplicação), preservando as chaves e os valores financeiros sob a base legal de
> cumprimento de obrigação legal/regulatória e exercício regular de direitos (LGPD art. 7º II e VI,
> art. 16 I e III). A trilha de auditoria registra o ato de pseudonimização; o conteúdo histórico
> de PII **na trilha** é redigido pelo mesmo procedimento, que é a única escrita permitida sobre a
> tabela append-only e exige dupla autorização. Documentado no inventário de tratamento.
> Reservado à Fase 13, mas o campo `party.pseudonymized_at` e o formato do tombstone entram no
> schema desde já para não exigir migração destrutiva depois.

---

**C-09 · pgvector indisponível no ambiente de execução.**

§3.1 prevê `pgvector` (`halfvec` + HNSW) para a busca semântica de cláusulas (§7.3). A extensão
não está disponível no PostgreSQL deste ambiente.

> **Resolução.** A busca de cláusulas usa `to_tsvector('portuguese')` com índice GIN e similaridade
> por trigrama (`gin_trgm_ops`) — o que já entrega a busca por cláusula com filtro estrutural
> exigida pela §7.3, e entrega a **detecção de atipicidade**, que é o requisito de valor real ali.
> O que fica de fora é a busca por paráfrase, onde o embedding ganha do léxico.
>
> `document_clause` está estruturada para receber a coluna de embedding por `ALTER TABLE` quando a
> extensão existir: nenhum dado precisa ser reescrito, e a migração é aditiva. A decisão é
> **reversível a custo de uma migration**, o que é o critério para não bloquear a entrega por causa
> dela.

---

**C-10 · `app_rw` sem `DELETE` × processos que precisam ser reexecutáveis.**

§3.3.6 e a política de grants dão a `app_rw` apenas `SELECT`, `INSERT` e `UPDATE`. Dois processos,
porém, são legitimamente reexecutáveis e produziriam linhas obsoletas: a validação prévia da DIMOB
(§6.9) e a reconciliação da migração assistida (§6.1.5).

> **Resolução.** Versionamento por **geração** em vez de `DELETE` (migration 0020). Cada reexecução
> incrementa um contador e grava linhas novas; a leitura filtra pela geração corrente e as
> anteriores permanecem consultáveis.
>
> Não é apenas conformidade com o grant. Na DIMOB, a validação anterior tem valor probatório
> próprio — *"em 12/03 validamos o exercício e havia três inconsistências"* é um fato que a Receita
> pode perguntar, e que um `DELETE` teria apagado. Na migração, é o que permite mostrar ao operador
> que a segunda passada de fato reduziu a fila, em vez de um número que muda sem explicação.

---

### A.2 Lacunas — subespecificações que fariam duas implementações divergirem

**L-01 · `FieldValue` não declara quem é a fonte de verdade.** Se existem `contract.base_rent_cents`
*e* uma linha `field_value(field_key='base_rent')`, qual prevalece? EAV puro (só `FieldValue`)
destrói performance de listagem e impede constraint tipada; coluna pura destrói a procedência.
→ **Adotado:** a coluna tipada é autoritativa; `FieldValue` é **sidecar de procedência**
obrigatório, escrito na mesma transação. Um trigger recusa `INSERT/UPDATE` de campo material sem a
linha correspondente. A guarda de transição para `vigente` consulta o sidecar. ADR-0005.

**L-02 · Precisão intermediária e ponto de arredondamento do reajuste não declarados.**
`F = Π(1 + i/100)` sobre 12 fatores em `numeric(9,6)` diverge conforme se arredonde por passo ou só
no fim. → **Adotado:** produto acumulado em decimal de precisão arbitrária (28 dígitos
significativos), **sem arredondamento intermediário**; `F` persistido truncado a 8 casas apenas para
exibição; o valor monetário é arredondado **uma única vez**, no fim, conforme a política do contrato.
Passos intermediários da `Calculation` gravam o valor de plena precisão *e* o exibido.

**L-03 · Publicação de índice revisada (`supersedes`, §4.7) após reajuste aplicado — não se diz o que fazer.**
→ **Adotado:** nenhum recálculo automático (coerente com §5.1). Um monitor
`indice_revisado_pos_aplicacao` abre pendência com o delta e a minuta de comunicação. Decisão é
humana e explícita.

**L-04 · RLS + pool de conexões.** `SET app.current_organization` sem `LOCAL` vaza entre requisições
no pool; `pgbouncer` em modo transaction descarta `SET` não-`LOCAL`. → **Adotado como invariante
testada:** todo acesso ocorre dentro de transação, com `SET LOCAL app.organization_id` /
`app.user_id` / `app.role` aplicados pelo adaptador antes de qualquer query. Teste de segurança
(§12.7) verifica vazamento entre requisições no mesmo socket.

**L-05 · Numeração de documentos.** Recibo, demonstrativo e nosso-número exigem sequência **sem
buracos por `LegalEntity`**; `SEQUENCE` do Postgres produz buracos em rollback. → **Adotado:**
tabela `document_sequence` com `SELECT ... FOR UPDATE` por (legal_entity, série). Serializa
emissão, o que é aceitável no volume alvo.

**L-06 · Volume de `Calculation`.** §9 pede fechamento de 30.000 contratos em 15 min, e §5.1 exige
uma `Calculation` por número derivado — ~6 por cobrança ⇒ ~180 mil linhas/competência,
~2,2 milhões/ano, com JSONB. → **Adotado:** `calculation` **particionada por range em
`computed_at` (mensal)** desde a primeira migration, e caminho de escrita em lote via `COPY`
(não `INSERT` linha a linha pelo ORM) no motor de fechamento. Sem isso o alvo de 15 min não é
atingível e a fita degrada em ~18 meses.

**L-07 · Totalizadores de rodapé (§8.5) sobre 500k movimentações** exigem agregação do conjunto
filtrado inteiro a cada mudança de filtro, o que não cabe no LCP < 2,0s da §8.7 na mesma requisição.
→ **Adotado:** totais são requisição separada, *debounced*, com estado de carregamento próprio;
a tabela renderiza antes dos totais.

**L-08 · Competência × fuso.** `date` de competência e `timestamptz` de caixa divergem na virada do
mês em `America/Sao_Paulo` (um pagamento às 21h de 31/07 é 01/08 em UTC). → **Adotado:** toda
conversão data-de-negócio ↔ instante usa explicitamente `America/Sao_Paulo`; função SQL
`business_date(timestamptz)` centraliza a regra; proibido `::date` direto sobre `timestamptz`
(verificado por lint de migration).

**L-09 · Concorrência no fechamento.** Dois operadores gerando a mesma competência não é tratado.
→ **Adotado:** *advisory lock* por `(organization_id, legal_entity_id, competencia)` no job de
fechamento, mais chave de idempotência determinística (§3.3.4).

**L-10 · §15.10 é internamente inconsistente com §7.4.** A alternativa sugerida ("externo apenas
para copiloto sobre dado agregado") não se sustenta: o copiloto responde *"inadimplência por
beneficiário"* (Aceite 7), cujas linhas contêm nome e CPF. Ou o copiloto é local, ou há redação de
PII antes do envio, ou a base legal cobre o envio. → Ver Decisão 10 na Parte B.

**L-11 · Regime de competência × caixa.** §4.6 pede os dois campos, mas não diz qual dirige o DRE
gerencial e qual dirige a apuração fiscal. → **Adotado:** DRE gerencial por **competência**;
apuração de IRRF e DIMOB por **caixa** (é o fato gerador da retenção); ambos derivados das mesmas
`LedgerEntry`, jamais de tabelas separadas.

**L-12 · Retenção de documento × `Calculation` que o referencia.** Se o documento fonte é eliminado
pela política de retenção (§15.15), a fita perde o elo final. → **Adotado:** documento referenciado
por `Calculation` de lançamento liquidado entra em retenção estendida até a prescrição do crédito;
a política de retenção verifica esse vínculo antes de expurgar.

---

### A.3 Diagrama de arquitetura

```mermaid
flowchart TB
  subgraph edge["Borda"]
    WEB["apps/web · Next.js App Router<br/>gestão · portais · fita de derivação"]
    CLI["API pública versionada<br/>+ webhooks de saída"]
  end

  subgraph api["apps/api · NestJS · hexagonal"]
    direction TB
    HTTP["Adaptadores de entrada<br/>HTTP · fila · cron"]
    subgraph domain["Domínio (puro, sem I/O)"]
      D1["contracts · FSM e guardas"]
      D2["finance · razão, cascata, imputação"]
      D3["indices · motor de reajuste"]
      D4["assets · parties · ownership"]
      CALC["catálogo de fórmulas<br/>+ Calculation"]
    end
    PORTS["Portas<br/>IPaymentProvider · ISignatureProvider<br/>IIndexProvider · IStatementParser<br/>IFiscalProvider · ILLMProvider"]
  end

  subgraph py["svc-documents · Python 3.12 · FastAPI"]
    DOC["Docling + PaddleOCR<br/>parsing estrutural"]
    EXT["extração por schema tipado<br/>citação página+bbox"]
  end

  subgraph work["Workers"]
    BULL["BullMQ (TS)<br/>fechamento · conciliação · monitores"]
    CEL["Celery (Py)<br/>ingestão documental"]
  end

  subgraph data["Dados"]
    PG[("PostgreSQL 16<br/>RLS · daterange · particionamento<br/>pgvector halfvec+HNSW")]
    S3[("S3 · versionado<br/>Object Lock em assinados")]
    REDIS[("Redis · filas e locks")]
  end

  subgraph ext["Externos (sempre atrás de porta)"]
    BANK["Banco · CNAB · Pix · Open Finance"]
    SIGN["Assinatura eletrônica"]
    IDX["BCB/SGS · IBGE/SIDRA"]
    LLM["Provedor LLM"]
    NFSE["NFS-e municipal"]
  end

  WEB --> HTTP
  CLI --> HTTP
  HTTP --> domain
  domain --> CALC
  domain --> PORTS
  PORTS --> BANK & SIGN & IDX & LLM & NFSE
  HTTP --> py
  py --> S3
  py --> PG
  domain --> PG
  domain -->|outbox| REDIS
  REDIS --> BULL & CEL
  BULL --> domain
  CEL --> py

  SEM["camada semântica<br/>views curadas · read-only role"]
  PG --> SEM
  SEM --> COP["copiloto · SQL exposto"]
  COP --> WEB
```

**Fronteiras não negociáveis.** O domínio não importa nada de infraestrutura. A conexão do copiloto
é um *role* de banco distinto, com `GRANT` apenas sobre as views curadas — a restrição é do
PostgreSQL, não do prompt (§7.4). A indisponibilidade de `ILLMProvider` não bloqueia nenhum caso de
uso central (§7.1, degradação graciosa) — verificado por teste que sobe a stack com o provider
`fake` em modo "sempre falha".

### A.4 Diagrama entidade-relacionamento (núcleo)

```mermaid
erDiagram
  ORGANIZATION ||--o{ LEGAL_ENTITY : "possui"
  ORGANIZATION ||--o{ APP_USER : "possui"
  ORGANIZATION ||--o{ PARTY : "possui"
  ORGANIZATION ||--o{ PROPERTY : "possui"

  PARTY ||--o{ PARTY_ROLE : "acumula"
  PARTY ||--o{ RELATIONSHIP : "origem"
  PARTY ||--o{ OWNERSHIP : "titular"
  PARTY ||--o{ CONTRACT_PARTY : "figura em"
  PARTY ||--o{ CONTRACT_BENEFICIARY : "recebe"

  PROPERTY ||--o{ PROPERTY_UNIT : "subdivide"
  PROPERTY ||--o{ OWNERSHIP : "titulada por"
  PROPERTY ||--o{ UTILITY : "concessionárias"
  PROPERTY ||--o{ VALUATION : "avaliações"
  PROPERTY ||--o{ RECURRING_CHARGE : "encargos"
  PROPERTY ||--o{ PROPERTY_MEASUREMENT : "dimensões"

  PROPERTY_UNIT ||--o{ CONTRACT : "objeto de"
  LEGAL_ENTITY ||--o{ CONTRACT : "titular"

  CONTRACT ||--o{ CONTRACT_PARTY : "partes"
  CONTRACT ||--o{ CONTRACT_BENEFICIARY : "beneficiários"
  CONTRACT ||--o{ CONTRACT_AMENDMENT : "aditivos"
  CONTRACT ||--o{ GUARANTEE : "garantias"
  CONTRACT ||--o{ FIELD_VALUE : "procedência"
  CONTRACT ||--o{ RECEIVABLE : "gera"

  RECEIVABLE ||--o{ CHARGE_ITEM : "composto por"
  RECEIVABLE ||--o{ CHARGE_INSTRUMENT : "instrumentos"
  RECEIVABLE ||--o{ SETTLEMENT : "liquidações"
  RECEIVABLE ||--o{ LEDGER_ENTRY : "reflete em"

  SETTLEMENT ||--o{ PAYOUT : "habilita"
  PAYOUT ||--o{ PAYOUT_LINE : "cascata"
  CONTRACT_BENEFICIARY ||--o{ PAYOUT : "destinatário"

  ECONOMIC_INDEX ||--o{ INDEX_PUBLICATION : "publica"
  INDEX_PUBLICATION ||--o{ CALCULATION_REFERENCE : "referenciada por"

  CALCULATION ||--o{ CALCULATION_STEP : "passos"
  CALCULATION ||--o{ CALCULATION_REFERENCE : "referências"
  CALCULATION ||--o| CALCULATION : "supersedes"

  FIELD_VALUE }o--|| CALCULATION : "derived_from"
  FIELD_VALUE }o--o| DOCUMENT : "citação"
  CHARGE_ITEM }o--|| CALCULATION : "derivado por"
  PAYOUT_LINE }o--|| CALCULATION : "derivado por"
  CONTRACT_AMENDMENT }o--o| CALCULATION : "reajuste"

  DOCUMENT ||--o{ DOCUMENT_EXTRACTION : "extrações"
  DOCUMENT_EXTRACTION ||--o{ FIELD_VALUE : "propõe"

  IMPORTED_TRANSACTION ||--o{ RECONCILIATION : "vincula"
  LEDGER_ENTRY ||--o{ RECONCILIATION : "vinculado"

  AUDIT_LOG }o--|| APP_USER : "autor"
```

O eixo do desenho é: **`CALCULATION` é referenciada por toda entidade que carrega número derivado**
(`FIELD_VALUE`, `CHARGE_ITEM`, `PAYOUT_LINE`, `CONTRACT_AMENDMENT`, métricas), e ela mesma
referencia `INDEX_PUBLICATION`, `DOCUMENT`, `CONTRACT` via `CALCULATION_REFERENCE`. É esse anel que
a fita de derivação percorre.

### A.5 Máquina de estados do contrato de locação (revisada — ver C-04)

```mermaid
stateDiagram-v2
  [*] --> rascunho
  rascunho --> em_analise : dados mínimos completos
  rascunho --> cancelado
  em_analise --> aguardando_assinatura : análise cadastral OK<br/>+ garantia aprovada e vigente<br/>+ todos os FieldValue blocking verificados
  em_analise --> cancelado
  aguardando_assinatura --> vigente : documento assinado com trilha<br/>+ geração retroativa se vigência já iniciada
  aguardando_assinatura --> cancelado
  vigente --> em_reajuste : aniversário atingido<br/>+ N publicações completas
  em_reajuste --> vigente : aditivo homologado
  vigente --> em_renovacao : janela de renovação
  em_renovacao --> vigente : aditivo de prorrogação
  em_renovacao --> encerrado
  vigente --> em_rescisao
  em_rescisao --> encerrado : vistoria de saída + danos apurados<br/>+ multa proporcional homologada<br/>+ garantia liberada/executada<br/>+ concessionárias transferidas
  vigente --> em_cobranca_judicial : ato processual registrado
  em_cobranca_judicial --> vigente : purga da mora (art. 62)
  em_cobranca_judicial --> encerrado : despejo
  encerrado --> [*]
  cancelado --> [*]

  note right of vigente
    inadimplência NÃO é estado.
    É atributo derivado do aging de
    recebíveis, com calculation_id.
  end note
```

---

## Parte B — Decisões da Seção 15

Formato: **recomendação · trade-off · custo de reversão**. Todas adotadas como default de registro.

| # | Tema | Recomendação adotada | Trade-off | Custo de reversão |
|---|---|---|---|---|
| 1 | Perfil da operação | **Ambos desde o início**, com prioridade de execução em administração de terceiros (repasse). `regime_titularidade` no modelo desde a Fase 2; IFRS 16 só na Fase 12. | Repasse antes de IFRS 16 atrasa a holding pura em ~2 fases; o inverso atrasaria o fluxo de caixa da imobiliária, que é o que paga a conta. | **Baixo.** O enum já existe; trocar a ordem é reordenar fases, não refatorar modelo. |
| 2 | Volumetria | Dimensionar para o alvo da §9 (50k unidades / 30k contratos / 500k mov.) **sem otimizar prematuramente**: particionamento de `calculation` e `ledger_entry` desde já (barato agora, caro depois), demais otimizações guiadas por medição. | Particionar cedo custa complexidade em migration; não particionar custa janela de manutenção com downtime depois. | **Alto se não fizer agora** (repartir tabela de 2M+ linhas em produção); baixo agora. |
| 3 | Estrutura societária | Suporte a **N `LegalEntity` sem limite**, repasse direto por contrato ao beneficiário (não à organização). `ContractBeneficiary` com dados bancários e regime tributário próprios desde a Fase 4. | Modelar repasse direto desde o início custa ~1 semana a mais na Fase 6; assumir repasse único e corrigir depois custa refazer a cascata inteira e todo o histórico de `Payout`. | **Muito alto depois.** Decidido agora. |
| 4 | Mix de receita | **Locação e administração primeiro**; venda (`SaleContract`/`Proposal`) na Fase 10. | Venda tem ciclo comercial próprio (CRM, funil) que compete por escopo com o núcleo financeiro. | **Baixo** — subtipo de `Contract` já previsto. |
| 5 | Banco / CNAB / Pix | **`IPaymentProvider` com implementação `fake` determinística na Fase 0** e a primeira real definida com o usuário na Fase 6. CNAB 240 como alvo (240 é o padrão vivo; 400 é legado em extinção). | Implementar 400 também dobra o custo de parsing e testes. | **Baixo** — é uma implementação de porta. |
| 6 | Assinatura eletrônica | Porta `ISignatureProvider`. **ICP-Brasil não é exigido por padrão** (MP 2.200-2 art. 10 §2º valida assinatura eletrônica avançada quando as partes admitem; Lei 14.063/2020). Exigível por configuração de organização. | Exigir ICP-Brasil sempre encarece e atrita a assinatura do locatário PF sem ganho probatório relevante em locação. | **Baixo** — flag por organização. |
| 7 | NFS-e | Porta `IFiscalProvider`, com **adaptador ABRASF 2.04** como base (cobre a maioria dos municípios) e o padrão nacional NFS-e como segundo adaptador. Municípios concretos definidos com o usuário na Fase 11. | Nenhum — a abstração é obrigatória de qualquer forma. | **Baixo.** |
| 8 | Parâmetros contratuais padrão | Nenhum valor hardcoded (§1.5). Entram como **`configuration_set` versionado com vigência**, semeado com os valores mais comuns de mercado marcados como `synthetic` e exigindo confirmação do usuário antes do primeiro contrato vigente. Defaults semeados: índice IPCA, defasagem M-2, trava de deflação ativa, multa 10% (art. 52 Lei 8.245 c/c prática), juros 1% a.m. pro rata die, multa rescisória proporcional (art. 4º), repasse D+2, recebimento parcial retido até integralização. | Semear defaults acelera o onboarding, mas cria risco de valor não conferido virar contrato. Mitigado pela exigência de confirmação explícita e pelo chip de procedência `default`. | **Baixo** — configuração versionada com vigência; troca é prospectiva. |
| 9 | Legado | Assumir **planilhas heterogêneas + contratos em PDF, sem histórico financeiro confiável**. A reconciliação de abertura (§6.1.7) declara saldos; não se tenta reconstruir o razão retroativo além do necessário para os títulos em aberto. | Reconstruir o razão histórico completo é o item de maior custo e menor retorno da migração. | **Médio** — reprocessar histórico depois é possível, mas exige rerun da ativação retroativa. |
| 10 | LLM / residência / base legal | **Arquitetura de duas zonas.** Zona A (documento com PII bruta): extração em **modelo local/self-hosted** — resolve §15.10 e §7.8 sem depender de base legal para transferência. Zona B (copiloto e redação): provedor externo, mas o agente **nunca recebe linhas com PII** — recebe o *resultado agregado* e os *identificadores opacos*; a resolução de identificador→nome acontece no servidor, depois da resposta do modelo. Isso resolve L-10: o copiloto responde "inadimplência por beneficiário" enviando ao modelo apenas `beneficiary_ref: b7f3…` e valores, e a interface renderiza o nome. Base legal: legítimo interesse (art. 7º IX) para Zona B, com inventário e DPIA; Zona A dispensa transferência. | Modelo local para extração exige GPU (~R$ 1,5–3k/mês) ou aceita latência maior em CPU. Alternativa (mandar tudo para provedor externo com DPA) é mais barata e mais rápida, porém desloca a decisão para o jurídico do cliente. | **Médio.** As portas `ILLMProvider` são as mesmas; muda a implementação e o pipeline de redação de PII. Decidir antes da Fase 3. |
| 11 | Hospedagem | **Contêiner em provedor com região no Brasil** (evita a discussão de transferência internacional na Zona A) + S3-compatível com Object Lock. Postgres gerenciado. | Provedores BR custam mais e têm menos serviços gerenciados que as *hyperscalers* em us-east. | **Médio** — migração de dados e de Object Lock. |
| 12 | Exportação contábil | **Duas saídas**: CSV/XLSX gerencial e um adaptador de layout contábil (Domínio/Sage e Alterdata cobrem a maior parte do mercado), atrás de porta, definido com o escritório na Fase 11. | Nenhum. | **Baixo.** |
| 13 | Portais externos | **Fase posterior (12)**, não MVP. O gestor é o usuário que valida o produto; portal de locatário sem núcleo financeiro maduro gera suporte, não valor. | Adiar portal atrasa um argumento comercial. | **Baixo** — é superfície de leitura sobre o mesmo núcleo. |
| 14 | Aluguel variável | **Modelado desde a Fase 4** (campos e apuração), motor na Fase 6. Assume-se presença na carteira comercial. | Modelar sem uso custa pouco; não modelar e descobrir depois exige aditivo de schema em contratos vigentes. | **Baixo** se modelado agora. |
| 15 | Retenção documental | **Contrato + 10 anos** (prescrição geral do art. 205 CC, que cobre a pretensão sobre aluguéis e a maior parte das obrigações acessórias), com retenção estendida para documento referenciado por `Calculation` de crédito não prescrito (L-12), e retenção fiscal de 5 anos contados do exercício para documentos com efeito tributário. Expurgo por rotina automática, com relatório prévio e janela de veto. | 10 anos custa armazenamento; prazos menores criam risco de indefesa em ação de cobrança. Armazenamento é barato; indefesa não. | **Baixo** — política versionada. |

---

## Parte C — Sequenciamento proposto (divergente da §13)

Quatro divergências, todas justificadas:

1. **Fase 0 absorve a Fase 1 (identity/RBAC).** A RLS multi-tenant da Fase 0 não é testável sem
   usuários e papéis reais — testar RLS com `SET` manual valida o `SET`, não o sistema. Unir as
   fases elimina um gate falso.
2. **Camada semântica (views) sobe da Fase 8 para logo após Finance I.** §5.8 determina que as
   métricas sejam definidas uma única vez na camada semântica; qualquer painel construído antes
   dela duplica lógica de métrica e cria a divergência que §5.8 existe para evitar. Sobem as
   *views*; o copiloto (LLM) fica na Fase 8 como previsto.
3. **Fase 7 é dividida.** Importação/normalização/classificação e motor de conciliação são dois
   corpos de trabalho grandes com gates distintos; juntos formam a maior fase do roadmap e a que
   mais provavelmente estoura.
4. **Monitores (parte da Fase 9) sobem para junto da Fase 5.** O monitor `índice ausente` e o
   `janela renovatória` são regras determinísticas puras, não dependem de LLM (§7.5: *"a detecção é
   determinística; o LLM apenas redige"*), e entregam o Aceite 8 parcialmente muito antes. Só a
   redação fica na Fase 9.

| Fase | Escopo | Gate |
|---|---|---|
| **0** | Scaffolding, Compose, CI, RLS multi-tenant **+ identity/RBAC/MFA**, auditoria, catálogo de fórmulas e `Calculation`, fita de derivação | Fórmula real (reajuste) persistindo derivação e renderizando a fita · Aceite 1 |
| 1 | Parties, assets, ownership, unidades, encargos recorrentes | CRUD com validações e testes |
| 2 | Documents, storage, pipeline de ingestão, revisor | Aceite 2 |
| 3 | Contracts, FSM, campos híbridos, aditivos, assinatura | Aceite 3 |
| 4 | Indices, motor de reajuste, coleta automatizada, **monitores determinísticos** | Aceite 6 |
| 5 | Finance I — plano de contas, razão, AR/AP, cobrança, repasse | Aceite 4 |
| **5.5** | **Camada semântica (views curadas + dicionário)** | Métrica única consumida por painel e exportação |
| 6 | Finance II-a — importação, normalização, classificação | Fatura importada e classificada |
| 7 | Finance II-b — motor de conciliação, cartões | Aceite 5 |
| 8 | Painéis + copiloto sobre a camada semântica | Aceite 7 |
| 9 | Simulador, redação assistida | Aceite 8 |
| 10 | Operações — vistorias, chamados, fornecedores, CRM, venda | Fluxo operacional completo |
| 11 | Fiscal — IRRF, NFS-e, DIMOB, informes, exportação contábil | DIMOB validado |
| 12 | Migração assistida, portais externos, IFRS 16 | Migração de portfólio real |
| 13 | Hardening — LGPD, pentest, DR, observabilidade, carga | RPO/RTO verificados em ensaio |

---

## Parte D — Escopo entregue nesta sessão

Entregue e verificado:

- Esta sessão zero, `CLAUDE.md`, ADRs 0001–0008, catálogo de fórmulas em `docs/formulas/`.
- **Fase 0 completa**: migrations SQL reversíveis verificadas contra PostgreSQL 16 real (RLS,
  trilha append-only por trigger, `calculation` particionada, invariante de fração ideal por
  natureza, exclusão de sobreposição de vigência), `packages/core` com dinheiro em centavos,
  políticas de arredondamento e catálogo de fórmulas versionado, API NestJS hexagonal com portas e
  *fakes* determinísticos, front Next.js com os tokens da §8.1 e a fita de derivação da §8.2.
- Suíte de testes: unitários de domínio, **property-based (fast-check)** sobre todo cálculo
  monetário conforme §12.2, e integração contra Postgres para RLS, constraints e auditoria.

Deliberadamente **não** entregue nesta sessão (fases 1–13): pipeline documental, FSM de contrato
completa, financeiro, conciliação, fiscal, copiloto, simulador, portais. O motivo é o §1.4 — nenhuma
fase fecha sem migrations reversíveis, testes de caminho feliz e três exceções, e OpenAPI atualizada.
Entregar treze fases sem esse rigor produziria a aparência do sistema, não o sistema.
