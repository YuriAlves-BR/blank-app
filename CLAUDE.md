<!--
  Documento-mestre do projeto. Conforme §1 da especificação, este arquivo permanece na raiz
  e cada sessão de trabalho aponta a fase corrente.
-->

# Estado operacional do projeto

| Item | Valor |
|---|---|
| Cadastro | [`apps/api/src/modules/registry.service.ts`](apps/api/src/modules/registry.service.ts) — pessoas, imóveis, unidades, titularidade e contratos, com as telas `/pessoas`, `/imoveis` e `/contratos` |
| Fase corrente | **13.** Fases 0–13 entregues: os oito critérios de aceite da §14 verificados na API **e na interface**, cobertura dentro do limiar da §12 e as telas das fases 10–12 no menu |
| Próxima fase | Resta da §13 apenas o que exige ambiente: **teste de carga** no volume alvo da §9 (fechamento de 30.000 contratos em < 15 min) e **ensaio de restauração** para comprovar RPO ≤ 15 min / RTO ≤ 2 h |
| Fórmulas | 16 registradas, todas com base legal, documentação e teste de catálogo (`packages/core/src/formulas/catalog.test.ts`) |
| Migrations | 22, todas reversíveis — `pnpm db:verify` aplica, reverte e reaplica |
| Testes | 296 verdes (109 core, 33 db, 154 api) + 17 E2E Playwright · lint 0 erros · avaliação 5/5 métricas no limiar |
| Cobertura | **dentro do limiar da §12**, medido POR MÓDULO e bloqueante no CI: `finance` 93,3% · `contracts` 94,7% · `readjustment` 94,7% · `intelligence` 89,8% · `registry` 92,5% · fórmulas 90–100%. O agregado (78%) não é o critério: um número global esconde a cascata de repasse em 40% |
| Contrato | [`docs/openapi.json`](docs/openapi.json) — 86 rotas, gerado do código e verificado contra desvio no CI |
| Avaliação | [`evals/`](evals/) — regressão acima do limiar BLOQUEIA o merge (§7.8) |
| E2E | [`e2e/aceites.spec.ts`](e2e/aceites.spec.ts) · `pnpm e2e` — sobe API e web de verdade e verifica que a **procedência chega à tela** |
| Sessão zero | [`docs/sessao-zero.md`](docs/sessao-zero.md) — **leia antes de codificar** |
| ADRs | [`docs/adr/`](docs/adr/) |
| Catálogo de fórmulas | [`docs/formulas/`](docs/formulas/) |

## Lacunas conhecidas em relação à especificação

Auditoria de 10/08/2026, verificada contra o contrato OpenAPI e o schema — não
contra memória. O que **não** está entregue, apesar de a fase correspondente ter
sido dada por concluída:

| Ref | Lacuna | Impacto |
|---|---|---|
| **P-10** | **Baixa em massa não existe.** Só `POST /finance/receivables/{id}/settle`, unitário. A §2.2 exige ≥ 100 movimentações numa operação, transacional e reversível, com desfazer de 30s (§8.4). | Requisito de paridade nomeado, declarado "piso, não teto". |
| **INV-01** | **Nada impede duas locações vigentes na mesma unidade.** Há constraint de exclusão para titularidade (`ex_ownership_overlap`) e para a cumulação de garantias (art. 37), nenhuma para locação. | Vacância errada (P-14), rent roll escolhendo arbitrariamente, e faturamento duplo da mesma unidade na mesma competência. |
| **§6.6** | **Régua de cobrança não tem processo.** As tabelas `dunning_rule` e `dunning_event` existem; não há rota, motor de régua, notificação extrajudicial, protesto, purga da mora (art. 62) nem acordo de parcelamento. | Processo inteiro da spec ausente. |
| **P-16** | **Contrato de fornecedor é só o enum.** `kind='supplier'` passa no CHECK, mas não há termos próprios (objeto, SLA, apólice), rota nem alerta de vencimento. | A fase 10 declarava "fluxo operacional completo". |
| **§10** | **LGPD tem schema, não tem fluxo.** `lgpd_processing`, `data_subject_request` e `retention_policy` existem; nenhuma rota atende requisição de titular, e não há rotina de anonimização por retenção. | A fase 13 declarava LGPD. |
| **§15.13** | **Portais de proprietário e locatário não existem.** | Estava na fase 12. |
| **§11** | **Webhooks de saída e API pública versionada não existem.** | — |
| **§12.6** | **Teste de carga não existe** (30.000 contratos em < 15 min). | Exige ambiente provisionado. |
| **§9** | **Ensaio de RPO/RTO não foi feito.** | Exige ambiente provisionado. |
| **UI** | Sem tela: usuários e permissões, garantias, beneficiários do repasse, aditivos, avaliações. | A API cobre parte; o formulário não os oferece. |

O que a auditoria **confirmou entregue e testado**: os oito aceites da §14, as
invariantes de banco (18 testes), RLS por organização e por papel com prova de
não vazamento entre requisições no mesmo socket (15 testes), a trilha
append-only inalterável por qualquer papel da aplicação, a imutabilidade de
`Calculation` e de `IndexPublication`, e a contenção adversarial das superfícies
de IA (evals).

## Divergências aprovadas em relação ao texto abaixo

Registradas com justificativa em `docs/sessao-zero.md` (Parte A) e nos ADRs. Onde houver conflito,
**a sessão zero prevalece sobre o texto original**:

| Ref | Divergência |
|---|---|
| C-01 | Migrations em SQL puro + Drizzle como camada de tipos. Prisma descartado (ADR-0001). |
| C-02 | Arredondamento monetário default é `HALF_UP`, não half-even (ADR-0004). |
| C-03 | `FieldValue.verification_mode` admite atestação em lote na migração (ADR-0005). |
| C-04 | `inadimplente` não é estado da FSM do contrato; é atributo derivado. |
| C-05 | Soma de fração ideal = 1 vale **por natureza** de titularidade, não globalmente. |
| C-06 | `--verdigris` é exclusivo de procedência derivada; ação primária usa `--ink` (ADR-0008). |
| C-07 | Janela de acumulação do reajuste é `N = periodicidade`, não a constante 12. |
| C-09 | pgvector indisponível no ambiente: a busca de cláusulas usa `to_tsvector('portuguese')` + trigrama. A tabela está estruturada para receber a coluna de embedding por `ALTER` quando a extensão existir. |
| C-10 | `app_rw` não tem `DELETE`. Processos reexecutáveis (validação da DIMOB, reconciliação da migração) versionam por **geração** em vez de apagar — migration 0020. |
| §13 | Sequenciamento revisado — ver Parte C da sessão zero. |

## Como executar

```bash
pnpm install
docker compose up -d db redis minio      # ou use um PostgreSQL 16 local
pnpm db:migrate                          # migrations SQL reversíveis
pnpm db:seed                             # dados SINTÉTICOS, marcados como tal
pnpm test                                # unit + property-based + integração
pnpm dev                                 # api :3333 · web :3000

pnpm coverage                            # limiar POR MÓDULO da §12; reseeda o banco antes
pnpm e2e                                 # Playwright: sobe API + web e percorre os aceites
pnpm evals                               # golden sets das superfícies de IA (§7.8)
```

`pnpm coverage` chama `db:refresh` (reset + migrate + partitions + seed) antes de medir. Os testes
de aceite percorrem o portfólio do seed com identificadores fixos e afirmam sobre o estado que
aquele roteiro produz; rodá-los sobre um banco onde já rodaram é medir o resíduo, não o roteiro.

Antes de abrir PR: `pnpm lint && pnpm typecheck && pnpm test && pnpm coverage && pnpm e2e`.

---
---

# Especificação de Engenharia — Plataforma de Gestão Imobiliária e Patrimonial
### Versão 02 · Documento-mestre para execução em Claude Code

> **Uso operacional.** Mantenha este arquivo como `CLAUDE.md` na raiz do repositório. Abra cada sessão do Claude Code apontando a fase corrente da Seção 13. Não inicie codificação antes de fechar a Seção 15 (decisões em aberto).

---

## 1. Instruções ao agente

Você atua como **arquiteto de software e engenheiro full-stack sênior**, com domínio simultâneo de três áreas: engenharia de sistemas transacionais financeiros, direito locatício brasileiro (Lei 8.245/91, Lei 10.192/2001, LGPD) e arquitetura de sistemas com componentes de IA em produção.

**Protocolo de trabalho:**

