import { randomUUID } from 'node:crypto';
import { CalculationEngine, accumulationWindow, registry } from '@imob/core';
import { SYNTHETIC_INDEX_SERIES } from './seed-data.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CalculationRepository } from './calculation-repository.js';
import { Database } from './pool.js';

/**
 * Testes de integração (§12.3) e de segurança (§12.7), contra PostgreSQL real.
 *
 * Não há mock de banco aqui de propósito: RLS, constraints de exclusão,
 * triggers de auditoria e imutabilidade são exatamente as garantias que um mock
 * não consegue verificar. Um teste que substitui o Postgres por um dublê
 * verifica o dublê.
 */

const APP_URL = process.env.DATABASE_URL ?? 'postgres://app_rw:dev@127.0.0.1:5432/imob';
const ADMIN_URL =
  process.env.DATABASE_MIGRATOR_URL ?? 'postgres://app_migrator:dev@127.0.0.1:5432/imob';
const SEMANTIC_URL =
  process.env.DATABASE_SEMANTIC_URL ?? 'postgres://app_ro_semantic:dev@127.0.0.1:5432/imob';

const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const USER_A = '00000000-0000-4000-8000-0000000000a2';

// Pool com uma única conexão: força a reutilização do MESMO socket entre
// requisições, que é a condição em que `SET` sem `LOCAL` vazaria contexto.
let db: Database;
let admin: Database;
let semantic: Database;

const engine = new CalculationEngine(registry);
const calcRepo = new CalculationRepository();

beforeAll(async () => {
  db = new Database({ connectionString: APP_URL, max: 1 });
  admin = new Database({ connectionString: ADMIN_URL, max: 1 });
  semantic = new Database({ connectionString: SEMANTIC_URL, max: 1 });

  for (const [org, slug] of [
    [ORG_A, 'org-a-test'],
    [ORG_B, 'org-b-test'],
  ] as const) {
    await admin.withTenant({ organizationId: org, actorKind: 'migration' }, async (tx) => {
      await tx.query(
        `INSERT INTO app.organization (id, slug, legal_name, is_synthetic)
         VALUES ($1,$2,$3,true) ON CONFLICT (id) DO NOTHING`,
        [org, slug, `Org ${slug} (SINTÉTICO)`],
      );
      await tx.query(
        `INSERT INTO app.property (id, organization_id, code, address, typology,
                                   regime_titularidade, is_synthetic)
         VALUES (gen_random_uuid(), $1, $2, '{}'::jsonb, 'comercial', 'proprio', true)
         ON CONFLICT DO NOTHING`,
        [org, `PROP-${slug}`],
      );
    });
  }
  await admin.withTenant({ organizationId: ORG_A, actorKind: 'migration' }, async (tx) => {
    await tx.query(
      `INSERT INTO app.app_user (id, organization_id, email, display_name, is_synthetic)
       VALUES ($1,$2,'a@test.invalid','Usuário A',true) ON CONFLICT (id) DO NOTHING`,
      [USER_A, ORG_A],
    );
    await calcRepo.syncCatalog(tx, registry.list());
  });

  // A suíte não depende de `pnpm db:seed`: garante as publicações que usa.
  await admin.unsafeAdmin(async (tx) => {
    const idx = await tx.one<{ id: string }>(
      "SELECT id FROM app.economic_index WHERE code = 'IPCA'",
    );
    for (const p of SYNTHETIC_INDEX_SERIES.IPCA!) {
      await tx.query(
        `INSERT INTO app.index_publication
           (economic_index_id, competence, value_percent, published_at, collected_at,
            source, is_synthetic)
         SELECT $1,$2::date,$3,$2::date + interval '9 days', now(), 'IBGE/SIDRA', true
          WHERE NOT EXISTS (
            SELECT 1 FROM app.index_publication
             WHERE economic_index_id = $1 AND competence = $2::date AND superseded_at IS NULL)`,
        [idx.id, p.competence, p.valuePercent],
      );
    }
  });
});

afterAll(async () => {
  await Promise.all([db.end(), admin.end(), semantic.end()]);
});

