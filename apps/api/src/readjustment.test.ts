import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Database } from '@imob/db';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';

/**
 * Motor de reajuste (§5.2) — Aceite 6, com foco no caminho de APLICAÇÃO.
 *
 * `api.test.ts` cobre o `dry-run` e o bloqueio por publicação faltante. Aqui
 * exercita-se o que só acontece quando o reajuste é efetivado: a `Calculation`
 * materializada, o aditivo em PROPOSTA (o sistema não homologa sozinho), a
 * trava de deflação e a vedação legal de periodicidade inferior a doze meses.
 */

const ORG = '00000000-0000-4000-8000-000000000001';
const SEED_USER = '00000000-0000-4000-8000-000000000003';

let app: import('@nestjs/common').INestApplication;
let db: Database;
let token: string;

beforeAll(async () => {
  process.env.AUTH_DEV_MODE = 'true';
  process.env.STORAGE_DIR = `/tmp/imob-readj-${process.pid}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();
  db = app.get(Database);

  const res = await request(app.getHttpServer())
    .post('/api/auth/dev-session')
    .send({ userId: SEED_USER })
    .expect(201);
  token = res.body.token as string;
});

afterAll(async () => {
  await db?.end().catch(() => undefined);
  await app?.close();
});

const auth = () => ({ Authorization: `Bearer ${token}` });
const http = () => request(app.getHttpServer());

/**
 * Contrato próprio por caso. O reajuste MUTA `lease_terms`, e reaproveitar o
 * contrato do seed faria cada teste depender da ordem dos anteriores.
 */
async function makeContract(terms: {
  indexCode?: string;
  periodMonths?: number;
  lagMonths?: number;
  deflationFloor?: boolean;
  rentCents?: string;
  validFrom?: string;
}): Promise<string> {
  return db.withTenant({ organizationId: ORG, userId: SEED_USER }, async (tx) => {
    const unit = await tx.one<{ id: string; property_id: string }>(
      'SELECT id, property_id FROM app.property_unit LIMIT 1',
    );
    const le = await tx.one<{ id: string }>(
      'SELECT id FROM app.legal_entity ORDER BY created_at LIMIT 1',
    );
    const from = terms.validFrom ?? '2024-06-01';
    const contract = await tx.one<{ id: string }>(
      `INSERT INTO app.contract
         (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
          state, valid_range, created_by)
       VALUES ($1,$2,$3,'lease',$4,$5,'vigente', daterange($6::date, $6::date + 1825, '[)'), $7)
       RETURNING id`,
      [ORG, le.id, `REAJ-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, from, SEED_USER],
    );
    await tx.query(
      `INSERT INTO app.lease_terms
         (organization_id, contract_id, base_rent_cents, current_rent_cents, index_code,
          readjust_period_months, index_lag_months, deflation_floor, rounding_policy,
          readjust_base, due_day, late_penalty_percent, purpose)
       VALUES ($1,$2,$3,$3,$4,$5,$6,$7,'half_up','ultimo_reajustado',10,10,'nao_residencial')`,
      [
        ORG,
        contract.id,
        terms.rentCents ?? '1120000',
        terms.indexCode ?? 'IPCA',
        terms.periodMonths ?? 12,
        terms.lagMonths ?? 2,
        terms.deflationFloor ?? true,
      ],
    );
    return contract.id;
  });
}

/**
 * Série deflacionária SINTÉTICA cobrindo a janela de acumulação de 2026-04
 * com defasagem 2 (competências de 2025-03 a 2026-02).
 */
async function seedDeflation(code: string): Promise<void> {
  await db.withTenant({ organizationId: ORG, userId: SEED_USER }, async (tx) => {
    const idx = await tx.one<{ id: string }>(
      'SELECT id FROM app.economic_index WHERE code = $1',
      [code],
    );
    for (let i = 0; i < 14; i++) {
      const total = 2025 * 12 + 2 + i; // março/2025 em diante
      const y = Math.floor(total / 12);
      const m = (total % 12) + 1;
      await tx.query(
        `INSERT INTO app.index_publication
           (economic_index_id, competence, value_percent, published_at,
            source, collected_at, source_payload, is_synthetic)
         VALUES ($1,$2::date,-0.5, now(),'BCB/SGS', now(), '{"synthetic":true}'::jsonb, true)
         ON CONFLICT DO NOTHING`,
        [idx.id, `${y}-${String(m).padStart(2, '0')}-01`],
      );
    }
  });
}