1. **Sessão zero, obrigatória.** Antes de qualquer linha de código, produza: (a) leitura crítica desta especificação com identificação de contradições, lacunas e requisitos subespecificados; (b) as decisões da Seção 15 com sua recomendação, trade-off e custo de reversão para cada; (c) diagrama de arquitetura e diagrama entidade-relacionamento em Mermaid; (d) proposta de sequenciamento se divergir da Seção 13. Aguarde aprovação.
2. **Discorde quando for o caso.** Se a stack, o modelo de domínio ou uma regra proposta forem subótimos, declare explicitamente, quantifique o custo da alternativa e proponha substituição. Aceitação silenciosa de decisão ruim é falha de execução.
3. **ADR para toda decisão estrutural** em `docs/adr/NNNN-titulo.md`: contexto, decisão, consequências, alternativas descartadas e critério de reversão.
4. **Nenhuma fase fecha sem** migrations reversíveis, seeds identificados como sintéticos, testes que cubram o caminho feliz e ao menos três caminhos de exceção, e documentação OpenAPI atualizada.
5. **Não invente parâmetro normativo.** Alíquotas, faixas de IRRF, prazos legais, layouts de obrigação acessória e percentuais de taxa vêm de configuração versionada ou de pergunta ao usuário. Valor default hardcoded em regra fiscal é defeito crítico.
6. **Toda integração externa atrás de porta.** `IPaymentProvider`, `ISignatureProvider`, `IIndexProvider`, `IStatementParser`, `IFiscalProvider`, `ILLMProvider`. Implementação `fake` determinística para desenvolvimento e teste; implementação real selecionada por configuração. Teste que depende de rede externa é teste inválido.
7. **Regra de ouro do domínio:** *nenhum número existe sem derivação recuperável*. Ver Seção 5.1.

---

## 2. Posicionamento estratégico

### 2.1 Tese do produto

O mercado brasileiro segmenta artificialmente dois softwares que compartilham 85% do domínio:

- **ERP de imobiliária** — administra imóveis de terceiros, otimizado para volume de contratos, boleto e repasse.
- **Sistema de holding patrimonial** — administra patrimônio próprio, otimizado para governança, documentação e múltiplos CNPJs.

A referência competitiva declarada (LocX RE Patrimonial) escolhe explicitamente o segundo e **rejeita** o primeiro. Essa é uma decisão de foco comercial, não uma restrição técnica: os dois casos são o mesmo motor com **regimes de titularidade e remuneração distintos**.

**Posicionamento desta plataforma:** núcleo único que opera ambos os regimes simultaneamente. Um mesmo imóvel pode ser (i) próprio da holding, (ii) de terceiro sob administração, ou (iii) alugado de terceiro pela holding (posição de locatário, com tratamento IFRS 16). O modelo de dados não deve tratar esses casos como módulos separados, e sim como valores de um enum `regime_titularidade` que parametriza a cascata financeira.

Consequência prática: o sistema atende a imobiliária, atende a holding do sócio da imobiliária, e atende ao cliente institucional da imobiliária — sem fork de código.

### 2.2 Paridade obrigatória com o benchmark

Requisitos que a referência já entrega e que constituem **piso, não teto**. Ausência de qualquer item é falha de paridade:

| # | Requisito | Detalhe operacional |
|---|---|---|
| P-01 | Cadastro unificado de pessoa | A mesma `Party` é locatário em um contrato e fiador em outro, sem duplicação. Histórico de relacionamento consolidado. |
| P-02 | Patrimônio com vida própria | Imóvel vago permanece ativo, acumulando IPTU, condomínio, avaliações e manutenções, sem exigir contrato. |
| P-03 | Concessionárias vinculadas ao imóvel | Água, energia, gás com matrícula/UC e código de cliente. |
| P-04 | Histórico de avaliações mercadológicas | Série temporal de valor de mercado por imóvel, com fonte e responsável. |
| P-05 | Reajuste automático por índice | IPCA, IGP-M, INPC, IGP-DI, INCC, IVAR. Sem cálculo manual. |
| P-06 | Aditivos com versionamento | Documento vigente inequívoco, diff entre versões. |
| P-07 | Ativação retroativa | Contrato cadastrado após o início gera todas as movimentações desde a data de vigência. |
| P-08 | Múltiplos beneficiários por contrato | Distribuição automática por sócio/CNPJ conforme fração ideal ou regra explícita. |
| P-09 | Contas extras avulsas | IPTU, condomínio, cobranças pontuais vinculadas ao imóvel ou ao contrato, sem criar contrato novo. |
| P-10 | Baixa em massa | Liquidação de ≥ 100 movimentações em uma operação, transacional e reversível. |
| P-11 | Integração bancária | Geração de boleto, remessa/retorno CNAB, conciliação automática. |
| P-12 | Semáforo de vigência | Classificação visual por proximidade de vencimento em toda listagem de contrato. |
| P-13 | Orçado × realizado | Comparação de receita prevista e efetivada, por período e por dimensão. |
| P-14 | Vacância e ocupação | Física e financeira, em tempo real. |
| P-15 | Documentação por imóvel | Escritura, matrícula, certidões, habite-se, IPTU, com responsáveis e prazos. |
| P-16 | Contratos de fornecedor | Manutenção, seguro, reforma, vinculados ao imóvel, com alerta de vencimento e status. |
| P-17 | Módulo jurídico | Processos vinculados ao imóvel ou contrato de origem, com partes e jurisdição. |
| P-18 | Trilha de auditoria | Data, hora e responsável em toda alteração. |
| P-19 | Extração de contrato por IA | Upload do contrato → identificação de partes, valores, datas e índice → cadastro nos módulos. |
| P-20 | Assistente conversacional | Perguntas sobre cláusulas, reajustes e inadimplência respondidas sobre o portfólio real. |
| P-21 | Multi-CNPJ e multi-UF | Sem limitação geográfica ou societária. |
| P-22 | Exportação | PNG para apresentação; CSV/XLSX para análise externa. |

### 2.3 Vetores de superação

Onde a plataforma deve ser categoricamente superior. Cada vetor é um requisito funcional detalhado adiante.

**V-01 · Derivação recuperável universal.** O benchmark vende a dor de "o locatário questiona e o histórico não existe", mas entrega apenas *registro do cálculo*. Aqui, **todo valor computado do sistema é um objeto persistido** com fórmula versionada, inputs referenciados, publicação de índice utilizada e cadeia de derivação navegável até o documento fonte. Qualquer número, em qualquer tela, abre sua memória de cálculo completa em um clique. Ver 5.1 e 8.6.

**V-02 · Extração com verificação, não extração cega.** O benchmark promete cadastro automático "sem nenhuma intervenção manual". Aplicado a documento jurídico-financeiro, isso é passivo, não ativo: o erro entra no sistema com aparência de dado verificado. Aqui, a extração opera em **três faixas de autonomia** calibradas por criticidade do campo e confiança do extrator, com citação obrigatória de página e coordenada. Campo material sem verificação humana **bloqueia** a transição do contrato para vigente. Ver 7.2.

**V-03 · Copiloto com número auditável.** Assistente que responde sobre "o portfólio real" sem expor a query é uma caixa-preta sobre dado financeiro. Aqui, toda resposta numérica retorna o SQL executado, o período de referência, a versão do modelo semântico e a contagem de linhas — e o agente **recusa explicitamente** perguntas não respondíveis pelo modelo de dados em vez de aproximar. Ver 7.4.

**V-04 · Monitores proativos, não alertas passivos.** Alerta de vencimento é reativo a calendário. Aqui, agentes de vigilância detectam **condições compostas** e propõem ação com minuta pronta: contrato comercial entrando na janela do art. 51 (ação renovatória, entre 12 e 6 meses do término); contrato com três anos de vigência e aluguel 18% abaixo do mercado (art. 19, ação revisional); locatário com deterioração no padrão de pagamento antes de configurar inadimplência; imóvel vago com custo de carrego acima do decil superior da carteira; índice de reajuste ainda não publicado a menos de cinco dias do aniversário contratual. Ver 7.5.

**V-05 · Simulação de cenário.** Nenhum concorrente responde *"qual o impacto na receita anualizada se eu migrar todos os contratos de IGP-M para IPCA na próxima renovação?"*. O motor de reajuste deve ser executável em modo `dry-run` sobre o portfólio inteiro, com projeção determinística e sensibilidade a trajetórias de índice. Ver 7.6.

**V-06 · Despesa e cartão de crédito como cidadãos de primeira classe.** O benchmark concilia recebimento bancário. Aqui, a fatura de cartão e o extrato bancário são ingeridos, normalizados, classificados no plano de contas, rateados por imóvel/contrato/centro de custo e conciliados contra provisões, com detecção de duplicidade e de lançamento órfão. Ver 6.5.

**V-07 · Camada fiscal completa.** DIMOB, IRRF sobre aluguel de PF com memória de cálculo, NFS-e sobre taxa de administração e comissão, informe de rendimentos anual ao proprietário. Ver 6.9.

**V-08 · Aluguel variável e mínimo garantido.** Locação comercial com percentual sobre faturamento, mínimo garantido, apuração periódica e cobrança de diferença. Ver 5.6.

**V-09 · IFRS 16 completo para posição de locatário.** Não uma flag: cronograma de passivo de arrendamento, ativo de direito de uso, taxa incremental, remensuração por reajuste e por modificação contratual.

**V-10 · Migração assistida do legado.** Onboarding que ingere planilhas heterogêneas e contratos em PDF, reconstrói o portfólio, e apresenta relatório de reconciliação com o que não pôde ser inferido. O custo de troca de sistema é a principal barreira de adoção do concorrente. Ver 6.1.

**V-11 · Sem teto de contratos.** A arquitetura não impõe limite de portfólio. Planos comerciais, se existirem, não devem ser implementados como restrição estrutural do modelo de dados.

---

## 3. Arquitetura

### 3.1 Stack

