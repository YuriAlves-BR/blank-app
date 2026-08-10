import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from './pool.js';

/**
 * Invariantes de domínio garantidas pelo BANCO (§12.3).
 *
 * Todas estas regras poderiam viver na aplicação. Estão no banco porque a
 * especificação exige que a transição inválida falhe em nível de agregado (§6)
 * e que a vedação legal seja estrutural — um script de correção, uma migração
 * de dados ou um endpoint novo não devem ser capazes de contorná-las.
 */

const ADMIN_URL =
  process.env.DATABASE_MIGRATOR_URL ?? 'postgres://app_migrator:dev@127.0.0.1:5432/imob';
const ORG = '00000000-0000-4000-8000-0000000000f1';
const USER = '00000000-0000-4000-8000-0000000000f2';

let db: Database;
const tenant = { organizationId: ORG, userId: USER, actorKind: 'user' as const };

async function scenario<T>(fn: (tx: import('./pool.js').Tx) => Promise<T>): Promise<T> {
  return db.withTenant(tenant, fn);
}

/** Executa e devolve o erro, revertendo o efeito. */
async function expectRejection(sql: string, params: unknown[] = []): Promise<string> {
  try {
    await scenario((tx) => tx.query(sql, params));
    throw new Error('__NAO_REJEITOU__');
  } catch (e) {
    const msg = (e as Error).message;
    // `cause` preservada: quando a operação NÃO é rejeitada, o erro original
    // é o sinal de que o caminho executou — descartá-lo esconde o porquê.
    if (msg === '__NAO_REJEITOU__') {
      throw new Error('a operação deveria ter sido rejeitada', { cause: e });
    }
    return msg;
  }
}

let propertyId: string;
let unitId: string;
let partyA: string;
let partyB: string;
let contractId: string;
let legalEntityId: string;

beforeAll(async () => {
  db = new Database({ connectionString: ADMIN_URL, max: 2 });
  await scenario(async (tx) => {
    await tx.query(
      `INSERT INTO app.organization (id, slug, legal_name, is_synthetic)
       VALUES ($1,'org-invariantes','Org Invariantes (SINTÉTICO)',true)
       ON CONFLICT (id) DO NOTHING`,
      [ORG],
    );
    await tx.query(
      `INSERT INTO app.app_user (id, organization_id, email, display_name, is_synthetic)
       VALUES ($1,$2,'inv@test.invalid','Usuário Invariantes',true)
       ON CONFLICT (id) DO NOTHING`,
      [USER, ORG],
    );
    legalEntityId = (
      await tx.one<{ id: string }>(
        `INSERT INTO app.legal_entity (organization_id, kind, legal_name, tax_id, is_synthetic)
         VALUES ($1,'pj','LE Invariantes','19131243000197',true)
         ON CONFLICT (organization_id, tax_id) DO UPDATE SET legal_name = EXCLUDED.legal_name
         RETURNING id`,
        [ORG],
      )
    ).id;
    propertyId = (
      await tx.one<{ id: string }>(
        `INSERT INTO app.property (organization_id, code, address, typology, regime_titularidade, is_synthetic)
         VALUES ($1,'INV-0001','{}'::jsonb,'comercial','proprio',true)
         ON CONFLICT (organization_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING id`,
        [ORG],
      )
    ).id;
    unitId = (
      await tx.one<{ id: string }>(
        `INSERT INTO app.property_unit (organization_id, property_id, code, leasable_area_m2, is_synthetic)
         VALUES ($1,$2,'u1',100,true)
         ON CONFLICT (property_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING id`,
        [ORG, propertyId],
      )
    ).id;
    partyA = (
      await tx.one<{ id: string }>(
        `INSERT INTO app.party (organization_id, kind, tax_id, legal_name, is_synthetic)
         VALUES ($1,'pf','52998224725','Titular A',true)
         ON CONFLICT (organization_id, tax_id) DO UPDATE SET legal_name = EXCLUDED.legal_name
         RETURNING id`,
        [ORG],
      )
    ).id;
    partyB = (
      await tx.one<{ id: string }>(
        `INSERT INTO app.party (organization_id, kind, tax_id, legal_name, is_synthetic)
         VALUES ($1,'pf','11144477735','Titular B',true)
         ON CONFLICT (organization_id, tax_id) DO UPDATE SET legal_name = EXCLUDED.legal_name
         RETURNING id`,
        [ORG],
      )
    ).id;
  });
});

