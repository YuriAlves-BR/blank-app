# ADR-0001 — Migrations em SQL puro, Drizzle apenas como camada de tipos

- **Status:** aceito
- **Data:** 2026-08-07
- **Contexto normativo:** §3.1 ("Prisma ou Drizzle"), §3.3 (invariantes), §4.3 (fração ideal), §9 (migrations reversíveis, expand-migrate-contract)

## Contexto

As invariantes técnicas obrigatórias do projeto dependem de recursos do PostgreSQL que não são
expressáveis no schema declarativo do Prisma:

| Invariante | Recurso exigido |
|---|---|
| §3.3.2 — vigências sem sobreposição | `daterange` + `EXCLUDE USING gist` |
| §3.3.3 — trilha append-only com diff JSONB | `TRIGGER` + `REVOKE UPDATE/DELETE` |
| §3.3.7 — multi-tenant | `ROW LEVEL SECURITY` + `POLICY` |
| §4.3 — soma de fração ideal = 1 em qualquer instante | `CONSTRAINT TRIGGER ... DEFERRABLE` |
| L-06 (sessão zero) — volume de `Calculation` | `PARTITION BY RANGE` |

No Prisma, todos esses objetos vivem fora do schema declarativo, em `migration.sql` manual. O motor
de *diffing* do Prisma passa a considerá-los *drift* e propõe removê-los a cada `prisma migrate dev`
— um risco operacional recorrente sobre exatamente os objetos que garantem isolamento entre
tenants e imutabilidade da trilha.

## Decisão

1. O **banco é a fonte de verdade do schema**. Migrations são arquivos SQL numerados e versionados
   em `db/migrations/NNNN_nome.up.sql` + `NNNN_nome.down.sql`, aplicados por um *runner* próprio
   (`packages/db`) que registra cada aplicação em `schema_migrations` com checksum.
2. Toda migration é **reversível**. O `down` é executado no CI a cada PR (aplica → reverte →
   reaplica) e a ausência de `down` reprova o build.
3. Alteração destrutiva segue **expand-migrate-contract** em três migrations distintas, nunca em uma.
4. **Drizzle** é usado como *query builder* tipado e para inferência de tipos a partir de definições
   que espelham o SQL — nunca para gerar ou reconciliar o schema (`drizzle-kit push` proibido).
5. Um lint de migration (`pnpm db:lint`) reprova: `::date` direto sobre `timestamptz` (L-08),
   `float`/`double precision` em coluna monetária (§3.3.1), tabela de negócio sem
   `organization_id`/RLS (§3.3.7), e tabela de negócio sem as colunas de auditoria (§3.3.3).

## Consequências

**Positivas.** Nenhum recurso do PostgreSQL fica fora de alcance. Revisão de PR lê o SQL exato que
roda em produção. Reversibilidade é verificada, não prometida.

**Negativas.** Escrever SQL à mão é mais lento que anotar um schema declarativo, e a definição
Drizzle precisa ser mantida em sincronia com o SQL manualmente. Mitigação: teste de integração que
compara o schema introspectado do banco com as definições Drizzle e falha na divergência.

## Alternativas descartadas

- **Prisma** — descartada pelo conflito de *drift* descrito acima. Custo de adotar mesmo assim:
  manutenção permanente de uma lista de exclusão e risco de perda silenciosa de política RLS.
- **Drizzle Kit gerando migrations** — descartada: gera SQL para o subconjunto que conhece e ignora
  triggers, policies e particionamento, produzindo o mesmo problema em escala menor.
- **Atlas / Sqitch** — ferramentas adequadas, mas adicionam uma dependência externa ao ciclo de CI
  para um problema que ~150 linhas de *runner* resolvem. Reavaliar se o número de migrations passar
  de ~120.

## Critério de reversão

Reverter para um ORM que gere schema se, e somente se: (a) o projeto abandonar RLS em favor de
isolamento por schema/banco por tenant, **e** (b) a trilha de auditoria migrar de trigger para
aplicação. Enquanto (a) e (b) valerem, a reversão perde garantias e não deve ocorrer.
