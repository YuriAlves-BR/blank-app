-- ---------------------------------------------------------------------------
-- 0020 · Regeração por GERAÇÃO, não por DELETE.
--
-- `app_rw` recebe SELECT, INSERT e UPDATE — jamais DELETE (§3.3.6). Isso não é
-- descuido de grant: é a política que impede que um caminho de código apague
-- histórico. Dois processos, porém, precisam ser reexecutáveis: a validação
-- prévia da DIMOB (§6.9) e a reconciliação da migração assistida (§6.1.5).
--
-- Em vez de abrir DELETE nessas tabelas, cada reexecução incrementa uma
-- GERAÇÃO e grava linhas novas. A leitura filtra pela geração corrente; as
-- anteriores permanecem consultáveis.
--
-- Isso não é só conformidade com a política de grants. Na DIMOB tem valor
-- probatório próprio: "em 12/03 validamos o exercício e havia três
-- inconsistências" é um fato que a Receita pode perguntar, e que um DELETE
-- teria apagado. Na migração, é o que permite mostrar ao operador que a segunda
-- passada de fato reduziu a fila — a evidência de que o trabalho dele surtiu
-- efeito, em vez de uma contagem que muda sem explicação.
-- ---------------------------------------------------------------------------

ALTER TABLE app.dimob_run    ADD COLUMN generation int NOT NULL DEFAULT 1;
ALTER TABLE app.dimob_record ADD COLUMN generation int NOT NULL DEFAULT 1;

COMMENT ON COLUMN app.dimob_run.generation IS
  'Incrementada a cada validação prévia. Os registros da geração corrente são '
  'os vigentes; os anteriores ficam consultáveis (§6.9).';

CREATE INDEX ix_dimob_record_generation
  ON app.dimob_record (dimob_run_id, generation);

ALTER TABLE app.migration_source ADD COLUMN generation int NOT NULL DEFAULT 1;
ALTER TABLE app.migration_record ADD COLUMN generation int NOT NULL DEFAULT 1;

COMMENT ON COLUMN app.migration_source.generation IS
  'Incrementada a cada reconciliação da fonte, para que a passada anterior '
  'continue comparável com a corrente (§6.1.5).';

-- O índice que serve a fila de trabalho precisa da geração, senão a fila
-- passaria a somar pendências já superadas por uma reexecução.
DROP INDEX app.ix_migration_record_block;
CREATE INDEX ix_migration_record_block
  ON app.migration_record (organization_id, migration_batch_id, generation, block, state);
