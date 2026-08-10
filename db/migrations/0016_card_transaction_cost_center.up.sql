-- ---------------------------------------------------------------------------
-- 0016 · Centro de custo na transação de cartão.
--
-- Omissão de 0011: `classification_rule` e `classification_memory` já carregam
-- `cost_center_id`, mas a transação que elas classificam não tinha onde gravá-lo.
-- Na prática isso quebrava a confirmação humana (§6.5) e tornava impossível o
-- "agrupamento por conta e por centro de custo" exigido na tela de cartões (§8.5).
--
-- Expand-only: coluna nula, sem reescrita de linha, sem downtime (§9).
-- ---------------------------------------------------------------------------

ALTER TABLE app.card_transaction
  ADD COLUMN cost_center_id uuid REFERENCES app.cost_center(id);

COMMENT ON COLUMN app.card_transaction.cost_center_id IS
  'Centro de custo atribuído pela cascata de classificação (§6.5).';

-- A tela de cartão agrupa por centro de custo dentro de uma fatura.
CREATE INDEX ix_card_transaction_cost_center
  ON app.card_transaction (organization_id, cost_center_id)
  WHERE cost_center_id IS NOT NULL;