describe('RLS multi-tenant (§3.3.7, §12.7)', () => {
  it('cada organização enxerga apenas as próprias linhas', async () => {
    const a = await db.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.query<{ code: string }>("SELECT code FROM app.property WHERE code LIKE 'PROP-%'"),
    );
    const b = await db.withTenant({ organizationId: ORG_B }, (tx) =>
      tx.query<{ code: string }>("SELECT code FROM app.property WHERE code LIKE 'PROP-%'"),
    );
    expect(a.map((r) => r.code)).toEqual(['PROP-org-a-test']);
    expect(b.map((r) => r.code)).toEqual(['PROP-org-b-test']);
  });

  it('consulta sem contexto de organização devolve VAZIO, não erro silencioso', async () => {
    const rows = await db.unsafeAdmin((tx) => tx.query('SELECT id FROM app.property'));
    expect(rows).toEqual([]);
  });

  it('o contexto NÃO vaza entre requisições na mesma conexão física do pool', async () => {
    // Pool de tamanho 1: as três transações abaixo usam o mesmo socket.
    const q = "SELECT code FROM app.property WHERE code LIKE 'PROP-%'";
    const first = await db.withTenant({ organizationId: ORG_A }, (tx) => tx.query(q));
    const leaked = await db.unsafeAdmin((tx) => tx.query(q));
    const second = await db.withTenant({ organizationId: ORG_B }, (tx) => tx.query(q));
    expect(first).toHaveLength(1);
    expect(leaked).toHaveLength(0); // SET LOCAL morreu no commit anterior
    expect(second).toHaveLength(1);
    expect(second[0]!.code).not.toBe(first[0]!.code);
  });

  it('escrita com organization_id de terceiro é recusada pela política WITH CHECK', async () => {
    await expect(
      db.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query(
          `INSERT INTO app.property (organization_id, code, address, typology, regime_titularidade)
           VALUES ($1, 'INTRUSO', '{}'::jsonb, 'comercial', 'proprio')`,
          [ORG_B],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});

describe('camada semântica blindada (§7.4)', () => {
  it('o role do copiloto NÃO alcança a tabela transacional — bloqueio por privilégio', async () => {
    await expect(
      semantic.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query('SELECT * FROM app.contract'),
      ),
    ).rejects.toThrow(/permission denied|permissão negada/i);
  });

  it('o role do copiloto lê as views curadas, já filtradas por organização', async () => {
    const rows = await semantic.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.query<{ property_code: string }>('SELECT property_code FROM semantic.vw_rent_roll'),
    );
    expect(rows.every((r) => r.property_code === 'PROP-org-a-test')).toBe(true);
  });

  it('o dicionário de dados existe e é legível — base da recusa calibrada', async () => {
    const rows = await semantic.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.query('SELECT view_name, column_name, description, grain FROM semantic.dictionary'),
    );
    expect(rows.length).toBeGreaterThan(5);
  });
});

describe('trilha de auditoria append-only (§3.3.3, ADR-0007)', () => {
  it('registra INSERT e UPDATE com diff mínimo e autor', async () => {
    const propertyId = await db.withTenant(
      { organizationId: ORG_A, userId: USER_A, actorKind: 'user', requestId: 'req-audit-1' },
      async (tx) => {
        const row = await tx.one<{ id: string }>(
          `INSERT INTO app.property (organization_id, code, address, typology, regime_titularidade)
           VALUES ($1, $2, '{}'::jsonb, 'comercial', 'proprio') RETURNING id`,
          [ORG_A, `AUD-${Date.now()}`],
        );
        await tx.query(`UPDATE app.property SET typology = 'laje' WHERE id = $1`, [row.id]);
        return row.id;
      },
    );

    const trail = await db.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.query<{ operation: string; diff: Record<string, unknown>; changed_by: string; actor_kind: string; request_id: string }>(
        `SELECT operation, diff, changed_by, actor_kind, request_id
           FROM audit.audit_log WHERE record_id = $1 ORDER BY id`,
        [propertyId],
      ),
    );
    expect(trail.map((t) => t.operation)).toEqual(['INSERT', 'UPDATE']);
    expect(trail[1]!.diff).toEqual({ typology: { from: 'comercial', to: 'laje' } });
    expect(trail[1]!.changed_by).toBe(USER_A);
    expect(trail[1]!.actor_kind).toBe('user');
    expect(trail[1]!.request_id).toBe('req-audit-1');
  });

  it('UPDATE que não muda nada não polui a trilha', async () => {
    const before = await db.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.one<{ n: string }>('SELECT count(*)::text AS n FROM audit.audit_log'),
    );
    await db.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.query(`UPDATE app.property SET typology = typology WHERE organization_id = $1`, [ORG_A]),
    );
    const after = await db.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.one<{ n: string }>('SELECT count(*)::text AS n FROM audit.audit_log'),
    );
    expect(after.n).toBe(before.n);
  });

  it('nenhum papel da aplicação altera ou apaga a trilha', async () => {
    await expect(
      db.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query(`UPDATE audit.audit_log SET diff = '{}'::jsonb WHERE organization_id = $1`, [ORG_A]),
      ),
    ).rejects.toThrow(/permission denied|permissão negada/i);
    await expect(
      db.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query('DELETE FROM audit.audit_log WHERE organization_id = $1', [ORG_A]),
      ),
    ).rejects.toThrow(/permission denied|permissão negada/i);
  });
});

