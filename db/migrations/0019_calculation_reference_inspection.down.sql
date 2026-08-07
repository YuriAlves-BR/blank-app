-- Reversão: remove `inspection` da lista de tipos de referência. Linhas que já
-- usem o tipo impedem a reversão, e é o comportamento correto — reverter não
-- pode apagar silenciosamente a procedência de um cálculo já emitido.
ALTER TABLE app.calculation_reference DROP CONSTRAINT calculation_reference_ref_type_check;
ALTER TABLE app.calculation_reference ADD CONSTRAINT calculation_reference_ref_type_check
  CHECK (ref_type IN (
    'index_publication','contract','contract_amendment','document',
    'receivable','charge_item','field_value','valuation','calculation',
    'configuration_set','property_unit'));