// ===========================================================================
describe('reajuste — aplicação (§5.2 passos 6 e 7)', () => {
  it('aplica: materializa a Calculation, atualiza o valor e gera ADITIVO EM PROPOSTA', async () => {
    const contractId = await makeContract({});

    const res = await http()
      .post(`/api/contracts/${contractId}/readjustment/apply`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(201);

    expect(res.body.persisted).toBe(true);
    expect(res.body.calculationId).toBeTruthy();
    expect(res.body.amendmentId).toBeTruthy();
    expect(res.body.factor).toBe('1.09951965');
    expect(res.body.newRentCents).toBe('1231462');

    // §5.2 passo 7: o aditivo nasce em PROPOSTA. O sistema calcula; homologar
    // é ato humano.
    const amendment = await db.withTenant({ organizationId: ORG, userId: SEED_USER }, (tx) =>
      tx.one<{ state: string; kind: string; diff: Record<string, unknown> }>(
        'SELECT state, kind, diff FROM app.contract_amendment WHERE id = $1',
        [res.body.amendmentId],
      ),
    );
    expect(amendment.state).toBe('proposta');
    expect(amendment.kind).toBe('reajuste');
    expect(amendment.diff).toHaveProperty('current_rent_cents');

    // O valor vigente passa a apontar para a Calculation que o produziu (V-01).
    const terms = await db.withTenant({ organizationId: ORG, userId: SEED_USER }, (tx) =>
      tx.one<{ current_rent_cents: string; current_rent_calculation_id: string }>(
        `SELECT current_rent_cents::text, current_rent_calculation_id
           FROM app.lease_terms WHERE contract_id = $1`,
        [contractId],
      ),
    );
    expect(terms.current_rent_cents).toBe('1231462');
    expect(terms.current_rent_calculation_id).toBe(res.body.calculationId);
  });

  it('a fita do reajuste aplicado referencia as DOZE publicações usadas', async () => {
    const contractId = await makeContract({});
    const applied = await http()
      .post(`/api/contracts/${contractId}/readjustment/apply`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(201);

    const ribbon = await http()
      .get(`/api/calculations/${applied.body.calculationId}`)
      .set(auth())
      .expect(200);

    const publications = (ribbon.body.references as Array<{ type: string; detail: unknown }>).filter(
      (r) => r.type === 'index_publication',
    );
    expect(publications).toHaveLength(12);
    // Cada publicação carrega fonte e horário de coleta — é o que torna o
    // reajuste defensável meses depois (Aceite 6).
    expect(publications[0]!.detail).toHaveProperty('source');
    expect(ribbon.body.formula.legalBasis).toMatch(/Lei 10\.192/);
  });

  it('EXCEÇÃO: aplicar o mesmo aniversário DUAS vezes não compõe o aumento', async () => {
    // Sem guarda, a segunda aplicação reajustaria o valor JÁ reajustado — o
    // aumento compõe e o aluguel deixa de ser explicável a partir do contrato.
    // Um clique duplo na tela bastaria (§3.3.4).
    const contractId = await makeContract({});
    const first = await http()
      .post(`/api/contracts/${contractId}/readjustment/apply`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(201);
    const second = await http()
      .post(`/api/contracts/${contractId}/readjustment/apply`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(201);

    expect(second.body.deduplicated).toBe(true);
    expect(second.body.calculationId).toBe(first.body.calculationId);
    expect(second.body.amendmentId).toBe(first.body.amendmentId);

    const terms = await db.withTenant({ organizationId: ORG, userId: SEED_USER }, (tx) =>
      tx.one<{ current_rent_cents: string }>(
        'SELECT current_rent_cents::text FROM app.lease_terms WHERE contract_id = $1',
        [contractId],
      ),
    );
    expect(terms.current_rent_cents).toBe('1231462');

    // E apenas UM aditivo, não dois.
    const amendments = await db.withTenant({ organizationId: ORG, userId: SEED_USER }, (tx) =>
      tx.one<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.contract_amendment
          WHERE contract_id = $1 AND kind = 'reajuste'`,
        [contractId],
      ),
    );
    expect(amendments.n).toBe('1');
  });

  it('sem `anniversaryOn`, o aniversário sai da vigência mais a periodicidade', async () => {
    const contractId = await makeContract({ validFrom: '2025-06-01' });
    const res = await http()
      .post(`/api/contracts/${contractId}/readjustment/dry-run`)
      .set(auth())
      .send({})
      .expect(201);
    expect(res.body.anniversaryOn).toBe('2026-06-01');
  });

  it('EXCEÇÃO: contrato sem cláusula de reajuste é recusado com 400', async () => {
    const contractId = await db.withTenant(
      { organizationId: ORG, userId: SEED_USER },
      async (tx) => {
        const unit = await tx.one<{ id: string; property_id: string }>(
          'SELECT id, property_id FROM app.property_unit LIMIT 1',
        );
        const le = await tx.one<{ id: string }>(
          'SELECT id FROM app.legal_entity ORDER BY created_at LIMIT 1',
        );
        const c = await tx.one<{ id: string }>(
          `INSERT INTO app.contract
             (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
              state, valid_range, created_by)
           VALUES ($1,$2,$3,'lease',$4,$5,'vigente',
                   daterange('2024-01-01','2029-01-01','[)'),$6)
           RETURNING id`,
          [ORG, le.id, `SEMIDX-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, SEED_USER],
        );
        await tx.query(
          `INSERT INTO app.lease_terms
             (organization_id, contract_id, base_rent_cents, current_rent_cents,
              due_day, late_penalty_percent, purpose)
           VALUES ($1,$2,500000,500000,10,10,'residencial')`,
          [ORG, c.id],
        );
        return c.id;
      },
    );

    const res = await http()
      .post(`/api/contracts/${contractId}/readjustment/dry-run`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(400);
    expect(res.body.message).toMatch(/não tem cláusula de reajuste/);
  });

  it('EXCEÇÃO: periodicidade inferior a doze meses é vedada pela Lei 10.192/2001', async () => {
    // A vedação é invariante de BANCO (`ck_lease_readjust_legal`), não conferência
    // de aplicação: um caminho de código novo não consegue contorná-la.
    await expect(
      makeContract({ periodMonths: 6 }),
    ).rejects.toThrow(/ck_lease_readjust_legal|violates check constraint/);
  });

  it('trava de deflação: fator abaixo de 1 NÃO reduz o aluguel quando a cláusula veda', async () => {
    // Série sintética deflacionária própria, para não depender do IPCA do seed.
    // O enum de `economic_index.code` é FECHADO (§4.7): não se inventa índice.
    // A TR está cadastrada e sem série no seed — serve de suporte para uma
    // trajetória deflacionária sintética.
    await seedDeflation('TR');
    const comTrava = await makeContract({ indexCode: 'TR', deflationFloor: true, lagMonths: 2 });
    const res = await http()
      .post(`/api/contracts/${comTrava}/readjustment/dry-run`)
      .set(auth())
      .send({ anniversaryOn: '2026-04-01' })
      .expect(201);

    // Fator acumulado < 1 com trava: o aluguel não cai.
    expect(res.body.newRentCents).toBe(res.body.currentRentCents);
    const floor = res.body.steps.find((s: { key: string }) => s.key === 'deflation_floor');
    expect(floor).toBeTruthy();
  });

  it('sem trava, o fator deflacionário REDUZ o aluguel', async () => {
    await seedDeflation('TR');
    const semTrava = await makeContract({ indexCode: 'TR', deflationFloor: false, lagMonths: 2 });
    const res = await http()
      .post(`/api/contracts/${semTrava}/readjustment/dry-run`)
      .set(auth())
      .send({ anniversaryOn: '2026-04-01' })
      .expect(201);

    expect(BigInt(res.body.newRentCents)).toBeLessThan(BigInt(res.body.currentRentCents));
  });

  it('EXCEÇÃO: publicação faltante bloqueia com 409 e NOMEIA as competências', async () => {
    // IGP-M do seed tem uma competência propositalmente ausente (§5.2 passo 2).
    const contractId = await makeContract({ indexCode: 'IGPM' });
    const res = await http()
      .post(`/api/contracts/${contractId}/readjustment/apply`)
      .set(auth())
      .send({ anniversaryOn: '2026-05-01' })
      .expect(409);

    expect(res.body.code).toBe('READJUSTMENT_BLOCKED');
    expect(res.body.missingCompetences.length).toBeGreaterThan(0);
    expect(res.body.message).toMatch(/proibidas/);

    // Bloqueou ANTES de gravar: nenhum aditivo, nenhum valor alterado.
    const amendments = await db.withTenant({ organizationId: ORG, userId: SEED_USER }, (tx) =>
      tx.one<{ n: string }>(
        'SELECT count(*)::text AS n FROM app.contract_amendment WHERE contract_id = $1',
        [contractId],
      ),
    );
    expect(amendments.n).toBe('0');
  });
});
