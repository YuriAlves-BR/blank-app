-- ---------------------------------------------------------------------------
-- 0018 · Janela de duplicidade como política, não como constante.
--
-- §6.5 exige "matching por chave composta com PESOS CONFIGURÁVEIS". A tolerância
-- de valor, a janela de data e os pesos já vinham de `reconciliation_policy`;
-- só a janela usada na detecção de duplicidade continuava embutida no código
-- (3 dias). Uma constante escondida num motor de conciliação é uma decisão
-- operacional tomada pelo programador em nome do operador.
--
-- O default de 3 dias é deliberadamente estreito: pagamento em duplicidade é
-- normalmente reenvio em poucas horas ou poucos dias. Janela larga transforma
-- cobrança legítima repetida (duas parcelas de mesmo valor no mês) em falso
-- positivo, e falso positivo em fila de conciliação é ruído que faz o operador
-- parar de olhar.
-- ---------------------------------------------------------------------------

ALTER TABLE app.reconciliation_policy
  ADD COLUMN duplicate_window_days int NOT NULL DEFAULT 3
    CONSTRAINT ck_duplicate_window CHECK (duplicate_window_days BETWEEN 0 AND 60),
  ADD COLUMN duplicate_descriptor_similarity numeric(4,3) NOT NULL DEFAULT 0.600
    CONSTRAINT ck_duplicate_similarity
      CHECK (duplicate_descriptor_similarity BETWEEN 0 AND 1);

COMMENT ON COLUMN app.reconciliation_policy.duplicate_window_days IS
  'Distância máxima, em dias, entre dois movimentos idênticos para que a '
  'duplicidade seja SUSPEITADA (§6.5). Nunca decidida automaticamente.';
COMMENT ON COLUMN app.reconciliation_policy.duplicate_descriptor_similarity IS
  'Similaridade trigram mínima entre descritores para suspeitar duplicidade.';
