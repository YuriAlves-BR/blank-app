# ADR-0003 — Multi-tenant por RLS com contexto de transação

- **Status:** aceito
- **Data:** 2026-08-07
- **Contexto normativo:** §3.3.7, §7.4 (execução blindada do copiloto), §12.7 (teste de RLS por papel)

## Contexto

§3.3.7 exige `organization_id` em toda tabela com RLS ativa, e consulta sem contexto de organização
retornando **vazio, não erro silencioso**. §7.4 vai além: o isolamento do copiloto deve ser garantido
pelo banco, *"não por instrução no prompt"* — se um agente LLM constrói SQL, o único ponto de
controle confiável é o `GRANT` e a `POLICY`.

O risco de implementação é conhecido e sutil: `SET app.organization_id` (sem `LOCAL`) persiste na
sessão da conexão e **vaza para a próxima requisição** que pegar a mesma conexão do pool. Com
pgbouncer em modo *transaction*, `SET` não-local é descartado ou reaproveitado de forma imprevisível.

## Decisão

1. **Toda tabela de negócio tem `organization_id NOT NULL`** com `ENABLE ROW LEVEL SECURITY` e
   `FORCE ROW LEVEL SECURITY` (o `FORCE` é o que impede o dono da tabela de contornar a política).
2. **Toda query roda dentro de uma transação.** O adaptador de persistência aplica, como primeira
   instrução da transação:
   ```sql
   SET LOCAL app.organization_id = $1;
   SET LOCAL app.user_id         = $2;
   SET LOCAL app.role            = $3;
   ```
   Nunca `SET` sem `LOCAL`. O helper `withTenant()` é o **único** caminho de acesso ao pool; o
   `Pool` cru não é exportado.
3. **Política padrão** usa `current_setting('app.organization_id', true)` — o segundo argumento
   `true` faz a função devolver `NULL` quando a variável não está definida, e a comparação
   `organization_id = NULL::uuid` é `NULL` ⇒ nenhuma linha visível. É exatamente o comportamento que
   §3.3.7 pede: vazio, não erro.
4. **Três roles distintos no banco:**
   - `app_rw` — aplicação. `SELECT/INSERT/UPDATE` conforme a tabela; sem `DELETE` em tabelas com
     soft delete; sem qualquer privilégio sobre `audit_log` além de `INSERT` via trigger.
   - `app_ro_semantic` — copiloto (§7.4). `GRANT SELECT` **apenas** sobre as views curadas
     `vw_*`; `REVOKE ALL` sobre todo o schema transacional; `statement_timeout` e
     `idle_in_transaction_session_timeout` fixados no `ALTER ROLE`.
   - `app_migrator` — dono do schema, usado somente pelo runner de migrations.
5. **Escopo por papel dentro da organização** (o corretor que vê apenas a própria carteira) é uma
   política adicional que lê `app.user_id` e `app.role`, não um filtro em `WHERE` da aplicação.
6. **Teste obrigatório** (§12.7): uma suíte de integração tenta, para cada tabela, ler linha de outra
   organização com `app.organization_id` de terceiro, sem o contexto, e com o contexto trocado no
   meio da mesma conexão física do pool. Falha em qualquer caso reprova o build.

## Consequências

**Positivas.** O isolamento não depende de nenhum `WHERE` escrito por desenvolvedor nem de nenhum
comportamento de modelo de linguagem. Um bug de aplicação vaza no máximo dados da própria organização.

**Negativas.** Toda leitura exige transação, inclusive `SELECT` simples — custo de round-trip
adicional por requisição. Políticas RLS entram no plano de consulta e podem inibir alguns planos;
exige `organization_id` na primeira posição dos índices compostos.

## Alternativas descartadas

- **Schema por tenant.** Isolamento mais forte, mas 200+ schemas tornam migration e `pg_dump`
  operacionalmente pesados e quebram consultas cross-tenant legítimas (métricas internas).
- **Filtro na aplicação.** Descartada: incompatível com §7.4, que exige a garantia no banco.
- **Banco por tenant.** Custo desproporcional ao perfil de cliente do produto.

## Critério de reversão

Migrar para schema-por-tenant se um cliente institucional exigir isolamento físico contratualmente.
Custo: alto (redistribuição de dados e reescrita do runner de migrations), mas o modelo lógico não
muda — `organization_id` continua presente.
