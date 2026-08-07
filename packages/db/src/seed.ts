/**
 * Seed de desenvolvimento. TODOS os dados são SINTÉTICOS e marcados como tal
 * (§1.4) — `is_synthetic = true` em toda tabela que tem a coluna.
 *
 * O seed não se limita a inserir linhas: ele EXECUTA o motor de reajuste real e
 * persiste a `Calculation` resultante, de modo que a fita de derivação da §8.2
 * renderize uma derivação verdadeira, com as doze publicações de índice
 * referenciadas, e não uma maquete.
 */
import { CalculationEngine, accumulationWindow, loadRootEnv, registry } from '@imob/core';
import { CalculationRepository } from './calculation-repository.js';
import { Database } from './pool.js';
import { seedCatalog } from './seed-catalog.js';
import {
  SYNTHETIC_INDEX_SERIES,
  SYNTHETIC_IRRF_TABLE,
} from './seed-data.js';

const ORG = '00000000-0000-4000-8000-000000000001';
const LEGAL_ENTITY = '00000000-0000-4000-8000-000000000002';
const USER = '00000000-0000-4000-8000-000000000003';
const OWNER_A = '00000000-0000-4000-8000-000000000010';
const OWNER_B = '00000000-0000-4000-8000-000000000011';
const TENANT = '00000000-0000-4000-8000-000000000012';
const PROPERTY = '00000000-0000-4000-8000-000000000020';
const UNIT = '00000000-0000-4000-8000-000000000021';
const CONTRACT = '00000000-0000-4000-8000-000000000030';
const CONFIG_IRRF = '00000000-0000-4000-8000-000000000040';

// Documentos sintéticos com dígito verificador válido — o banco recusa inválidos.
const CPF_A = '52998224725';
const CPF_B = '11144477735';
const CNPJ_TENANT = '11222333000181';
const CNPJ_ORG = '19131243000197';

loadRootEnv();
const url = process.env.DATABASE_URL ?? 'postgres://app_rw:dev@127.0.0.1:5432/imob';
const adminUrl =
  process.env.DATABASE_MIGRATOR_URL ?? 'postgres://app_migrator:dev@127.0.0.1:5432/imob';

const admin = new Database({ connectionString: adminUrl });
const db = new Database({ connectionString: url });
const engine = new CalculationEngine(registry);
const calculations = new CalculationRepository();

