# Plataforma de Gestão Imobiliária e Patrimonial

Núcleo único que opera **dois regimes de titularidade simultaneamente** — administração de imóveis
de terceiros e patrimônio próprio — sem fork de código. Um mesmo imóvel pode ser próprio da holding,
de terceiro sob administração, ou alugado de terceiro pela organização (posição de locatário, com
tratamento IFRS 16). Isso não é módulo: é o enum `regime_titularidade`, que parametriza a cascata
financeira.

A tese do produto está numa frase: **nenhum número existe sem derivação recuperável**. Todo valor
computado é um objeto persistido com fórmula versionada, entradas referenciadas, publicação de índice
utilizada e cadeia navegável até o documento fonte. Qualquer número, em qualquer tela, abre sua
memória de cálculo completa em um clique.

## Documentos

| Documento | O que é |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) | Especificação-mestre + estado operacional e divergências aprovadas |
| [`docs/sessao-zero.md`](docs/sessao-zero.md) | **Leia antes de codificar.** Leitura crítica, contradições e lacunas da spec, as 15 decisões em aberto com recomendação e custo de reversão, diagramas de arquitetura e ER, sequenciamento revisado |
| [`docs/adr/`](docs/adr/) | Decisões estruturais, com alternativas descartadas e critério de reversão |
| [`docs/formulas/`](docs/formulas/) | Catálogo de fórmulas com notação, referência normativa e casos de teste |

## Estado

**Fase 0 concluída.** O que existe hoje, verificado contra PostgreSQL 16 real:

- **Derivação recuperável (V-01)** — `Calculation` como objeto de primeira classe, particionada,
  imutável no banco, com passos intermediários e referências navegáveis. Catálogo de nove fórmulas
  versionadas em semver, com FK do banco impedindo cálculo fora do catálogo.
- **Motor de reajuste (§5.2)** completo, inclusive a regra que define o produto: **publicação de
  índice faltante bloqueia**, devolve `409` com as competências ausentes e não estima nada.
- **Multi-tenant por RLS** com contexto por transação, verificado por teste que reusa o mesmo socket
  do pool para provar que o contexto não vaza.
- **Trilha de auditoria append-only** por trigger, com diff em JSONB, particionada, e privilégios que
  impedem qualquer papel da aplicação de alterá-la.
- **Invariantes no banco**, não na tela: fração ideal somando 1 por natureza de titularidade, vedação
  do art. 37 da Lei 8.245/91 como constraint de exclusão, periodicidade de reajuste ≥ 12 meses,
  partida dobrada, DV de CPF/CNPJ, campo `blocking` não verificado impedindo a transição para
  `vigente`.
- **Camada semântica** com views curadas e dicionário de dados; o role do copiloto tem `SELECT`
  **apenas** sobre elas — verificado por teste que confirma `permission denied` na tabela transacional.
- **Interface** com os tokens da §8.1, numerais tabulares em toda coluna monetária, chips de
  procedência, e a **fita de derivação** da §8.2 renderizando uma `Calculation` real com as doze
  publicações de índice, fonte e horário de coleta.

Fases 1 a 13 (pipeline documental, financeiro completo, conciliação, fiscal, copiloto, simulador,
portais) **não** foram construídas. O sequenciamento revisado está na Parte C da sessão zero.

## Como executar

```bash
pnpm install

# Banco: Docker Compose, ou um PostgreSQL 16 local
docker compose up -d db redis minio
psql -U postgres -d imob -f db/bootstrap/roles.sql   # roles do cluster, uma vez

cp .env.example .env
pnpm db:migrate      # migrations SQL reversíveis
pnpm db:partitions   # partições mensais dos próximos 12 meses
pnpm db:seed         # dados SINTÉTICOS, marcados como tal

pnpm dev             # api :3333 · web :3000
```

Depois do seed, o console imprime a URL da fita de derivação do reajuste que ele calculou de verdade
— não uma maquete: R$ 11.200,00 × IPCA 12m acumulado = R$ 12.314,62, com as doze publicações
referenciadas.

## Verificação

```bash
pnpm typecheck
pnpm test        # unitários + property-based (fast-check) + integração contra Postgres
pnpm db:verify   # aplica, REVERTE e reaplica cada migration
pnpm build
```

A suíte de propriedades verifica, sobre entradas arbitrárias, exatamente o que a §12.2 exige: a soma
dos rateios iguala o total sob qualquer fração; o reajuste é monotônico no fator; a imputação nunca
produz saldo negativo; o arredondamento não cria nem destrói centavo no agregado.

Nenhum teste toca a rede. Todas as integrações externas ficam atrás de porta, com implementação
`fake` determinística (ADR-0006).

## Estrutura

```
db/migrations     SQL puro, reversível, verificado no CI. O banco é a fonte de verdade do schema.
db/bootstrap      roles do cluster (superusuário, uma vez)
packages/core     domínio puro: Money em centavos, catálogo de fórmulas, FSM do contrato
packages/db       adaptador Postgres com RLS por transação, runner de migrations, repositórios
apps/api          NestJS hexagonal — domínio isolado de infraestrutura, portas e fakes
apps/web          Next.js App Router — tokens da §8.1 e a fita de derivação
docs/             sessão zero, ADRs, catálogo de fórmulas
```

## Divergências declaradas em relação à especificação

Registradas com justificativa e custo de reversão. Onde houver conflito, a sessão zero prevalece.

| Ref | Divergência | Onde |
|---|---|---|
| C-01 | Prisma descartado; migrations em SQL puro + Drizzle só como camada de tipos | ADR-0001 |
| C-02 | Arredondamento monetário default `half_up`, não half-even | ADR-0004 |
| C-03 | `FieldValue` admite atestação em lote na migração, sem a qual V-10 é inexequível | ADR-0005 |
| C-04 | `inadimplente` sai da FSM do contrato e vira atributo derivado | sessão zero A.1 |
| C-05 | Soma de fração ideal = 1 vale **por natureza**, não globalmente | sessão zero A.1 |
| C-06 | `--verdigris` exclusivo de procedência; ação primária em `--ink` | ADR-0008 |
| C-07 | Janela de acumulação do reajuste é `N = periodicidade`, não a constante 12 | sessão zero A.1 |
| §13 | Sequenciamento revisado em quatro pontos | sessão zero Parte C |

## Dados

Tudo que o seed cria é **sintético** e marcado com `is_synthetic = true`. Nenhuma publicação de
índice, tabela de IRRF ou documento aqui é real. §1.5 é a razão: parâmetro normativo vem de
configuração versionada com vigência, conferida por uma pessoa — nunca de constante de código.