afterAll(async () => {
  await db.end();
});

describe('documento validado por dígito verificador (§4.2)', () => {
  it('recusa CPF com DV inválido', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.party (organization_id, kind, tax_id, legal_name)
       VALUES ($1,'pf','11111111111','CPF inválido')`,
      [ORG],
    );
    expect(msg).toMatch(/ck_party_document/);
  });

  it('recusa CNPJ com DV inválido', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.party (organization_id, kind, tax_id, legal_name)
       VALUES ($1,'pj','11222333000199','CNPJ inválido')`,
      [ORG],
    );
    expect(msg).toMatch(/ck_party_document/);
  });
});

describe('fração ideal soma 1 por natureza (§4.3, sessão zero C-05)', () => {
  it('aceita copropriedade 60/40 na mesma natureza', async () => {
    await scenario(async (tx) => {
      await tx.savepoint('ok6040', async () => {
        for (const [party, f] of [
          [partyA, '0.6'],
          [partyB, '0.4'],
        ] as const) {
          await tx.query(
            `INSERT INTO app.ownership (organization_id, property_id, party_id, nature,
                                        ideal_fraction, valid_range)
             VALUES ($1,$2,$3,'plena',$4::numeric, daterange('2020-01-01', NULL, '[)'))`,
            [ORG, propertyId, party, f],
          );
        }
        throw new Error('rollback');
      }).catch((e) => expect((e as Error).message).toBe('rollback'));
    });
  });

  it('EXCEÇÃO: soma diferente de 1 é rejeitada no COMMIT (constraint deferida)', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.ownership (organization_id, property_id, party_id, nature,
                                  ideal_fraction, valid_range)
       VALUES ($1,$2,$3,'plena',0.6, daterange('2020-01-01', NULL, '[)'))`,
      [ORG, propertyId, partyA],
    );
    expect(msg).toMatch(/soma de fracao ideal/);
  });

  it('usufruto e nua-propriedade coexistem: a soma vale POR NATUREZA', async () => {
    await scenario(async (tx) => {
      await tx.savepoint('usufruto', async () => {
        await tx.query(
          `INSERT INTO app.ownership (organization_id, property_id, party_id, nature,
                                      ideal_fraction, valid_range)
           VALUES ($1,$2,$3,'nua',1.0, daterange('2020-01-01', NULL, '[)')),
                  ($1,$2,$4,'usufruto',1.0, daterange('2020-01-01', NULL, '[)'))`,
          [ORG, propertyId, partyA, partyB],
        );
        throw new Error('rollback');
      }).catch((e) => expect((e as Error).message).toBe('rollback'));
    });
  });

  it('EXCEÇÃO: titularidade plena sobreposta a usufruto é recusada', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.ownership (organization_id, property_id, party_id, nature,
                                  ideal_fraction, valid_range)
       VALUES ($1,$2,$3,'plena',1.0, daterange('2020-01-01', NULL, '[)')),
              ($1,$2,$4,'usufruto',1.0, daterange('2020-01-01', NULL, '[)')),
              ($1,$2,$4,'nua',1.0, daterange('2020-01-01', NULL, '[)'))`,
      [ORG, propertyId, partyA, partyB],
    );
    expect(msg).toMatch(/plena sobreposta|soma de fracao/);
  });

  it('EXCEÇÃO: o mesmo titular com vigências sobrepostas na mesma natureza é recusado', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.ownership (organization_id, property_id, party_id, nature,
                                  ideal_fraction, valid_range)
       VALUES ($1,$2,$3,'plena',1.0, daterange('2020-01-01','2025-01-01','[)')),
              ($1,$2,$3,'plena',1.0, daterange('2024-01-01', NULL, '[)'))`,
      [ORG, propertyId, partyA],
    );
    expect(msg).toMatch(/ex_ownership_overlap/);
  });
});

describe('contrato de locação', () => {
  beforeAll(async () => {
    contractId = await scenario(async (tx) => {
      const c = await tx.one<{ id: string }>(
        `INSERT INTO app.contract (organization_id, legal_entity_id, code, kind, property_unit_id,
                                   property_id, state, valid_range, is_synthetic)
         VALUES ($1,$2,'INV-LOC-1','lease',$3,$4,'aguardando_assinatura',
                 daterange('2024-01-01','2029-12-31','[]'),true)
         ON CONFLICT (organization_id, code) DO UPDATE SET state = 'aguardando_assinatura'
         RETURNING id`,
        [ORG, legalEntityId, unitId, propertyId],
      );
      return c.id;
    });
  });

  it('EXCEÇÃO: periodicidade de reajuste inferior a 12 meses é recusada (Lei 10.192/2001)', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.lease_terms (contract_id, organization_id, base_rent_cents,
              current_rent_cents, index_code, readjust_period_months, due_day, purpose)
       VALUES ($1,$2,100000,100000,'IPCA',6,10,'residencial')`,
      [contractId, ORG],
    );
    expect(msg).toMatch(/ck_lease_readjust_legal|readjust_period_months/);
  });

  it('EXCEÇÃO: campo blocking não verificado IMPEDE a transição para vigente (§4.5 regra 3)', async () => {
    await scenario(async (tx) => {
      await tx.query(
        `INSERT INTO app.field_value (organization_id, entity, entity_id, field_key, value,
                                      source, criticality)
         VALUES ($1,'contract',$2,'base_rent','1000'::jsonb,'manual','blocking')
         ON CONFLICT (entity, entity_id, field_key) DO UPDATE SET verified_at = NULL`,
        [ORG, contractId],
      );
    });
    const msg = await expectRejection(`UPDATE app.contract SET state = 'vigente' WHERE id = $1`, [
      contractId,
    ]);
    expect(msg).toMatch(/blocking sem verificacao humana/);

    // Verificado o campo, a transição passa.
    await scenario(async (tx) => {
      await tx.savepoint('verifica', async () => {
        await tx.query(
          `UPDATE app.field_value SET verified_at = now(), verified_by = $1
            WHERE entity = 'contract' AND entity_id = $2 AND field_key = 'base_rent'`,
          [USER, contractId],
        );
        await tx.query(`UPDATE app.contract SET state = 'vigente' WHERE id = $1`, [contractId]);
        throw new Error('rollback');
      }).catch((e) => expect((e as Error).message).toBe('rollback'));
    });
  });

  it('EXCEÇÃO: cancelamento depois de vigente é recusado (§6.2)', async () => {
    await scenario(async (tx) => {
      await tx.query(
        `UPDATE app.field_value SET verified_at = now(), verified_by = $1
          WHERE entity = 'contract' AND entity_id = $2`,
        [USER, contractId],
      );
      await tx.query(`UPDATE app.contract SET state = 'vigente' WHERE id = $1`, [contractId]);
    });
    const msg = await expectRejection(`UPDATE app.contract SET state = 'cancelado' WHERE id = $1`, [
      contractId,
    ]);
    expect(msg).toMatch(/cancelamento so e admitido antes de vigente/);
  });

  it('EXCEÇÃO: mais de uma garantia vigente viola o art. 37 da Lei 8.245/91', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.guarantee (organization_id, contract_id, kind, valid_range, analysis_state)
       VALUES ($1,$2,'fiador', daterange('2024-01-01','2029-12-31','[]'),'aprovada'),
              ($1,$2,'caucao', daterange('2024-06-01','2029-12-31','[]'),'aprovada')`,
      [ORG, contractId],
    );
    expect(msg).toMatch(/ex_guarantee_art37/);
  });

  it('EXCEÇÃO: percentuais de beneficiário que não somam 1 são recusados (§4.4)', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.contract_beneficiary (organization_id, contract_id, party_id,
              distribution_kind, percent, tax_regime)
       VALUES ($1,$2,$3,'percentual',0.7,'pf')`,
      [ORG, contractId, partyA],
    );
    expect(msg).toMatch(/soma dos percentuais de beneficiario/);
  });
});

