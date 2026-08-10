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

**Fases 0 a 13 entregues.** Os oito critérios de aceite da §14 são verificados na API **e na
interface**, por 274 testes e 14 fluxos E2E que sobem API e web de verdade.

- **Derivação recuperável (V-01)** — `Calculation` como objeto de primeira classe, particionada,
  imutável no banco, com passos intermediários e referências navegáveis. Catálogo de 16 fórmulas
  versionadas em semver, com FK do banco impedindo cálculo fora do catálogo.
- **Motor de reajuste (§5.2)** completo, inclusive a regra que define o produto: **publicação de
  índice faltante bloqueia**, devolve `409` com as competências ausentes e não estima nada.
- **Financeiro** — competência com prorata e encargos, instrumentos de cobrança, imputação de
  pagamento parcial, cascata de repasse linha a linha, importação e conciliação de extrato e fatura.
- **Fiscal (V-07)** — IRRF com memória de cálculo, NFS-e, DIMOB com validação prévia por registro,
  informe de rendimentos a partir das retenções efetivas.
- **Camada de inteligência** — extração com citação obrigatória e faixas de autonomia, copiloto que
  devolve o SQL executado e **recusa** o que o modelo não responde, monitores determinísticos,
  simulador e redação assistida.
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

Da fase 13 resta apenas o que exige ambiente provisionado: **teste de carga** no volume da §9 e
**ensaio de restauração** para comprovar RPO ≤ 15 min / RTO ≤ 2 h. O estado corrente e as
divergências aprovadas estão em [`CLAUDE.md`](CLAUDE.md).

## Como executar

Precisa de **Node 22+**, **pnpm 10+** e **Docker**. Rode no terminal da sua máquina, a partir da
raiz do repositório:

```bash
git clone -b claude/sistema-conforme-instrucoes-amudj9 https://github.com/YuriAlves-BR/blank-app
cd blank-app
pnpm install

docker compose up -d db redis minio  # o Compose já aplica db/bootstrap/roles.sql na criação
pnpm setup:dev                       # .env, build, migrations, partições e seed sintético
pnpm dev                             # api :3333 · web :3000
```

Abra <http://localhost:3000>. Não é preciso rodar `psql`: o `docker-compose.yml` monta
`db/bootstrap/` em `/docker-entrypoint-initdb.d`, então os três roles e a propriedade do banco são
provisionados quando o volume é criado. Se você usa um PostgreSQL 16 **local** em vez do Compose,
aí sim aplique o bootstrap uma vez, como superusuário:

```bash
psql -U postgres -d imob -f db/bootstrap/roles.sql
```

> Se o Compose já rodou antes desta versão, o volume antigo não tem a transferência de propriedade
> e as migrations falham com permissão negada. `docker compose down -v` recria o volume.

### Já tem outro projeto ocupando as portas?

Sintoma típico: `docker compose ps` vazio, contêineres em `Created`, e as migrations falhando com
**`password authentication failed`** — é o Postgres do OUTRO projeto respondendo na 5432. Descubra
quem ocupa o quê com `docker ps -a`, e defina no `.env` só o que precisar:

```bash
DB_PORT=5433
REDIS_PORT=6380
MINIO_PORT=9002
MINIO_CONSOLE_PORT=9003
WEB_PORT=3100
```

Ao mudar `DB_PORT`, mude também a porta nas três URLs `DATABASE_*` do mesmo arquivo. O Compose lê
essas variáveis do `.env` sozinho; o web e a API também.

Depois do seed, o console imprime a URL da fita de derivação do reajuste que ele calculou de verdade
— não uma maquete: R$ 11.200,00 × IPCA 12m acumulado = R$ 12.314,62, com as doze publicações
referenciadas.

## Verificação

```bash
pnpm typecheck
pnpm lint
pnpm test        # unitários + property-based (fast-check) + integração contra Postgres
pnpm coverage    # limiar POR MÓDULO da §12; reseeda o banco antes de medir
pnpm e2e         # Playwright: sobe API + web e percorre os fluxos de aceite
pnpm evals       # golden sets das superfícies de IA (§7.8)
pnpm db:verify   # aplica, REVERTE e reaplica cada migration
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