| Camada | Tecnologia | Justificativa |
|---|---|---|
| Monorepo | pnpm + Turborepo | Tipos compartilhados entre front, back e workers |
| API e domínio | NestJS (TypeScript), arquitetura hexagonal | Domínio isolado de infraestrutura; DI madura |
| Serviço documental | Python 3.12, FastAPI, **Docling**, PaddleOCR | Parsing estrutural com preservação de layout e tabelas |
| Banco | PostgreSQL 16 | `numeric` exato, constraints de exclusão, particionamento, `tstzrange` |
| Migrations | Prisma ou Drizzle | Versionamento e rollback |
| Vetores | pgvector (`halfvec` + HNSW) | Evita infraestrutura adicional até ~10⁷ chunks |
| Fila | Redis + BullMQ (TS) e Celery (Py) | Jobs de ingestão, fechamento, conciliação, monitores |
| Agendamento | pg_cron ou scheduler dedicado com lock distribuído | Fechamento mensal, régua, coleta de índices |
| Objetos | S3-compatível, versionamento ativo, Object Lock em documentos assinados | Imutabilidade probatória |
| Frontend | Next.js (App Router), TypeScript, Tailwind, Radix primitives, TanStack Query/Table/Virtual | Tabelas densas e formulários longos |
| Estado de servidor | TanStack Query com cache normalizado e invalidação por tag | Consistência em telas multi-entidade |
| Auth | Sessão server-side opaca, Argon2id, TOTP, WebAuthn opcional | Revogação imediata |
| Observabilidade | OpenTelemetry, Grafana/Tempo, Sentry | Rastreio ponta a ponta incluindo jobs |
| Testes | Vitest, Supertest, fast-check, Playwright, pytest, Testcontainers | Ver Seção 12 |
| Ambiente | Docker Compose; produção em contêiner | Paridade dev/prod |

### 3.2 Decomposição em módulos

Monólito modular com fronteiras explícitas. Comunicação entre módulos **exclusivamente por interface pública ou evento de domínio** — jamais por acesso direto a tabela alheia. Extração para serviço independente deve ser possível sem refactor.

```
identity      · usuários, papéis, permissões, sessões, auditoria
parties       · pessoas físicas e jurídicas, papéis, relacionamentos
assets        · imóveis, unidades, condomínios, concessionárias, avaliações
contracts     · locação, venda, administração, fornecedor; aditivos; máquina de estados
documents     · storage, ingestão, extração, versionamento, assinatura
finance       · plano de contas, razão, AR/AP, cobrança, repasse, conciliação
indices       · coleta, versionamento e aplicação de índices econômicos
tax           · IRRF, NFS-e, DIMOB, informes
operations    · vistorias, chamados, fornecedores, CRM
legal         · processos, notificações extrajudiciais, prazos
intelligence  · agentes, extração assistida, copiloto, monitores, simulação
analytics     · camada semântica, métricas, dashboards, exportação
notifications · canais, preferências, entrega, evidência
```

### 3.3 Invariantes técnicas

1. **Moeda.** `numeric(18,2)` em banco; inteiro em centavos na aplicação. Ponto flutuante para dinheiro é defeito crítico. Percentuais em `numeric(9,6)`. Arredondamento explícito por regra de negócio, half-even por padrão, com a política declarada em cada motor de cálculo.
2. **Tempo.** `timestamptz` em UTC; apresentação em `America/Sao_Paulo`. Datas de competência em `date`. Vigências em `daterange` com constraint de exclusão contra sobreposição.
3. **Auditoria.** Toda tabela de negócio: `created_at`, `updated_at`, `created_by`, `updated_by`, `deleted_at`. Trilha em tabela append-only com trigger, registrando diff em JSONB. Trilha não é deletável por nenhum papel.
4. **Idempotência.** Todo endpoint mutador aceita `Idempotency-Key`. Todo job carrega chave determinística. Reprocessamento não duplica efeito.
5. **Eventos de domínio.** Outbox transacional. Publicação após commit. Consumidores idempotentes com dead-letter queue.
6. **Soft delete com integridade.** Nenhum registro referenciado por lançamento financeiro liquidado é excluível, nem logicamente.
7. **Multi-tenant.** `organization_id` em toda tabela, com RLS ativa no PostgreSQL. Consulta sem contexto de organização retorna vazio, não erro silencioso.

---

## 4. Modelo de domínio

### 4.1 Organização e titularidade

`Organization` — a conta. `LegalEntity` — cada CNPJ/CPF titular dentro da organização (holding, SPE, sócio pessoa física, a própria imobiliária). Toda receita, despesa e obrigação fiscal é atribuída a uma `LegalEntity`, não à `Organization`. Sem isso, não há apuração fiscal correta em estrutura societária com múltiplos veículos.

### 4.2 Pessoas

`Party` — supertipo com `tipo` (PF/PJ), documento validado por dígito verificador, endereço normalizado, contatos multiplos, dados de qualificação (estado civil, regime de bens, profissão, nacionalidade; para PJ: natureza jurídica, sócios, representantes legais com poderes e vigência de procuração).

`PartyRole` — vínculo polimórfico com escopo: `locador`, `locatario`, `fiador`, `anuente`, `corretor` (com CRECI e vigência), `fornecedor`, `socio`, `beneficiario`, `procurador`. Uma `Party` acumula papéis sem duplicação (P-01).

`Relationship` — grafo entre parties: cônjuge, sócio, representante, controlada. Necessário para detecção de conflito de interesse e para composição de garantia.

### 4.3 Ativos

`Property` — matrícula, cartório, comarca, inscrição municipal, inscrição de contribuinte, endereço, geolocalização, tipologia, natureza (próprio, terceiro sob administração, terceiro locado pela organização), `regime_titularidade`, status operacional.

`PropertyUnit` — subdivisão locável. Um edifício com oito lajes é uma `Property` com oito `PropertyUnit`. Contratos vinculam-se a unidades, não a propriedades. Sem essa separação, vacância por metro quadrado é incalculável.

`Ownership` — titularidade com **fração ideal** em `numeric(9,6)`, vigência em `daterange`, e constraint que exige soma igual a 1 em qualquer instante. Suporta copropriedade, usufruto e nua-propriedade.

`PropertyMeasurement` — área construída, útil, privativa, terreno, testada, pé-direito, com norma de medição declarada.

`PropertyFeature` — características tipadas e pesquisáveis (elevador, ar-condicionado, mezanino, vagas, pavimentos, energia individualizada, esquina).

`Utility` — concessionária, tipo (água, energia, gás, telecom), matrícula/UC, código de cliente, titularidade da conta, responsabilidade de pagamento (P-03).

`Valuation` — avaliação mercadológica com data, valor, método (comparativo, renda, custo), fonte, responsável, laudo anexo (P-04). Base para cálculo de mark-to-market e cap rate.

`RecurringCharge` — IPTU (com parcelamento anual), condomínio, taxa de lixo, seguro obrigatório, vinculados ao imóvel independentemente de contrato (P-02).

### 4.4 Contratos

`Contract` — supertipo com `tipo`, `LegalEntity` titular, partes com papéis, vigência (`daterange`), estado, versão vigente, documento assinado, e `contract_terms` em estrutura tipada e versionada.

Subtipos:

- **`LeaseContract`** (locação, organização como locadora ou como administradora): valor base, composição de encargos com responsabilidade por item, índice e periodicidade de reajuste, defasagem do índice, trava de deflação, dia de vencimento, carência, multa por atraso, juros de mora, correção, multa rescisória e critério de proporcionalidade, garantia, renovação automática, ramo de atividade, cláusula de aluguel variável, benfeitorias e direito de retenção, destinação (residencial/não residencial — determina o regime dos arts. 46 e 51).
- **`ManagementContract`** (organização ↔ proprietário): taxa de administração, taxa de intermediação, taxa de rescisão, escopo de serviços, política de repasse (D+n), responsabilidade por inadimplência (com ou sem garantia de repasse), regra de rateio de despesa.
- **`SaleContract`** e `Proposal`: valor, forma de pagamento, condições suspensivas, comissão com rateio entre corretores, ITBI, prazo de escritura.
- **`SupplierContract`** (P-16): objeto, vigência, valor, reajuste, SLA, imóvel vinculado, apólice quando seguro.
- **`HeadLease`** — posição de locatário da organização; dispara o módulo IFRS 16 (V-09).

`ContractBeneficiary` (P-08) — destinatários do repasse com regra de distribuição: por fração ideal, por percentual explícito, ou por valor fixo com resíduo. Validação de soma. Cada beneficiário com dados bancários próprios e regime tributário próprio, pois a retenção difere entre PF e PJ.

`ContractAmendment` (P-06) — aditivo com tipo (reajuste, prorrogação, alteração de valor, sub-rogação, alteração de partes), documento, vigência, e diff estruturado contra a versão anterior.

`Guarantee` — tipo (`fiador`, `caucao`, `seguro_fianca`, `titulo_capitalizacao`, `cessao_fiduciaria`), valor, vigência, parties vinculadas, apólice, status de análise, e **validação da vedação à cumulação** prevista no art. 37 da Lei 8.245/91.

### 4.5 Documentos e o campo híbrido

`Document` — arquivo original **imutável**, `sha256` para deduplicação, tipo documental, classificação de sensibilidade LGPD, vínculos polimórficos múltiplos, versões, status de processamento, retenção.