async function main(): Promise<void> {
  // `FORCE ROW LEVEL SECURITY` vale inclusive para o dono da tabela — a criação
  // da própria organização precisa do contexto já apontando para ela, e a
  // política `id = current_organization()` valida o INSERT. É o comportamento
  // desejado: nem o migrator escreve fora de um tenant declarado.
  await admin.withTenant({ organizationId: ORG, userId: USER, actorKind: 'migration' }, async (tx) => {
    await tx.query(
      `INSERT INTO app.organization (id, slug, legal_name, is_synthetic)
       VALUES ($1, 'imob-demo', 'Imobiliária Demonstração LTDA (SINTÉTICO)', true)
       ON CONFLICT (id) DO NOTHING`,
      [ORG],
    );
    await calculations.syncCatalog(tx, registry.list());

    // Publicações de índice: globais, sem organization_id.
    for (const [code, publications] of Object.entries(SYNTHETIC_INDEX_SERIES)) {
      const idx = await tx.one<{ id: string }>(
        'SELECT id FROM app.economic_index WHERE code = $1',
        [code],
      );
      for (const p of publications) {
        await tx.query(
          `INSERT INTO app.index_publication
             (economic_index_id, competence, value_percent, published_at, collected_at,
              source, source_payload, is_synthetic)
           SELECT $1, $2::date, $3, $2::date + interval '9 days', now(), $4, '{"synthetic":true}'::jsonb, true
            WHERE NOT EXISTS (
              SELECT 1 FROM app.index_publication
               WHERE economic_index_id = $1 AND competence = $2::date AND superseded_at IS NULL)`,
          [idx.id, p.competence, p.valuePercent, code === 'IPCA' ? 'IBGE/SIDRA' : 'BCB/SGS'],
        );
      }
    }
  });

  await db.withTenant({ organizationId: ORG, userId: USER, actorKind: 'migration' }, async (tx) => {
    await tx.query(
      `INSERT INTO app.legal_entity (id, organization_id, kind, legal_name, tax_id, tax_regime, is_synthetic)
       VALUES ($1,$2,'pj','Holding Demonstração SPE LTDA (SINTÉTICO)',$3,'presumido',true)
       ON CONFLICT (id) DO NOTHING`,
      [LEGAL_ENTITY, ORG, CNPJ_ORG],
    );
    await tx.query(
      `INSERT INTO app.app_user (id, organization_id, email, display_name, status, is_synthetic)
       VALUES ($1,$2,'socio@demo.invalid','Sócio Demonstração','active',true)
       ON CONFLICT (id) DO NOTHING`,
      [USER, ORG],
    );

    // Parties: dois locadores PF em copropriedade e um locatário PJ.
    for (const [id, doc, name, kind] of [
      [OWNER_A, CPF_A, 'Ana Proprietária (SINTÉTICO)', 'pf'],
      [OWNER_B, CPF_B, 'Bruno Proprietário (SINTÉTICO)', 'pf'],
      [TENANT, CNPJ_TENANT, 'Locatária Comercial LTDA (SINTÉTICO)', 'pj'],
    ] as const) {
      await tx.query(
        `INSERT INTO app.party (id, organization_id, kind, tax_id, legal_name, tax_regime, is_synthetic)
         VALUES ($1,$2,$3,$4,$5,$6,true) ON CONFLICT (id) DO NOTHING`,
        [id, ORG, kind, doc, name, kind === 'pf' ? 'pf' : 'presumido'],
      );
    }

    await tx.query(
      `INSERT INTO app.property
         (id, organization_id, code, registry_number, registry_office, jurisdiction,
          address, typology, regime_titularidade, operational_status, is_synthetic)
       VALUES ($1,$2,'IM-0001','98.442','2º RI São Paulo','São Paulo',
               $3::jsonb,'laje','terceiro_administrado','ativo',true)
       ON CONFLICT (id) DO NOTHING`,
      [
        PROPERTY,
        ORG,
        JSON.stringify({
          logradouro: 'Av. Paulista, 1000',
          municipio: 'São Paulo',
          uf: 'SP',
          cep: '01310100',
        }),
      ],
    );
    await tx.query(
      `INSERT INTO app.property_unit
         (id, organization_id, property_id, code, label, floor, leasable_area_m2, status, is_synthetic)
       VALUES ($1,$2,$3,'cj. 904','Conjunto 904','9',182.5,'locado',true)
       ON CONFLICT (id) DO NOTHING`,
      [UNIT, ORG, PROPERTY],
    );

    // Copropriedade 60/40. O trigger deferido exige soma exatamente 1 (§4.3).
    for (const [party, fraction] of [
      [OWNER_A, '0.600000'],
      [OWNER_B, '0.400000'],
    ] as const) {
      await tx.query(
        `INSERT INTO app.ownership
           (organization_id, property_id, party_id, nature, ideal_fraction, valid_range)
         SELECT $1,$2,$3,'plena',$4::numeric, daterange('2019-01-01', NULL, '[)')
          WHERE NOT EXISTS (
            SELECT 1 FROM app.ownership WHERE property_id = $2 AND party_id = $3)`,
        [ORG, PROPERTY, party, fraction],
      );
    }

    await tx.query(
      `INSERT INTO app.valuation
         (organization_id, property_unit_id, valued_on, amount_cents, method, source,
          responsible, market_rent_cents)
       SELECT $1,$2,'2026-03-31',420000000,'renda','Laudo interno (SINTÉTICO)','Equipe de análise',1450000
        WHERE NOT EXISTS (SELECT 1 FROM app.valuation WHERE property_unit_id = $2)`,
      [ORG, UNIT],
    );

    // Tabela de IRRF como configuração versionada (§1.5), pendente de conferência.
    await tx.query(
      `INSERT INTO app.configuration_set
         (id, organization_id, namespace, version, payload, valid_range,
          is_synthetic, requires_confirmation, legal_basis)
       VALUES ($1,$2,'tax.irrf.table',$3,$4::jsonb,daterange($5::date, NULL, '[)'),true,true,$6)
       ON CONFLICT (id) DO NOTHING`,
      [
        CONFIG_IRRF,
        ORG,
        SYNTHETIC_IRRF_TABLE.version,
        JSON.stringify(SYNTHETIC_IRRF_TABLE),
        SYNTHETIC_IRRF_TABLE.validFrom,
        SYNTHETIC_IRRF_TABLE.legalBasis,
      ],
    );

    // Contrato de locação não residencial, vigente desde 06/2023.
    await tx.query(
      `INSERT INTO app.contract
         (id, organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
          state, valid_range, is_synthetic)
       VALUES ($1,$2,$3,'LOC-0142','lease',$4,$5,'vigente',
               daterange('2023-06-01','2028-05-31','[]'),true)
       ON CONFLICT (id) DO NOTHING`,
      [CONTRACT, ORG, LEGAL_ENTITY, UNIT, PROPERTY],
    );
    await tx.query(
      `INSERT INTO app.lease_terms
         (contract_id, organization_id, base_rent_cents, current_rent_cents, index_code,
          readjust_period_months, index_lag_months, deflation_floor, readjust_base,
          rounding_policy, anniversary_month, last_readjusted_on, due_day, grace_days,
          late_penalty_percent, late_interest_month_pct, purpose, activity_sector,
          termination_penalty_months, termination_proportional)
       VALUES ($1,$2,1120000,1120000,'IPCA',12,2,true,'ultimo_reajustado',
               'half_up',6,'2025-06-01',10,0,10,1,'nao_residencial','Serviços de tecnologia',3,true)
       ON CONFLICT (contract_id) DO NOTHING`,
      [CONTRACT, ORG],
    );

    for (const [party, role] of [
      [OWNER_A, 'locador'],
      [OWNER_B, 'locador'],
      [TENANT, 'locatario'],
    ] as const) {
      await tx.query(
        `INSERT INTO app.contract_party (organization_id, contract_id, party_id, role)
         VALUES ($1,$2,$3,$4) ON CONFLICT (contract_id, party_id, role) DO NOTHING`,
        [ORG, CONTRACT, party, role],
      );
    }

    // Beneficiários com percentuais que somam 1 e resíduo determinístico (P-08).
    for (const [party, pct, residual] of [
      [OWNER_A, '0.600000', true],
      [OWNER_B, '0.400000', false],
    ] as const) {
      await tx.query(
        `INSERT INTO app.contract_beneficiary
           (organization_id, contract_id, party_id, distribution_kind, percent,
            receives_residual, tax_regime, bank_account)
         SELECT $1,$2,$3,'percentual',$4::numeric,$5,'pf','{"banco":"000","agencia":"0001","conta":"SINTETICO"}'::jsonb
          WHERE NOT EXISTS (
            SELECT 1 FROM app.contract_beneficiary WHERE contract_id = $2 AND party_id = $3)`,
        [ORG, CONTRACT, party, pct, residual],
      );
    }

    // Uma única garantia vigente — a vedação do art. 37 é constraint de exclusão.
    await tx.query(
      `INSERT INTO app.guarantee
         (organization_id, contract_id, kind, amount_cents, valid_range, analysis_state, policy_number)
       SELECT $1,$2,'seguro_fianca',3360000,daterange('2023-06-01','2026-09-30','[]'),'aprovada','APOLICE-SINTETICA-001'
        WHERE NOT EXISTS (SELECT 1 FROM app.guarantee WHERE contract_id = $2)`,
      [ORG, CONTRACT],
    );

    // Procedência por campo (§4.5). Mistura deliberada de origens para que a
    // interface exiba os três chips: derivado, extraído-não-verificado e manual.
    const fields: Array<[string, unknown, string, string, number | null, boolean]> = [
      ['base_rent', 1120000, 'extracted', 'blocking', 0.987, true],
      ['index_code', 'IPCA', 'extracted', 'blocking', 0.994, true],
      ['valid_range', '2023-06-01/2028-05-31', 'manual', 'blocking', null, true],
      ['locatario', 'Locatária Comercial LTDA (SINTÉTICO)', 'manual', 'blocking', null, true],
      ['locador', 'Ana Proprietária (SINTÉTICO)', 'manual', 'blocking', null, true],
      ['guarantee_kind', 'seguro_fianca', 'manual', 'blocking', null, true],
      ['late_penalty_percent', 10, 'extracted', 'blocking', 0.972, true],
      ['due_day', 10, 'extracted', 'material', 0.981, false],
      ['index_lag_months', 2, 'extracted', 'material', 0.943, false],
      ['readjust_period_months', 12, 'extracted', 'material', 0.996, true],
      ['purpose', 'nao_residencial', 'extracted', 'material', 0.988, true],
      ['activity_sector', 'Serviços de tecnologia', 'extracted', 'low', 0.912, false],
    ];
    for (const [key, value, source, criticality, confidence, verified] of fields) {
      const extracted = source === 'extracted';
      await tx.query(
        `INSERT INTO app.field_value
           (organization_id, entity, entity_id, field_key, value, source, confidence,
            document_id, page, bbox, extracted_value, criticality,
            verified_by, verified_at, verification_mode)
         VALUES ($1,'contract',$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,'individual')
         ON CONFLICT (entity, entity_id, field_key) DO NOTHING`,
        [
          ORG,
          CONTRACT,
          key,
          JSON.stringify(value),
          source,
          confidence,
          extracted ? '00000000-0000-4000-8000-0000000000d0' : null,
          extracted ? 3 : null,
          extracted ? [0.12, 0.44, 0.61, 0.47] : null,
          extracted ? JSON.stringify(value) : null,
          criticality,
          verified ? USER : null,
          verified ? new Date() : null,
        ],
      );
    }

    // ---------------------------------------------------------------------
    // Execução real do motor de reajuste (§5.2) e persistência da Calculation.
    // É este bloco que fecha o gate da Fase 0: "fórmula persistindo derivação
    // e renderizando a fita".
    // ---------------------------------------------------------------------
    const anniversary = '2026-06-01';
    const window = accumulationWindow(anniversary, 12, 2);
    const pubs = await tx.query<{
      id: string;
      competence: string;  // `date` trafega como YYYY-MM-DD (ver pool.ts)
      value_percent: string;
      source: string;
      collected_at: Date;
      published_at: Date;
    }>(
      `SELECT ip.id, ip.competence, ip.value_percent, ip.source, ip.collected_at, ip.published_at
         FROM app.index_publication ip
         JOIN app.economic_index ei ON ei.id = ip.economic_index_id
        WHERE ei.code = 'IPCA' AND ip.superseded_at IS NULL
          AND ip.competence = ANY($1::date[])
        ORDER BY ip.competence`,
      [window],
    );

    const draft = engine.executeLatest(
      'lease.readjustment.accumulated_index',
      {
        contractId: CONTRACT,
        baseCents: '1120000',
        indexCode: 'IPCA',
        periodMonths: 12,
        lagMonths: 2,
        deflationFloor: true,
        anniversaryOn: anniversary,
        rounding: 'half_up',
        publications: pubs.map((p) => ({
          id: p.id,
          competence: p.competence,
          valuePercent: p.value_percent,
          source: p.source,
          collectedAt: p.collected_at.toISOString(),
          publishedAt: p.published_at.toISOString(),
        })),
      },
      {
        computedAt: new Date(),
        organizationId: ORG,
        computedBy: USER,
        actorKind: 'system',
        engineVersion: CalculationEngine.VERSION,
      },
    );

    const persisted = await calculations.persist(tx, draft);
    const newRent = draft.output.money!;

    await tx.query(
      `UPDATE app.lease_terms
          SET current_rent_cents = $1, current_rent_calculation_id = $2, last_readjusted_on = $3
        WHERE contract_id = $4`,
      [newRent.toString(), persisted.id, anniversary, CONTRACT],
    );

    await tx.query(
      `INSERT INTO app.contract_amendment
         (organization_id, contract_id, sequence, kind, state, effective_from, diff,
          calculation_id, calculation_computed_at)
       SELECT $1,$2,14,'reajuste','proposta',$3::date,$4::jsonb,$5,$6
        WHERE NOT EXISTS (
          SELECT 1 FROM app.contract_amendment WHERE contract_id = $2 AND sequence = 14)`,
      [
        ORG,
        CONTRACT,
        anniversary,
        JSON.stringify({
          current_rent_cents: { from: '1120000', to: newRent.toString() },
        }),
        persisted.id,
        persisted.computedAt,
      ],
    );

    // Catálogos das fases 2 a 12: schemas de extração, templates, plano de
    // contas, régua de cobrança, cartão, alçadas (§1.4 — tudo sintético).
    await seedCatalog(tx, {
      organizationId: ORG,
      legalEntityId: LEGAL_ENTITY,
      userId: USER,
      propertyId: PROPERTY,
      propertyUnitId: UNIT,
      contractId: CONTRACT,
    });

    console.log(
      `seed: reajuste calculado — base R$ 11.200,00 → ${newRent.formatBRL()} ` +
        `(calculation ${persisted.id}, ${draft.references.length} referências)`,
    );
    console.log(`seed: abra a fita em /calculations/${persisted.id}`);
  });
}

try {
  await main();
} finally {
  await db.end();
  await admin.end();
}