describe('procedência de campo (§4.5, ADR-0005)', () => {
  it('EXCEÇÃO: campo extraído sem citação localizável é REJEITADO, não gravado com confiança baixa (§7.2)', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.field_value (organization_id, entity, entity_id, field_key, value,
                                    source, confidence, criticality)
       VALUES ($1,'contract',$2,'due_day','10'::jsonb,'extracted',0.4,'material')`,
      [ORG, contractId],
    );
    expect(msg).toMatch(/ck_field_value_citation/);
  });

  it('EXCEÇÃO: extração não sobrescreve campo verificado (§4.5 regra 1)', async () => {
    await scenario(async (tx) => {
      await tx.query(
        `INSERT INTO app.field_value (organization_id, entity, entity_id, field_key, value,
                source, criticality, verified_by, verified_at)
         VALUES ($1,'contract',$2,'index_code','"IPCA"'::jsonb,'manual','blocking',$3, now())
         ON CONFLICT (entity, entity_id, field_key) DO UPDATE
           SET verified_at = now(), verified_by = $3, source = 'manual'`,
        [ORG, contractId, USER],
      );
    });
    const msg = await expectRejection(
      `UPDATE app.field_value
          SET value = '"IGPM"'::jsonb, source = 'extracted', confidence = 0.99,
              document_id = gen_random_uuid(), page = 1, bbox = ARRAY[0,0,1,1]::numeric[]
        WHERE entity = 'contract' AND entity_id = $1 AND field_key = 'index_code'`,
      [contractId],
    );
    expect(msg).toMatch(/nao sobrescreve campo verificado/);
  });

  it('a divergência entre valor e extraído fica permanentemente visível (§4.5 regra 2)', async () => {
    const row = await scenario(async (tx) => {
      await tx.query(
        `INSERT INTO app.field_value (organization_id, entity, entity_id, field_key, value,
                source, confidence, document_id, page, bbox, extracted_value, criticality)
         VALUES ($1,'contract',$2,'purpose','"nao_residencial"'::jsonb,'extracted',0.98,
                 gen_random_uuid(),3,ARRAY[0.1,0.2,0.3,0.4]::numeric[],'"residencial"'::jsonb,'material')
         ON CONFLICT (entity, entity_id, field_key) DO UPDATE
           SET value = EXCLUDED.value, extracted_value = EXCLUDED.extracted_value`,
        [ORG, contractId],
      );
      return tx.one<{ overridden: boolean; extracted_value: unknown }>(
        `SELECT overridden, extracted_value FROM app.field_value
          WHERE entity = 'contract' AND entity_id = $1 AND field_key = 'purpose'`,
        [contractId],
      );
    });
    expect(row.overridden).toBe(true);
    expect(row.extracted_value).toBe('residencial');
  });

  it('EXCEÇÃO: atestação em lote exige o registro da atestação (ADR-0005)', async () => {
    const msg = await expectRejection(
      `INSERT INTO app.field_value (organization_id, entity, entity_id, field_key, value,
              source, criticality, verification_mode)
       VALUES ($1,'contract',$2,'locador','"x"'::jsonb,'imported','blocking','batch_attested')`,
      [ORG, contractId],
    );
    expect(msg).toMatch(/ck_field_value_attestation/);
  });
});

describe('razão em partida dobrada (§4.6)', () => {
  it('EXCEÇÃO: grupo desbalanceado é rejeitado no COMMIT', async () => {
    const account = await scenario((tx) =>
      tx.one<{ id: string }>(
        `INSERT INTO app.chart_of_account (organization_id, code, name, nature)
         VALUES ($1,'3.1.01','Receita de aluguel','receita')
         ON CONFLICT (organization_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [ORG],
      ),
    );
    const msg = await expectRejection(
      `INSERT INTO app.ledger_entry (organization_id, legal_entity_id, entry_group_id,
              chart_account_id, direction, amount_cents, competence_date)
       VALUES ($1,$2,gen_random_uuid(),$3,'debito',10000,'2026-07-01')`,
      [ORG, legalEntityId, account.id],
    );
    expect(msg).toMatch(/partida dobrada violada/);
  });

  it('aceita o grupo quando débitos e créditos se compensam', async () => {
    await scenario(async (tx) => {
      const account = await tx.one<{ id: string }>(
        `SELECT id FROM app.chart_of_account WHERE organization_id = $1 LIMIT 1`,
        [ORG],
      );
      await tx.savepoint('balanced', async () => {
        await tx.query(
          `INSERT INTO app.ledger_entry (organization_id, legal_entity_id, entry_group_id,
                  chart_account_id, direction, amount_cents, competence_date)
           SELECT $1,$2,g,$3,d,10000,'2026-07-01'
             FROM (VALUES ('debito'),('credito')) AS v(d), (SELECT gen_random_uuid() AS g) AS s`,
          [ORG, legalEntityId, account.id],
        );
        throw new Error('rollback');
      }).catch((e) => expect((e as Error).message).toBe('rollback'));
    });
  });
});