`DocumentExtraction` — execução de extração: modelo, versão do schema, custo, latência, resultado bruto, resultado normalizado, métricas de confiança. Histórico completo preservado; reprocessamento nunca destrói extração anterior.

**`FieldValue` — o padrão central.** Todo campo materialmente relevante de contrato, cadastro e lançamento é persistido como:

```
field_key            chave canônica no schema da entidade
value                valor efetivo, tipado
source               manual | extracted | derived | imported | default
confidence           0..1, nulo quando manual
document_id, page, bbox    citação verificável
extracted_value      o que a extração propôs, preservado mesmo após correção
overridden           booleano; true quando humano divergiu da extração
verified_by, verified_at
locked               impede sobrescrita por reprocessamento
criticality          low | material | blocking
```

**Regras invioláveis:**

1. Extração **nunca** sobrescreve campo com `verified_at` preenchido.
2. Divergência entre `value` e `extracted_value` é permanentemente visível na interface, não descartada após correção.
3. Campo `criticality = blocking` sem verificação humana **impede** a transição do contrato para `vigente`. Sem exceção, sem override por papel.
4. Campo derivado carrega referência ao objeto `Calculation` que o produziu (5.1).

### 4.6 Financeiro

`ChartOfAccounts` — hierárquico, com natureza (receita, despesa, ativo, passivo), classificação gerencial e mapeamento para o plano contábil do escritório externo.

`CostCenter`, `BankAccount`, `CreditCard`.

`LedgerEntry` — o razão. **Partida dobrada**, com `entry_group_id` agrupando lançamentos que se compensam. Competência e caixa em campos distintos. Estorno é lançamento novo de sinal oposto com referência ao original; nunca `UPDATE`, nunca `DELETE`.

`Receivable` / `Payable` — títulos com composição em `ChargeItem` (aluguel, condomínio, IPTU, seguro, multa, juros, desconto, acréscimo parcelado com `parcela n/N`, flags `incide_irrf` e `inclui_na_rescisao`).

`ChargeInstrument` — boleto registrado, Pix cobrança com QR dinâmico, débito automático, TED. Estado sincronizado com o provedor.

`Settlement` — liquidação, total ou parcial, com data, valor, instrumento, e **regra de imputação** explícita da ordem de quitação entre principal, encargos e multa.

`Payout` — repasse ao beneficiário, com a cascata detalhada linha a linha e demonstrativo gerado.

`ImportedTransaction` — movimento originado de OFX, CNAB retorno, CSV, PDF de fatura ou Open Finance, com hash de deduplicação e vínculo à origem.

`Reconciliation` — vínculo entre `ImportedTransaction` e `LedgerEntry`/`Receivable`/`Payable`, com estado, método (automático por regra, automático por score, manual), score, e responsável quando manual. **Toda conciliação automática é reversível e auditada.**

`Budget` — orçamento por conta, centro de custo, imóvel e período; base do orçado × realizado (P-13).

`FiscalPeriod` — competência com estado `aberto | em_fechamento | fechado`. Lançamento em período fechado exige permissão específica e gera registro de exceção com justificativa obrigatória.

### 4.7 Índices

`EconomicIndex` — IPCA, IGP-M, INPC, IGP-DI, INCC, IVAR, SELIC, CDI, TR.

`IndexPublication` — competência, valor, data de publicação, fonte, e **snapshot imutável**. Revisão do índice pela fonte gera nova publicação com `supersedes`, jamais alteração da anterior. O cálculo de reajuste referencia a publicação específica que utilizou — é isso que torna o reajuste defensável meses depois.

Coleta automatizada via BCB/SGS e IBGE/SIDRA, com verificação de integridade e alerta de não publicação.

### 4.8 Cálculos

`Calculation` — objeto de primeira classe, detalhado na Seção 5.1.

---

## 5. Motores de cálculo

### 5.1 Derivação recuperável (V-01)

**Requisito arquitetural, não funcionalidade.** Todo valor derivado do sistema — reajuste, prorata, multa, juros, repasse, retenção, rateio, métrica de dashboard — é produzido por uma função pura registrada no **catálogo de fórmulas**, e persiste um objeto `Calculation`:

```
calculation_id
formula_key          ex.: lease.readjustment.accumulated_index
formula_version      semver; alteração de fórmula não recalcula histórico
inputs               JSONB tipado, com referência a entidade e campo de origem
references           IDs de IndexPublication, Contract, ContractAmendment, Document
output               valor, unidade, precisão, política de arredondamento
intermediate_steps   sequência ordenada de passos nomeados com valor parcial
computed_at, computed_by, engine_version
supersedes           quando recálculo legítimo ocorre
```

Consequências obrigatórias:

- **Nenhum número aparece na interface sem `calculation_id` associado** quando for derivado. Número derivado sem procedência é bug bloqueante.
- Recálculo produz nova `Calculation` com `supersedes`; o valor anterior permanece consultável.
- Alteração de fórmula incrementa versão e **não** recalcula histórico automaticamente. Recálculo retroativo é operação explícita, autorizada e auditada.
- O catálogo de fórmulas é documentado em `docs/formulas/` com notação matemática, referência normativa e casos de teste.

### 5.2 Motor de reajuste

Entradas: contrato, índice, periodicidade, mês de aniversário, defasagem (`índice de M-1` ou `M-2` conforme cláusula), trava de deflação, base de cálculo (valor original ou último reajustado).

Procedimento:

1. Resolver a janela de acumulação — doze publicações consecutivas encerradas na competência de referência após aplicar a defasagem.
2. Verificar disponibilidade integral. **Publicação faltante interrompe o processo, gera pendência e notifica.** Estimativa, interpolação ou substituição silenciosa de índice são proibidas.
3. Fator acumulado: `F = Π(1 + i_t/100)`, t nas doze competências.
4. Aplicar trava de deflação quando `F < 1` e a cláusula vedar redução.
5. Novo valor = base × F, arredondado conforme política do contrato.
6. Materializar `Calculation` com os doze `IndexPublication` referenciados e os passos intermediários.
7. Gerar `ContractAmendment` do tipo reajuste em estado de proposta.
8. Aplicar às cobranças a partir da competência correta, com prorata quando o aniversário não coincidir com o vencimento.

Validação legal: periodicidade inferior a doze meses é vedada (Lei 10.192/2001). O sistema recusa a configuração.

**Execução em modo `dry-run`** sobre qualquer subconjunto do portfólio — base do simulador (V-05).

### 5.3 Encargos de mora

Multa (percentual, incidência única), juros de mora (percentual ao mês, pro rata die sobre dias corridos), correção monetária (índice contratado, do vencimento à liquidação). Ordem de imputação configurável e explicitada no demonstrativo. Cada componente com `Calculation` própria — o locatário que contesta recebe a decomposição, não o total.

### 5.4 Cascata de repasse

```
aluguel bruto
  + encargos cobrados do locatário e repassáveis
  − taxa de administração (base configurável: bruto ou líquido de encargos)
  − encargos adiantados pela administradora (IPTU, condomínio, seguro)
  − retenções tributárias (IRRF quando aplicável)
  − descontos contratuais e abatimentos
  − provisões e retenções por acordo
  = líquido a repassar
      → distribuído entre ContractBeneficiary conforme regra, com resíduo de arredondamento
        atribuído deterministicamente ao beneficiário de maior fração
```

Cada linha é uma `Calculation`. O demonstrativo de repasse é gerado a partir das `Calculation`, não de valores recalculados na renderização — a garantia de que o PDF enviado ao proprietário e a tela exibem exatamente o mesmo número.

### 5.5 Retenção de IRRF

Tabela progressiva mensal versionada com vigência. Regra: PJ pagando aluguel a PF retém na fonte. Base, dedução, alíquota efetiva e memória de cálculo persistidas. Informe de rendimentos anual gerado a partir das retenções efetivas, não de recomputação.

### 5.6 Aluguel variável (V-08)

Locação comercial com mínimo garantido e percentual sobre faturamento declarado. Apuração periódica: `devido = max(mínimo, alíquota × faturamento_apurado)`. Cobrança da diferença na competência seguinte. Registro de faturamento declarado pelo locatário com documento comprobatório e prazo de entrega monitorado.

### 5.7 IFRS 16 (V-09)

Para `HeadLease`: identificação de pagamentos fixos e variáveis atrelados a índice, prazo com opções de renovação razoavelmente certas, taxa incremental de captação, passivo de arrendamento pelo valor presente, ativo de direito de uso, cronograma de amortização e despesa de juros, remensuração por reajuste de índice e por modificação de escopo. Exportação em formato consumível pela contabilidade.

### 5.8 Métricas de portfólio

Definidas de forma única na camada semântica e consumidas por dashboard, copiloto e exportação — sem reimplementação:

Vacância física (m² vago ÷ m² locável) · Vacância financeira (aluguel potencial não realizado ÷ potencial total) · NOI e cap rate por ativo · WALT e WAULT · Mark-to-market gap (contratado ÷ avaliação vigente − 1) · Leasing spread na renovação · Inadimplência bruta e líquida com aging em faixas de 30 dias · DSO · Custo de carrego do vago · Receita por m² · Turnover e taxa de renovação · Índice de esforço do locatário quando houver faturamento declarado.

---

