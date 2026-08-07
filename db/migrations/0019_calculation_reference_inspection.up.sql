-- ---------------------------------------------------------------------------
-- 0019 · `inspection` como tipo de referência de cálculo.
--
-- A apuração de danos do laudo comparativo (§6.8) é número derivado e portanto
-- produz uma `Calculation` (V-01). Suas referências apontam para as duas
-- vistorias que a originaram — é isso que permite ao locatário que contesta a
-- retenção da caução navegar da cifra até a foto datada do item.
--
-- A lista de tipos é deliberadamente FECHADA: referência a um tipo que o
-- sistema não sabe resolver produziria uma fita de derivação com um elo morto,
-- que é pior que nenhuma referência — dá aparência de procedência sem entregá-la.
-- ---------------------------------------------------------------------------

ALTER TABLE app.calculation_reference DROP CONSTRAINT calculation_reference_ref_type_check;
ALTER TABLE app.calculation_reference ADD CONSTRAINT calculation_reference_ref_type_check
  CHECK (ref_type IN (
    'index_publication','contract','contract_amendment','document',
    'receivable','charge_item','field_value','valuation','calculation',
    'configuration_set','property_unit','inspection'));