describe('Calculation é imutável (§5.1, ADR-0002)', () => {
  it('persiste a derivação e a devolve como fita', async () => {
    const anniversary = '2026-06-01';
    const window = accumulationWindow(anniversary, 12, 2);
    const contractId = randomUUID(); // chave de idempotência nova a cada execução

    const ribbon = await db.withTenant(
      { organizationId: ORG_A, userId: USER_A, actorKind: 'user' },
      async (tx) => {
        const pubs = await tx.query<{
          id: string; competence: string; value_percent: string; source: string; collected_at: Date;
        }>(
          `SELECT ip.id, ip.competence, ip.value_percent, ip.source, ip.collected_at
             FROM app.index_publication ip
             JOIN app.economic_index ei ON ei.id = ip.economic_index_id
            WHERE ei.code = 'IPCA' AND ip.superseded_at IS NULL AND ip.competence = ANY($1::date[])
            ORDER BY ip.competence`,
          [window],
        );
        expect(pubs).toHaveLength(12);

        const draft = engine.executeLatest(
          'lease.readjustment.accumulated_index',
          {
            contractId,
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
            })),
          },
          {
            computedAt: new Date(),
            organizationId: ORG_A,
            computedBy: USER_A,
            actorKind: 'user',
            engineVersion: CalculationEngine.VERSION,
          },
        );

        const first = await calcRepo.persist(tx, draft);
        expect(first.deduplicated).toBe(false);

        // Idempotência (§3.3.4): reexecutar não duplica.
        const again = await calcRepo.persist(tx, draft);
        expect(again.deduplicated).toBe(true);
        expect(again.id).toBe(first.id);

        return calcRepo.ribbon(tx, first.id);
      },
    );

    expect(ribbon).not.toBeNull();
    expect(ribbon!.output.display).toBe('R$ 12.314,62');
    expect(ribbon!.formula.key).toBe('lease.readjustment.accumulated_index');
    expect(ribbon!.formula.version).toBe('2.1.0');
    expect(ribbon!.steps.map((s) => s.key)).toEqual([
      'base',
      'accumulated_factor',
      'readjusted_value',
      'delta',
    ]);
    // As doze publicações navegáveis, com fonte e horário de coleta (§8.2).
    const pubRefs = ribbon!.references.filter((r) => r.type === 'index_publication');
    expect(pubRefs).toHaveLength(12);
    expect(pubRefs[0]!.detail.source).toBe('IBGE/SIDRA');
    expect(pubRefs[0]!.detail.collectedAt).toBeTruthy();
  });

  it('EXCEÇÃO: UPDATE e DELETE em calculation são rejeitados pelo banco', async () => {
    const id = await db.withTenant({ organizationId: ORG_A }, (tx) =>
      tx.one<{ id: string }>('SELECT id FROM app.calculation LIMIT 1'),
    );
    await expect(
      db.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query('UPDATE app.calculation SET output_cents = 1 WHERE id = $1', [id.id]),
      ),
    ).rejects.toThrow(/imutavel|permission denied/i);
    await expect(
      db.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query('DELETE FROM app.calculation WHERE id = $1', [id.id]),
      ),
    ).rejects.toThrow(/imutavel|permission denied/i);
  });

  it('EXCEÇÃO: fórmula fora do catálogo é rejeitada pelo BANCO, não só pela aplicação', async () => {
    await expect(
      db.withTenant({ organizationId: ORG_A }, (tx) =>
        tx.query(
          `INSERT INTO app.calculation
             (organization_id, formula_key, formula_version, engine_version, inputs,
              output_value, output_unit, output_scale, output_rounding, output_cents)
           VALUES ($1,'formula.inventada','9.9.9','0.0.0','{}'::jsonb,1,'BRL',2,'half_up',100)`,
          [ORG_A],
        ),
      ),
    ).rejects.toThrow(/foreign key|fk_calculation_formula/i);
  });
});

describe('publicação de índice é snapshot imutável (§4.7)', () => {
  it('EXCEÇÃO: alterar o valor de uma publicação é recusado — revisão exige supersedes', async () => {
    await expect(
      admin.withTenant({ organizationId: ORG_A, actorKind: 'migration' }, (tx) =>
        tx.query(
          `UPDATE app.index_publication SET value_percent = 99
            WHERE id = (SELECT id FROM app.index_publication LIMIT 1)`,
        ),
      ),
    ).rejects.toThrow(/imutavel|supersedes/i);
  });

  it('marcar como superada é a única alteração admitida', async () => {
    await admin.withTenant({ organizationId: ORG_A, actorKind: 'migration' }, async (tx) => {
      const row = await tx.one<{ id: string }>(
        `SELECT id FROM app.index_publication WHERE superseded_at IS NULL
          ORDER BY competence DESC LIMIT 1`,
      );
      await tx.savepoint('supersede', async () => {
        await tx.query(`UPDATE app.index_publication SET superseded_at = now() WHERE id = $1`, [
          row.id,
        ]);
        // Desfaz: o teste não deve alterar o estado do seed.
        throw new Error('rollback intencional');
      }).catch((e) => {
        expect((e as Error).message).toBe('rollback intencional');
      });
    });
  });
});