## 6. Processos de negócio

Cada processo abaixo exige: máquina de estados explícita no domínio (transição inválida falha em nível de agregado, não de interface), evento emitido em cada transição, e teste cobrindo caminho feliz e ao menos três exceções.

### 6.1 Onboarding e migração assistida (V-10)

1. Criação da organização, `LegalEntity` e usuários fundadores.
2. **Ingestão em lote**: upload de planilhas heterogêneas e de contratos em PDF, sem formato prescrito.
3. Inferência de esquema da planilha: detecção de cabeçalho, tipagem de coluna, reconhecimento semântico (uma coluna com CPF válido em 90% das linhas é uma coluna de CPF), com mapeamento proposto e editável.
4. Extração dos contratos e correlação com as linhas da planilha por chave difusa (documento, endereço, valor).
5. **Relatório de reconciliação** em três blocos: importado com confiança, importado com ressalva, não inferido. O terceiro bloco é uma fila de trabalho, não uma mensagem de erro.
6. Ativação retroativa (P-07): geração das movimentações desde a data de início de cada contrato, com marcação de origem migrada e opção de conciliar contra histórico bancário importado.
7. **Reconciliação de abertura**: saldo por conta, títulos em aberto, repasses pendentes. Encerramento da migração exige que o operador declare o saldo de abertura conferido.

### 6.2 Ciclo de vida do contrato de locação

```
rascunho → em_analise → aguardando_assinatura → vigente
vigente → em_reajuste → vigente
vigente → em_renovacao → vigente | encerrado
vigente → em_rescisao → encerrado
vigente → inadimplente → vigente | em_cobranca_judicial → encerrado
qualquer → cancelado (apenas antes de vigente)
```

**Guardas de transição:**

- `em_analise → aguardando_assinatura`: análise cadastral concluída, garantia aprovada e vigente, todos os `FieldValue` com `criticality = blocking` verificados.
- `aguardando_assinatura → vigente`: documento assinado recebido com trilha de evidências, e — quando a vigência já se iniciou — geração retroativa das movimentações.
- `vigente → em_reajuste`: aniversário atingido, publicações de índice completas.
- `em_rescisao → encerrado`: vistoria de saída concluída, apuração de danos fechada, cálculo de multa proporcional homologado, garantia liberada ou executada, contas de concessionária transferidas.

**Vigilâncias de calendário** (alimentam 7.5): aniversário de reajuste; término de vigência; **janela do art. 51 para não residencial — de 12 a 6 meses antes do término, cuja perda extingue o direito à renovatória**; triênio do art. 19 para revisional; vencimento de garantia; vencimento de seguro-incêndio; validade de certidões.

### 6.3 Ciclo documental

```
upload → hash e deduplicação → antivírus → validação de tipo por magic bytes
  → classificação do tipo documental → parsing estrutural (Docling)
  → OCR quando necessário → extração por schema tipado
  → validação sintática (DV de CPF/CNPJ, coerência de data, formato monetário)
  → validação semântica (cruzamento com cadastro, coerência entre campos)
  → scoring por campo → roteamento por faixa de autonomia (7.2)
  → fila de revisão ou commit direto → materialização em FieldValue
```

Idempotente por `sha256`. Reprocessamento preserva histórico. Falha em qualquer etapa mantém o documento acessível com estado explícito — documento nunca desaparece por erro de pipeline.

### 6.4 Ciclo financeiro mensal

**D-10** · Prévia de faturamento: geração das cobranças da competência em estado de rascunho, com aplicação de reajustes vigentes, prorata e encargos. Relatório de divergência contra a competência anterior, destacando toda variação acima de limiar configurável — o operador revisa exceções, não a totalidade.

**D-7** · Homologação e emissão dos instrumentos de cobrança; remessa bancária.

**Contínuo** · Ingestão de retorno CNAB, webhook de Pix, extrato OFX. Conciliação automática. Liquidação com imputação conforme regra.

**D+n** · Repasse: cascata calculada, demonstrativo gerado, ordem de pagamento produzida. Recebimento parcial segue política declarada — repassar proporcionalmente ou reter até integralização.

**Fechamento** · Conferência de razão, apuração fiscal, geração de obrigações, bloqueio da competência.

### 6.5 Despesas, cartão e conciliação (V-06)

**Lançamento manual**: tipo, plano de contas, centro de custo, fornecedor, competência, data de caixa, anexo, rateio (por imóvel, contrato, `LegalEntity` ou centro de custo, por percentual ou valor), flag `reembolsável` com contrato de destino.

**Importação de extrato e fatura**: CSV, OFX, CNAB 240/400, PDF via OCR, e Open Finance quando disponível. Parser por instituição atrás de `IStatementParser`, com detecção automática de origem e relatório de linhas não parseadas — nunca descarte silencioso.

**Normalização e classificação**: limpeza do descritor de estabelecimento, resolução de fornecedor por similaridade, e classificação em cascata: (1) regra determinística do usuário, de maior precedência; (2) memória de classificação — o par descritor/conta usado historicamente; (3) inferência por LLM, apenas como último recurso e sempre com confirmação. Confirmação humana **promove a decisão a regra**, reduzindo monotonicamente o trabalho a cada ciclo.

**Motor de conciliação**: matching por chave composta com pesos configuráveis — valor com tolerância absoluta e relativa, data com janela assimétrica, fornecedor por similaridade, histórico de recorrência. Estados: `conciliado`, `parcial`, `divergente`, `duplicado_suspeito`, `orfao`. Cada vínculo automático registra o score e os critérios acionados, e é reversível em um clique.

**Fechamento de fatura**: conciliação do pagamento da fatura contra a conta bancária, verificação de que a soma das transações classificadas iguala o total da fatura, e tratamento explícito de estorno, parcelamento e IOF.

### 6.6 Cobrança e inadimplência

Régua configurável por segmento de contrato e por perfil de risco: pré-vencimento, D+1, D+5, D+15, D+30, notificação extrajudicial, protesto, ação de despejo. Cada etapa com canal, template, autorização exigida e registro de evidência de entrega.

Purga da mora conforme art. 62 da Lei 8.245/91: cálculo do valor de purga com todos os acessórios, memória de cálculo e prazo monitorado.

Acordo de parcelamento: renegociação com novo cronograma, vínculo ao débito original, e tratamento do descumprimento com retorno ao saldo original menos o amortizado.

### 6.7 Rescisão

Apuração de multa proporcional ao período remanescente (art. 4º), débitos em aberto, danos apurados na vistoria de saída, contas de concessionária, e destinação da garantia. Produz `Calculation` consolidada e termo de quitação ou de saldo devedor.

### 6.8 Vistoria e manutenção

Vistoria estruturada por ambiente e item, com estado, fotos georreferenciadas e datadas, e observação. **Laudo comparativo automático** entrada × saída, com destaque das divergências e proposta de responsabilização, incluindo depreciação por tempo de uso.

Chamado de manutenção: abertura por qualquer parte, triagem, alçada de aprovação por valor, cotação de fornecedores, ordem de serviço, execução, aceite, e geração automática do `Payable` com rateio conforme responsabilidade contratual (locador ou locatário, art. 22 e 23).

### 6.9 Fiscal (V-07)

**NFS-e** sobre taxa de administração, intermediação e comissão — provedor abstraído, pois o padrão varia por município. **IRRF** conforme 5.5. **DIMOB** anual: extração dos dados, validação prévia com relatório de inconsistências por registro, geração do arquivo no layout vigente, e controle de entrega. **Informe de rendimentos** por proprietário e por `LegalEntity`.

Layouts e tabelas são artefatos versionados com vigência, jamais constantes de código.

### 6.10 Jurídico (P-17)

Processo com número CNJ validado, comarca, vara, partes, objeto, valor da causa, fase, próximos prazos, andamentos, custas e honorários vinculados ao razão. Vínculo obrigatório ao imóvel ou contrato de origem. Prazos alimentam os monitores.

---

## 7. Camada de inteligência

O diferencial competitivo concentra-se aqui. Inteligência é definida operacionalmente como **redução mensurável de trabalho humano sem transferência de risco não declarada**.

### 7.1 Arquitetura

Quatro superfícies distintas, com garantias distintas:

| Superfície | Função | Garantia |
|---|---|---|
| **Extrator** | Documento → dados estruturados | Citação verificável, faixa de autonomia, revisão humana |
| **Copiloto** | Pergunta → resposta sobre o portfólio | SQL exposto, read-only, RLS, recusa explícita |
| **Monitores** | Estado do sistema → pendência acionável | Regra determinística; LLM apenas na redação |
| **Redator** | Contexto → minuta de documento | Sempre rascunho; nunca envio autônomo |

Princípios comuns:

- **Ferramentas tipadas, não SQL livre.** O agente invoca funções com contrato explícito, validação de entrada e permissão verificada. Geração de SQL, quando ocorre, é restrita à camada semântica (7.4).
- **Nenhuma escrita autônoma em entidade financeira ou contratual.** O agente propõe; o humano confirma. A confirmação é o registro de responsabilidade.
- **Rastreabilidade total.** Toda invocação registra prompt, ferramentas chamadas, resultados, tokens, custo, latência e usuário. Auditável e mensurável.
- **Degradação graciosa.** Indisponibilidade do provedor de LLM não impede nenhuma operação central. A IA acelera; não é caminho crítico.

