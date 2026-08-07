DROP TRIGGER IF EXISTS trg_calculation_step_immutable ON app.calculation_step;
DROP TRIGGER IF EXISTS trg_calculation_immutable ON app.calculation;
DROP TABLE IF EXISTS app.calculation_reference;
DROP TABLE IF EXISTS app.calculation_step;
DROP TABLE IF EXISTS app.calculation_key;
DROP TABLE IF EXISTS app.calculation;
DROP TABLE IF EXISTS app.formula;
DROP FUNCTION IF EXISTS app.reject_mutation();