### 7.2 Extração documental (V-02)

**Schema declarativo por tipo documental** em JSON Schema versionado, com `criticality` por campo. Adicionar um novo tipo de documento não pode exigir alteração de código do pipeline.

**Citação obrigatória.** Cada campo extraído retorna página e bounding box. Campo sem citação localizável no documento é **rejeitado pelo pipeline**, não apresentado com confiança baixa.

**Três faixas de autonomia**, resolvidas por `criticality` × confiança:

| Criticidade | Exemplos | Regra |
|---|---|---|
| `low` | Características do imóvel, telefone, ramo de atividade | Commit automático acima de 0,90; revisão em lote assíncrona |
| `material` | Data de vencimento, forma de pagamento, área | Commit automático acima de 0,97; abaixo, fila de revisão |
| `blocking` | Partes, CPF/CNPJ, valor do aluguel, índice, vigência, garantia, multa | **Sempre** revisão humana. Nenhum limiar dispensa. |

**Extração composta de contrato**: identificação das partes com resolução contra o cadastro existente (evitando o duplicado que o benchmark também combate), imóvel por endereço e matrícula, termos financeiros, índice, e **segmentação de cláusulas** com classificação e comparação contra o template padrão da organização. Cláusula atípica é sinalizada com o trecho e a divergência — inteligência jurídica, não apenas preenchimento de formulário.

**Métricas obrigatórias por tipo documental**: taxa de extração, taxa de correção humana por campo, precisão contra golden set, latência, custo por documento. Expostas em painel operacional. Regressão de precisão bloqueia deploy (12.4).

### 7.3 Inteligência contratual

Sobre o corpus contratual da organização: busca semântica por cláusula com filtro estrutural; comparação entre contratos; detecção de ausência de cláusula esperada; extração de obrigações com prazo, alimentando os monitores; e resposta a pergunta sobre cláusula **sempre com o trecho literal citado e o link para a página do documento**.

### 7.4 Copiloto analítico (V-03)

**Camada semântica explícita.** O agente consulta exclusivamente views curadas — `vw_rent_roll`, `vw_inadimplencia_aging`, `vw_repasse`, `vw_dre_gerencial`, `vw_vacancia`, `vw_reajustes_previstos`, `vw_carteira_por_beneficiario` — com dicionário de dados legível, métricas definidas uma única vez, e granularidade documentada. Acesso a tabela transacional é bloqueado por permissão de banco, não por instrução no prompt.

**Execução blindada**: conexão read-only dedicada, allowlist de views, `statement_timeout`, `LIMIT` compulsório, RLS herdando a identidade do usuário autenticado — o corretor pergunta e recebe apenas a própria carteira, sem que isso dependa do comportamento do modelo.

**Contrato de resposta.** Toda resposta numérica retorna obrigatoriamente: valor, SQL executado, período de referência, versão do modelo semântico, contagem de linhas e data de última atualização dos dados. Resposta sem esse conjunto não é renderizada.

**Recusa calibrada.** Pergunta não respondível pelo modelo de dados produz recusa explícita com indicação do que falta. Aproximação silenciosa é a falha mais grave possível nesta superfície.

**Ferramentas além da consulta**: cálculo de reajuste em `dry-run`, simulação de cenário (7.6), geração de exportação, criação de rascunho de tarefa. O copiloto atua, mas dentro de ferramentas tipadas com permissão verificada.

### 7.5 Monitores proativos (V-04)

Motor de regras declarativas avaliado em janela definida, produzindo `Pendencia` com severidade, prazo, ação sugerida e artefato pronto. **A detecção é determinística; o LLM apenas redige a comunicação.** Isso torna o monitor testável e o alerta confiável.

Catálogo inicial:

| Monitor | Condição | Ação proposta |
|---|---|---|
| Janela renovatória | Contrato não residencial entre 12 e 6 meses do término | Minuta de notificação ao locatário; alerta de perda do direito |
| Revisional | Vigência ≥ 3 anos e MTM gap ≤ −15% | Comparativo de mercado e minuta de proposta de revisão |
| Índice ausente | Aniversário em ≤ 5 dias sem publicação | Bloqueio do reajuste, notificação, opção de defasagem alternativa |
| Deterioração de pagamento | Atraso médio crescente em 3 competências, ainda sem inadimplência | Contato preventivo e revisão do perfil de risco |
| Garantia expirando | Seguro-fiança ou fiança vencendo em ≤ 60 dias | Solicitação de renovação e bloqueio de renovação contratual |
| Vago custoso | Vacância > 90 dias e carrego no decil superior | Revisão de preço com comparativo de mercado |
| Concentração | Locatário único > 20% da receita | Alerta de risco de concentração ao comitê |
| Divergência de repasse | Repasse divergindo > 5% do padrão histórico | Bloqueio e exigência de conferência |
| Documento vencido | Certidão, habite-se ou apólice expirados | Fila documental com responsável e prazo |
| Fatura não conciliada | Transação órfã há > 15 dias | Fila de tratamento |

### 7.6 Simulação (V-05)

Executa o motor de reajuste, a cascata e as métricas em memória, sem persistir efeito. Cenários mínimos:

- Substituição de índice em subconjunto de contratos, com projeção de receita a 12 e 24 meses.
- Trajetórias alternativas de IPCA e IGP-M — determinística, e com banda de sensibilidade sobre trajetórias fornecidas.
- Impacto de vacância de um ativo ou grupo, incluindo carrego.
- Renovação a preço de mercado versus manutenção do contratado.
- Alteração de taxa de administração sobre a receita da administradora.
- Fluxo de caixa projetado com curva de inadimplência histórica aplicada.

Saída com valores, `Calculation` sintéticas navegáveis, e exportação. Cenário salvo, versionado e comparável contra o realizado posteriormente.

### 7.7 Redação assistida

Minuta de aditivo, notificação extrajudicial, carta de cobrança, comunicado de reajuste, proposta de revisão, resposta a contestação. Sempre a partir de template da organização, com dados injetados do sistema e **diff visível** entre o template e o texto gerado. Estado inicial é sempre rascunho; envio exige ação humana explícita.

### 7.8 Guardrails e avaliação

- **Isolamento de dado pessoal.** Documento com dado sensível segue a política de residência definida na Seção 15, item 10. Redação de PII antes do envio ao provedor quando a base legal não amparar o tratamento externo.
- **Injeção de prompt.** Conteúdo de documento e de e-mail é dado, nunca instrução. Delimitação estrutural, e validação de que a saída não contém instrução executável.
- **Orçamento.** Teto de custo por organização e por operação, com degradação para modelo menor e alerta antes do bloqueio.
- **Suíte de avaliação** em `evals/`: golden set de ao menos 50 contratos reais anonimizados por tipo documental; conjunto de 100 perguntas do copiloto com resposta de referência verificada em SQL; casos adversariais de extração (documento escaneado torto, contrato com aditivos anexos, cláusula manuscrita). Executada em CI. **Regressão acima do limiar bloqueia merge.**

---

## 8. Interface e experiência

### 8.1 Direção de design

**Conceito: instrumento de registro.** A referência visual não é o SaaS genérico, e sim a precisão do assento cartorial combinada à densidade de um terminal de mesa. O sistema é consultado por sócios que precisam defender números perante terceiros — a interface deve comunicar exatidão e procedência, não entusiasmo.

**Tokens de cor**

```
--paper     #FAFAF8   fundo primário, off-white de baixa temperatura
--surface   #FFFFFF   cartões e superfícies elevadas
--ink       #12161C   texto principal
--slate     #5B6572   texto secundário e rótulos
--rule      #E2E4E1   hairlines; a estrutura vem da régua, não da sombra
--verdigris #1F6F63   primária; ação, valor derivado, confirmação
--brass     #A67C2E   procedência extraída; pendência de verificação
--vermilion #B03A2E   inadimplência, erro, prazo perdido
```

Semântica cromática rígida: **cor codifica procedência e risco, nunca hierarquia estética**. `--brass` significa exclusivamente "originado de extração, não verificado". `--verdigris` significa "derivado por cálculo rastreável". Ausência de marcação significa entrada manual. O usuário aprende a ler a origem do dado perifericamente, sem legenda.

**Tipografia**

- Display, restrito a títulos de seção e ao valor-âncora de cada tela: **Newsreader** — serifa de texto com contraste moderado, referência ao documento.
- Interface e corpo: **Geist Sans**.
- Dados, tabelas, identificadores e toda cifra monetária: **Geist Mono** com `font-variant-numeric: tabular-nums`. **Numeral proporcional em coluna monetária é defeito de interface** — impede a comparação visual de ordem de grandeza que é a razão de existir da tabela.

Escala: 12 / 13 / 15 / 18 / 24 / 32 / 48. Interface opera predominantemente em 13 e 15.

**Layout.** Grade de 4px. Densidade alternável (compacta / confortável) com persistência por usuário. Estrutura por régua de 1px em `--rule`; sombra reservada a elementos genuinamente flutuantes. Raio de canto de 4px — presente, discreto.

**Movimento.** Transições de 120–180ms com `ease-out`, exclusivamente em mudança de estado que o usuário provocou. Nenhuma animação decorativa, nenhum efeito de entrada em scroll. `prefers-reduced-motion` respeitado integralmente.

### 8.2 Elemento assinatura: a fita de derivação

**Qualquer número derivado é clicável.** O clique abre um painel lateral persistente — a *fita de derivação* — que exibe, em coluna vertical de razão:

```
R$ 12.847,30    aluguel · Av. Paulista 1000 · cj. 904 · competência 06/2026
─────────────────────────────────────────────────────────────
  base contratual                    R$ 11.200,00   ← Aditivo #14, cl. 3ª  [ver]
  reajuste IPCA 12m acumulado             1,0982    ← 12 publicações       [expandir]
      jun/25  0,24%   jul/25  0,26%   ago/25  0,11%   ...
      fonte IBGE/SIDRA · coletado 10/06/2026 09:12 · publicação #8842
  valor reajustado                   R$ 12.299,84   ← fórmula
                                                       lease.readjustment.accumulated_index v2.1.0
  condomínio (encargo repassado)      R$   480,00   ← Fatura condomínio 06/2026  [ver documento]
  IPTU parcela 6/10                   R$   206,67   ← Carnê IPTU 2026 exercício  [ver documento]
  multa por atraso                    R$     0,00
  ─────────────────────────────────────────────────
  total                              R$ 12.986,51
```

Cada linha navega até sua origem — cláusula do aditivo, publicação do índice com a fonte e o horário de coleta, documento com destaque na página e coordenada de onde o valor foi extraído. A fita responde, em segundos e sem intermediação humana, à contestação que o mercado hoje resolve refazendo a planilha.

Este é o elemento em que a plataforma investe sua ousadia. Todo o restante da interface permanece disciplinado.

### 8.3 Arquitetura de informação

```
Início              inbox de pendências · o que exige ação hoje
Portfólio           imóveis · unidades · avaliações · documentação · vacância
Contratos           locação · administração · venda · fornecedor · aditivos
Pessoas             locadores · locatários · fiadores · corretores · fornecedores
Financeiro          a receber · a pagar · repasses · conciliação · despesas
                    cartões · orçamento · fechamento
Documentos          fila de revisão · biblioteca · schemas de extração
Operações           vistorias · chamados · CRM · agenda
Jurídico            processos · notificações · prazos
Análise             painéis · rent roll · simulador · exportações
Configuração        organização · entidades · usuários · permissões · plano de contas
                    templates · índices · regras · integrações
```

Navegação lateral fixa, colapsável, com contador de pendência por seção. Barra superior reservada a: seletor de `LegalEntity`, busca global, paleta de comandos e notificações.

### 8.4 Padrões de interação transversais

**Paleta de comandos (`⌘K` / `Ctrl+K`)** — superfície primária de operação para usuário experiente. Unifica: navegação, ação ("gerar cobranças de julho", "abrir contrato 142"), busca de entidade, e pergunta em linguagem natural, que escala para o copiloto quando não houver correspondência determinística.

**Padrão lista → inspetor.** Registro abre em painel lateral sobreposto à listagem, preservando contexto e filtros. Navegação por `j`/`k` entre registros com o inspetor aberto. Página dedicada reservada a entidades que exigem trabalho prolongado — contrato e imóvel.

**Visões salvas.** Todo filtro, ordenação, agrupamento e seleção de colunas é nomeável, persistível, compartilhável e definível como padrão pessoal. Nenhum usuário deve reconstruir manualmente a mesma visão duas vezes.

**Ação em massa.** Seleção por checkbox, `Shift` para intervalo, e seleção da consulta inteira além da página visível. Barra de ação fixa exibindo contagem, prévia do efeito e valor total afetado. Operação transacional com desfazer disponível por 30 segundos e reversão auditada depois disso (P-10).

**Edição inline com autosave.** Campo editável no local, salvo em blur com atualização otimista, reversão visível em caso de falha, e indicador discreto de persistência. Formulário longo salva rascunho continuamente; nenhum trabalho se perde por navegação ou queda de sessão.

**Linha do tempo unificada.** Toda entidade de peso — contrato, imóvel, pessoa — possui aba de histórico consolidando alterações auditadas, documentos, comunicações enviadas, lançamentos financeiros, pendências e ações de agente, em ordem cronológica única com filtro por tipo.

**Teclado como interface primária.** `⌘K` paleta · `/` busca · `g` + inicial para navegação de seção · `j`/`k` movimentação em lista · `Enter` abrir · `e` editar · `x` selecionar · `⌘Enter` confirmar · `Esc` fechar · `?` mapa de atalhos. Todo atalho é descoberto pela paleta, não por memorização.

### 8.5 Especificação de telas

**Início — inbox de pendências.** Não é um painel de gráficos. É uma fila de trabalho ordenada por criticidade e prazo, agrupada por natureza: documentos aguardando verificação, conciliações abertas, reajustes a homologar, contratos em janela crítica, repasses pendentes, cobranças em régua. Cada item exibe entidade, prazo, responsável, e **ação primária executável sem sair da fila**. O gestor abre o sistema e vê o que precisa fazer, não o que aconteceu.

**Portfólio.** Alternância entre tabela densa, cartões e mapa. Colunas: unidade, endereço, tipologia, área, status, contrato vigente, locatário, aluguel, MTM gap, dias de vacância, próximo evento. Filtro facetado com contagem por faceta. Semáforo de vigência conforme P-12. Agrupamento por `LegalEntity`, tipologia ou região com subtotais.

**Imóvel.** Cabeçalho com identificação, status e valor-âncora. Abas: Principal · Características · Dimensões · Titularidade (com fração ideal e vigência) · Valores e avaliações (série temporal com gráfico) · Concessionárias · Encargos recorrentes · Documentação (matriz de tipo obrigatório × status × validade, com responsável e prazo) · Contratos (histórico completo) · Financeiro (P&L do ativo, NOI, carrego) · Vistorias · Chamados · Histórico.

**Contrato.** Cabeçalho com partes, unidade, vigência, valor vigente e estado, mais **linha do tempo horizontal** marcando início, reajustes aplicados e projetados, janelas legais (art. 51, art. 19), término e eventos de inadimplência. Abas: Principal · Partes e beneficiários · Financeiro · Cláusulas (texto segmentado com classificação e sinalização de atipicidade, vinculado ao documento) · Garantia · Aditivos (com diff) · Movimentações · Documentos · Histórico.

Cada campo exibe seu chip de procedência. Campo extraído não verificado é destacado em `--brass` e agrupado em um contador fixo — *"7 campos aguardando verificação"* — com fluxo dedicado de revisão sequencial.

**Revisor documental.** Painel dividido: documento renderizado à esquerda com destaque na região citada; formulário de campos extraídos à direita, ordenado por criticidade decrescente. Para cada campo: valor extraído, confiança, valor atual, e ações aceitar / corrigir / rejeitar. Navegação por `Tab` com rolagem automática do documento até a citação correspondente. Contador de progresso e ação de aceitar todos os campos de baixa criticidade acima do limiar. Divergência entre extraído e digitado exibida lado a lado antes da confirmação.

**Financeiro — movimentações.** Tabela virtualizada com totalizadores fixos no rodapé refletindo o filtro aplicado. Colunas configuráveis. Baixa em massa. Cada valor abre a fita de derivação. Exportação preservando filtro e colunas.

**Conciliação.** Duas colunas — transações importadas e lançamentos previstos —, com sugestões de vínculo ordenadas por score e critérios acionados explicitados. Vínculo por arrastar ou por teclado. Vínculo múltiplo, parcial e desmembramento suportados. Órfãos em fila própria com ação de criar lançamento a partir da transação. Barra de progresso da competência: conciliado, pendente, divergente.

**Cartões.** Fatura com transações classificadas, indicador de confiança da classificação, agrupamento por conta e por centro de custo, e rateio inline. Total classificado versus total da fatura sempre visível — a fatura só fecha com diferença zero.

**Repasse.** Por competência e beneficiário. Cascata expandida linha a linha, cada uma com sua derivação. Prévia do demonstrativo em PDF idêntico ao que o proprietário receberá. Aprovação individual ou em lote com registro de responsável.

**Painéis.** Vigência com semáforo, orçado × realizado, vacância física e financeira, distribuição por índice, por forma de pagamento e por dia de vencimento, aging de inadimplência, rent roll, WALT, MTM gap. Todo gráfico com drill-down até o registro individual e exportação em PNG, CSV e XLSX (P-22). Nenhuma métrica é computada no cliente; todas vêm da camada semântica.

**Simulador.** Seleção do escopo, definição do cenário, execução, e comparação lado a lado contra a linha de base com delta absoluto e relativo por competência. Cenário nomeável, salvável e comparável ao realizado posteriormente.

**Copiloto.** Painel lateral invocável de qualquer tela, com contexto da tela corrente pré-carregado. Resposta apresentada com: valor em destaque, gráfico quando aplicável, e bloco de procedência colapsado contendo SQL, período, versão do modelo semântico e contagem de linhas. Botões de exportar, salvar como visão e converter em monitor recorrente. Ausência de resposta é comunicada como tal, com indicação do que falta no modelo de dados.

### 8.6 Estados

**Vazio.** Convite à ação, com a ação disponível no próprio estado. Portfólio vazio oferece cadastro manual e importação de planilha lado a lado. Nunca ilustração decorativa sem próximo passo.

**Carregamento.** Skeleton com a geometria real do conteúdo. Consulta acima de 2s exibe progresso nomeado. Nunca spinner sobre a tela inteira em navegação.

**Erro.** Declara o que falhou, o efeito sobre o dado e a ação corretiva. Erro de importação lista as linhas afetadas com o motivo e permite correção sem reiniciar o processo. Sem pedido de desculpas, sem código sem tradução, sem vaguidade.

**Parcial.** Processamento incompleto exibe o que já está disponível e o que ainda falta, com estimativa. Ingestão de cem contratos apresenta resultados à medida que concluem.

### 8.7 Qualidade transversal

WCAG 2.1 AA, com foco visível em todo elemento interativo e navegação completa por teclado. Contraste mínimo verificado em CI. Interface em pt-BR com i18n estruturado desde o primeiro commit. LCP abaixo de 2,0s e INP abaixo de 200ms nas telas de listagem. Tabela virtualizada acima de 200 linhas. Portais de proprietário e locatário responsivos até 375px; ambiente de gestão priorizando 1440px, funcional a partir de 1024px.

---

## 9. Requisitos não funcionais

**Escala alvo:** 50.000 unidades, 30.000 contratos ativos, 500.000 movimentações por competência, 200 usuários simultâneos, 10.000 documentos por mês. Consulta de listagem com filtro em p95 abaixo de 300ms. Fechamento de competência de 30.000 contratos em menos de 15 minutos.

**Disponibilidade** 99,5% em janela mensal. Degradação de IA não degrada operação. **RPO ≤ 15 minutos, RTO ≤ 2 horas**, com teste de restauração trimestral documentado — backup não testado não é backup.

**Migrations** reversíveis e sem downtime; expand-migrate-contract obrigatório em alteração destrutiva.

---

## 10. Segurança e conformidade

**LGPD.** Inventário de dados pessoais com base legal declarada por finalidade. Documento processado, dado tratado, finalidade e retenção registrados. Atendimento a requisição de titular. Política de retenção com rotina automática de anonimização. **Envio de conteúdo documental a provedor externo de LLM é decisão explícita, registrada, e sujeita à Seção 15, item 10.**

**Controles.** Criptografia em repouso para documentos e campos sensíveis; TLS 1.3 em trânsito; URLs pré-assinadas de curta expiração e escopo único; validação de upload por magic bytes com varredura antivírus; rate limiting; proteção contra enumeração; segregação de funções entre quem lança e quem aprova pagamento; alçada por valor.

**Auditoria** append-only sobre toda leitura e escrita de dado pessoal e financeiro, com retenção mínima de cinco anos e exportação em formato verificável.

**Documentos assinados** em bucket com Object Lock e retenção legal — imutabilidade probatória.

---

## 11. Integrações

Boleto e Pix (CNAB 240/400, API bancária, webhook de liquidação) · Open Finance para extrato e iniciação · Assinatura eletrônica com trilha de evidências e verificação de integridade do assinado · NFS-e municipal · Consulta de CEP e enriquecimento de CNPJ · Índices via BCB/SGS e IBGE/SIDRA · WhatsApp Business API e e-mail transacional com evidência de entrega · Exportação contábil no formato do escritório · Webhooks de saída e API pública versionada.

Toda integração: circuit breaker, retry com backoff, timeout explícito, e modo degradado declarado.

---

## 12. Estratégia de testes

1. **Unitário de domínio** — máquinas de estado e invariantes, sem infraestrutura.
2. **Property-based (fast-check)** sobre todo cálculo monetário: reajuste, prorata, mora, cascata, rateio. Propriedades a verificar: soma dos rateios iguala o total sob qualquer fração; reajuste é monotônico no fator; imputação de pagamento nunca produz saldo negativo; arredondamento não cria nem destrói centavo agregado.
3. **Integração com Testcontainers** — repositórios, RLS, constraints, triggers de auditoria.
4. **Avaliação de IA** — golden sets versionados com limiar de regressão bloqueante em CI (7.8).
5. **E2E (Playwright)** dos oito fluxos de aceite da Seção 14, incluindo caminhos de exceção.
6. **Carga** — fechamento de competência no volume alvo; ingestão concorrente de 500 documentos.
7. **Segurança** — teste automatizado de RLS por papel; tentativa de escalada de privilégio; injeção de prompt via conteúdo documental.

Cobertura mínima de 85% em `finance`, `contracts`, `indices` e `intelligence`. Cobertura não é meta em si; a suíte de propriedades e o golden set são as garantias reais.

---

## 13. Roadmap

| Fase | Escopo | Gate |
|---|---|---|
| 0 | Scaffolding, Compose, CI, RLS multi-tenant, auditoria, catálogo de fórmulas e `Calculation` | Fórmula trivial persistindo derivação e renderizando fita |
| 1 | Identity, RBAC, sessões, MFA | Aceite 1 |
| 2 | Parties, assets, ownership, unidades, encargos recorrentes | CRUD completo com validações e testes |
| 3 | Documents, storage, pipeline de ingestão, revisor | Aceite 2 |
| 4 | Contracts, máquina de estados, campos híbridos, aditivos, assinatura | Aceite 3 |
| 5 | Indices, motor de reajuste, coleta automatizada | Aceite 6 |
| 6 | Finance I — plano de contas, razão, AR/AP, cobrança, repasse | Aceite 4 |
| 7 | Finance II — importação, classificação, conciliação, cartões | Aceite 5 |
| 8 | Camada semântica, painéis, copiloto | Aceite 7 |
| 9 | Monitores, simulador, redação assistida | Aceite 8 |
| 10 | Operações — vistorias, chamados, fornecedores, CRM | Fluxo operacional completo |
| 11 | Fiscal — IRRF, NFS-e, DIMOB, informes | DIMOB validado |
| 12 | Migração assistida, portais externos, IFRS 16 | Migração de portfólio real |
| 13 | Hardening — LGPD, pentest, DR, observabilidade, carga | RPO/RTO verificados em ensaio |

---

## 14. Critérios de aceite

1. Sócio autentica com MFA, seleciona `LegalEntity` e recebe fila de pendências acionáveis reais.
2. Upload de matrícula em PDF resulta em campos extraídos com citação de página verificável; campos `blocking` exigem verificação; imóvel persistido com procedência por campo.
3. Contrato gerado de template, com campos mistos manuais e extraídos, assinado eletronicamente, transitando para vigente com **bloqueio efetivo** quando houver campo `blocking` não verificado.
4. Competência gerada com encargos e prorata; boleto emitido; pagamento parcial liquidado com imputação correta; repasse produzido com cascata auditável e demonstrativo em PDF idêntico à tela.
5. Fatura de cartão em PDF importada, classificada, conciliada contra provisões; órfãos e duplicatas isolados; fatura fechada com diferença zero.
6. Aniversário contratual dispara reajuste; fita de derivação exibe as doze publicações de índice com fonte e horário de coleta; aditivo gerado. Publicação faltante **bloqueia** e notifica, sem estimar.
7. Pergunta em linguagem natural — *"inadimplência acima de 60 dias por beneficiário no último trimestre"* — retorna valor, SQL, período e versão do modelo; pergunta fora do modelo é recusada explicitamente.
8. Monitor detecta contrato não residencial na janela do art. 51 e entrega minuta de notificação; a trilha de auditoria reconstitui integralmente quem alterou o quê, quando e com base em qual documento.

---

## 15. Decisões em aberto

Apresente consolidadas na sessão zero, com recomendação, trade-off e custo de reversão.

1. **Perfil da operação:** administração de terceiros, patrimônio próprio, ou ambos desde o início? Define a prioridade entre repasse e IFRS 16.
2. **Volumetria real e horizonte de 24 meses.** Unidades, contratos ativos, movimentações por mês, usuários, documentos por mês.
3. **Estrutura societária.** Quantas `LegalEntity`? Sócios recebem repasse direto por contrato?
4. **Mix de receita** entre locação, venda e administração.
5. **Instituição bancária, convênio CNAB, uso de Pix e disponibilidade de API.**
6. **Provedor de assinatura eletrônica** e exigência de ICP-Brasil.
7. **Municípios de emissão de NFS-e.**
8. **Parâmetros contratuais padrão:** índice, defasagem, trava de deflação, multa, juros, política de proporcionalidade da multa rescisória, política de repasse (D+n) e tratamento de recebimento parcial.
9. **Legado a migrar:** formato, volume, disponibilidade de histórico financeiro e de contratos digitalizados.
10. **Provedor de LLM, residência de dados e base legal.** Documentos contêm dado pessoal; envio a API externa exige decisão registrada. Alternativa a avaliar: modelo local para extração de documento sensível e provedor externo apenas para redação e copiloto sobre dado agregado.
11. **Hospedagem e orçamento de infraestrutura.**
12. **Formato de exportação exigido pelo escritório contábil.**
13. **Portais externos** de proprietário e locatário: MVP ou fase posterior?
14. **Aluguel variável** está presente na carteira atual? Determina a prioridade de 5.6.
15. **Política de retenção de documento** após encerramento contratual, considerando prescrição e obrigação fiscal.
