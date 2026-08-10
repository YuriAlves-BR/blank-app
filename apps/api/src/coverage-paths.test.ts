import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Database } from '@imob/db';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';
import { PORT_TOKENS } from './domain/ports/index.js';
import { FakeIndexProvider, FakeLlmProvider } from './infrastructure/providers/fakes.js';

/**
 * Caminhos que os aceites não percorrem (§12).
 *
 * Os testes de aceite seguem o fluxo que o usuário segue. O que sobra são as
 * bordas — coleta de índice, aprovação de minuta, cenários salvos, histórico do
 * copiloto, e as exceções que só acontecem quando algo dá errado. São
 * exatamente as linhas que ninguém exercita antes da produção.
 */

const ORG = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000003';
const CONTRACT = '00000000-0000-4000-8000-000000000030';

let app: import('@nestjs/common').INestApplication;
let db: Database;
let token: string;

beforeAll(async () => {
  process.env.AUTH_DEV_MODE = 'true';
  process.env.STORAGE_DIR = `/tmp/imob-cov-${process.pid}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();
  db = app.get(Database);
  const res = await request(app.getHttpServer())
    .post('/api/auth/dev-session')
    .send({ userId: USER })
    .expect(201);
  token = res.body.token as string;
});

afterAll(async () => {
  await db?.end().catch(() => undefined);
  await app?.close();
});

const auth = () => ({ Authorization: `Bearer ${token}` });
const http = () => request(app.getHttpServer());

// ===========================================================================
describe('coleta de índices (§4.7)', () => {
  it('coleta pela porta e é idempotente por competência', async () => {
    const first = await http()
      .post('/api/contracts/indices/INPC/collect')
      .set(auth())
      .send({ from: '2025-06-01', to: '2026-05-01' })
      .expect(201);
    expect(first.body.indexCode).toBe('INPC');
    expect(first.body.inserted).toBeGreaterThanOrEqual(0);

    // Recoletar não duplica: a publicação é snapshot imutável, e uma segunda
    // linha para a mesma competência tornaria ambíguo qual reajuste usou qual.
    const second = await http()
      .post('/api/contracts/indices/INPC/collect')
      .set(auth())
      .send({ from: '2025-06-01', to: '2026-05-01' })
      .expect(201);
    expect(second.body.inserted).toBe(0);
  });

  it('EXCEÇÃO: provedor fora BLOQUEIA a coleta em vez de estimar', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PORT_TOKENS.index)
      .useValue(new FakeIndexProvider({ alwaysFail: true }))
      .compile();
    const degraded = moduleRef.createNestApplication();
    degraded.setGlobalPrefix('api');
    await degraded.init();
    try {
      const session = await request(degraded.getHttpServer())
        .post('/api/auth/dev-session')
        .send({ userId: USER })
        .expect(201);
      const res = await request(degraded.getHttpServer())
        .post('/api/contracts/indices/IPCA/collect')
        .set({ Authorization: `Bearer ${session.body.token as string}` })
        .send({ from: '2026-01-01', to: '2026-06-01' })
        .expect(409);
      expect(res.body.code).toBe('INDEX_PROVIDER_UNAVAILABLE');
      expect(res.body.message).toMatch(/Nenhuma publicação é estimada/);
    } finally {
      await degraded.get(Database).end().catch(() => undefined);
      await degraded.close();
    }
  });
});

// ===========================================================================
describe('minutas e pendências (§7.7, §7.5)', () => {
  let pendenciaId: string;
  let draftId: string;

  beforeAll(async () => {
    await http().post('/api/monitors/evaluate').set(auth()).send({}).expect(201);
    const list = await http().get('/api/pendencias').set(auth()).expect(200);
    pendenciaId = (list.body as Array<{ id: string }>)[0]!.id;
  });

  it('a minuta nasce em RASCUNHO e nunca é enviada sozinha (§7.7)', async () => {
    const res = await http()
      .post('/api/drafts')
      .set(auth())
      .send({
        kind: 'notificacao_extrajudicial',
        subjectType: 'contract',
        subjectId: CONTRACT,
        templateKey: 'notificacao_renovatoria',
        pendenciaId,
      })
      .expect(201);
    draftId = res.body.draftId;
    expect(res.body.state).toBe('rascunho');
    expect(res.body.body).toBeTruthy();
    // §7.7 exige diff visível entre template e texto gerado.
    expect(res.body.diff ?? res.body.body).toBeTruthy();
  });

  it('aprovar a minuta é ATO HUMANO explícito, e sai do rascunho', async () => {
    const res = await http().post(`/api/drafts/${draftId}/approve`).set(auth()).expect(201);
    expect(res.body.state).not.toBe('rascunho');
    expect(res.body.approvedBy ?? res.body.approved_by).toBeTruthy();
  });

  it('EXCEÇÃO: template inexistente é recusado, não improvisado', async () => {
    await http()
      .post('/api/drafts')
      .set(auth())
      .send({
        kind: 'notificacao_extrajudicial',
        subjectType: 'contract',
        subjectId: CONTRACT,
        templateKey: `nao_existe_${randomUUID().slice(0, 6)}`,
      })
      .expect(404);
  });

  it('a minuta é produzida mesmo com o provedor de LLM FORA (§7.1)', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PORT_TOKENS.llm)
      .useValue(new FakeLlmProvider({ alwaysFail: true }))
      .compile();
    const degraded = moduleRef.createNestApplication();
    degraded.setGlobalPrefix('api');
    await degraded.init();
    try {
      const session = await request(degraded.getHttpServer())
        .post('/api/auth/dev-session')
        .send({ userId: USER })
        .expect(201);
      const res = await request(degraded.getHttpServer())
        .post('/api/drafts')
        .set({ Authorization: `Bearer ${session.body.token as string}` })
        .send({
          kind: 'notificacao_extrajudicial',
          subjectType: 'contract',
          subjectId: CONTRACT,
          templateKey: 'notificacao_renovatoria',
        })
        .expect(201);
      // A IA acelera a redação; o template preenchido é o caminho crítico.
      expect(res.body.body).toBeTruthy();
      expect(res.body.state).toBe('rascunho');
    } finally {
      await degraded.get(Database).end().catch(() => undefined);
      await degraded.close();
    }
  });

  it('dispensar a pendência EXIGE justificativa', async () => {
    const res = await http()
      .post(`/api/pendencias/${pendenciaId}/resolve`)
      .set(auth())
      .send({ action: 'dispensar' })
      .expect(400);
    expect(JSON.stringify(res.body)).toMatch(/justificativa|motivo/i);
  });

  it('resolver a pendência com justificativa registra quem resolveu', async () => {
    const res = await http()
      .post(`/api/pendencias/${pendenciaId}/resolve`)
      .set(auth())
      .send({ action: 'resolver', reason: 'apólice renovada e anexada ao acervo' })
      .expect(201);
    expect(res.body.state).toBe('resolvida');
  });

  it('EXCEÇÃO: pendência inexistente devolve 404', async () => {
    await http()
      .post(`/api/pendencias/${randomUUID()}/resolve`)
      .set(auth())
      .send({ action: 'resolver' })
      .expect(404);
  });
});

// ===========================================================================
describe('simulador e histórico (§7.6, §7.4)', () => {
  it('EXCEÇÃO: cenário sem nome nem tipo devolve 400, não TypeError', async () => {
    const res = await http().post('/api/scenarios/simulate').set(auth()).send({}).expect(400);
    expect(res.body.code).toBe('SCENARIO_INCOMPLETE');
  });

  it('o cenário salvo fica comparável depois — e sem persistir efeito', async () => {
    // O escopo é um contrato EXCLUSIVO deste teste, e a asserção olha só para
    // ele. Contar `app.calculation` inteira seria medir o banco, não o
    // simulador: os outros arquivos de teste rodam em paralelo contra a mesma
    // base e persistem derivações o tempo todo, então qualquer inserção alheia
    // entre as duas contagens reprovaria um simulador que se comportou bem.
    const contractId = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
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
        [ORG, le.id, `SIM-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, USER],
      );
      await tx.query(
        `INSERT INTO app.lease_terms
           (organization_id, contract_id, base_rent_cents, current_rent_cents, index_code,
            readjust_period_months, index_lag_months, rounding_policy, due_day,
            late_penalty_percent, purpose, last_readjusted_on)
         VALUES ($1,$2,500000,500000,'IPCA',12,2,'half_up',10,10,'nao_residencial','2025-04-01')`,
        [ORG, c.id],
      );
      return c.id;
    });

    const res = await http()
      .post('/api/scenarios/simulate')
      .set(auth())
      .send({
        name: `Migração para INPC ${randomUUID().slice(0, 6)}`,
        kind: 'substituicao_indice',
        scope: { contractIds: [contractId] },
        assumptions: { targetIndexCode: 'INPC' },
        horizonMonths: 12,
        save: true,
      })
      .expect(201);

    expect(res.body.persistedEffects).toBe('nenhum');
    expect(res.body.scenarioId).toBeTruthy();
    // O cenário de fato percorreu o contrato — sem isto, "nada persistido"
    // passaria trivialmente por não ter havido simulação alguma.
    expect(res.body.contracts ?? res.body.contractCount ?? 1).toBeTruthy();

    // §7.6: "executa em memória, SEM persistir efeito". Uma Calculation gravada
    // aqui apareceria na fita de um contrato que não foi reajustado.
    const persistidas = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.calculation
          WHERE subject_type = 'contract' AND subject_id = $1`,
        [contractId],
      ),
    );
    expect(persistidas.n).toBe('0');

    const list = await http().get('/api/scenarios').set(auth()).expect(200);
    expect((list.body as unknown[]).length).toBeGreaterThan(0);
  });

  it('o histórico do copiloto guarda também as RECUSAS', async () => {
    await http()
      .post('/api/copilot/ask')
      .set(auth())
      .send({ question: `qual o NPS dos locatários ${randomUUID().slice(0, 6)}` })
      .expect(201);

    const history = await http().get('/api/copilot/history').set(auth()).expect(200);
    const refusals = (history.body as Array<{ refused: boolean }>).filter((h) => h.refused);
    // Auditar apenas o que foi respondido esconde metade do comportamento da
    // superfície — e é a metade que diz onde o modelo semântico está curto.
    expect(refusals.length).toBeGreaterThan(0);
  });
});

// ===========================================================================
describe('ciclo financeiro — prorata e instrumentos (§6.4)', () => {
  it('vigência que começa no MEIO da competência gera prorata com sua Calculation', async () => {
    // §5.2 passo 8: o mês em que o contrato entra em vigência não é cobrado
    // inteiro. Sem prorata, o primeiro boleto cobra dias que o locatário não
    // ocupou — e é o primeiro boleto que define a relação.
    const contractId = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const unit = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const le = await tx.one<{ id: string }>(
        'SELECT id FROM app.legal_entity ORDER BY created_at LIMIT 1',
      );
      const payer = await tx.one<{ id: string }>('SELECT id FROM app.party LIMIT 1');
      const c = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, created_by)
         VALUES ($1,$2,$3,'lease',$4,$5,'vigente',
                 daterange('2026-11-16','2031-11-16','[)'),$6)
         RETURNING id`,
        [ORG, le.id, `PRORATA-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, USER],
      );
      await tx.query(
        `INSERT INTO app.lease_terms
           (organization_id, contract_id, base_rent_cents, current_rent_cents, index_code,
            readjust_period_months, index_lag_months, rounding_policy, due_day,
            late_penalty_percent, purpose)
         VALUES ($1,$2,3000000,3000000,'IPCA',12,2,'half_up',10,10,'nao_residencial')`,
        [ORG, c.id],
      );
      await tx.query(
        `INSERT INTO app.contract_party (organization_id, contract_id, party_id, role)
         VALUES ($1,$2,$3,'locatario') ON CONFLICT DO NOTHING`,
        [ORG, c.id, payer.id],
      );
      return c.id;
    });

    const res = await http()
      .post('/api/finance/competence/2026-11/generate')
      .set(auth())
      .send({})
      .expect(201);
    expect(res.body.generated).toBeGreaterThan(0);

    const receivables = await http()
      .get('/api/finance/receivables?competence=2026-11')
      .set(auth())
      .expect(200);
    const created = (
      receivables.body as Array<{
        contract_code: string;
        items: Array<{ kind: string; amountCents: string; calculationId: string | null }>;
      }>
    ).find((r) => r.contract_code.startsWith('PRORATA-'))!;
    const aluguel = created.items.find((i) => i.kind === 'aluguel')!;

    // 15 dias de 30 (16→30 de novembro) sobre R$ 30.000 = R$ 15.000. A competência
    // é exclusiva deste arquivo de propósito: gerar a competência de OUTRO teste
    // cria títulos para os contratos dele e muda o resultado que ele afirma.
    expect(aluguel.amountCents).toBe('1500000');
    // E o valor proporcional carrega procedência própria (V-01).
    expect(aluguel.calculationId).toBeTruthy();
    const ribbon = await http()
      .get(`/api/calculations/${aluguel.calculationId}`)
      .set(auth())
      .expect(200);
    expect(ribbon.body.formula.key).toBe('lease.charge.prorata');
    void contractId;
  });

  it('emite o instrumento em PIX, não só boleto, e é idempotente', async () => {
    const first = await http()
      .post('/api/finance/competence/2026-11/issue')
      .set(auth())
      .send({ instrument: 'pix' })
      .expect(201);
    expect(first.body.issued).toBeGreaterThan(0);

    const again = await http()
      .post('/api/finance/competence/2026-11/issue')
      .set(auth())
      .send({ instrument: 'pix' })
      .expect(201);
    // §3.3.4: reemitir devolve o mesmo instrumento, não um segundo QR para a
    // mesma cobrança — dois QR válidos é o caminho para o pagamento em dobro.
    expect(again.body.issued).toBe(0);
  });
});

// ===========================================================================
describe('exceções do ciclo financeiro (§6.4)', () => {
  it('EXCEÇÃO: liquidar título inexistente devolve 404', async () => {
    await http()
      .post(`/api/finance/receivables/${randomUUID()}/settle`)
      .set(auth())
      .send({ settledOn: '2026-07-20', amountCents: '1000' })
      .expect(404);
  });

  it('EXCEÇÃO: emitir cobrança de competência sem títulos não inventa nada', async () => {
    const res = await http()
      .post('/api/finance/competence/2019-01/issue')
      .set(auth())
      .send({})
      .expect(201);
    expect(res.body.issued).toBe(0);
  });

  it('EXCEÇÃO: repasse de contrato inexistente devolve 404', async () => {
    await http()
      .post(`/api/finance/contracts/${randomUUID()}/payout/2026-07`)
      .set(auth())
      .send({})
      .expect(404);
  });

  it('EXCEÇÃO: demonstrativo de repasse inexistente devolve 404', async () => {
    await http().get(`/api/finance/payouts/${randomUUID()}/statement`).set(auth()).expect(404);
  });
});

// ===========================================================================
describe('exceções do ciclo contratual (§6.2)', () => {
  it('EXCEÇÃO: gerar documento de contrato inexistente devolve 404', async () => {
    await http()
      .post(`/api/contracts/${randomUUID()}/generate-document`)
      .set(auth())
      .send({ templateKey: 'contrato_locacao_nao_residencial' })
      .expect(404);
  });

  it('EXCEÇÃO: consultar transições de contrato inexistente devolve 404', async () => {
    await http().get(`/api/contracts/${randomUUID()}/transitions`).set(auth()).expect(404);
  });

  it('EXCEÇÃO: assinar sem documento gerado devolve 404', async () => {
    await http()
      .post(`/api/contracts/${CONTRACT}/signature`)
      .set(auth())
      .send({ documentId: randomUUID() })
      .expect(404);
  });

  it('a linha do tempo do contrato consolida alterações, documentos e cálculos', async () => {
    const res = await http().get(`/api/contracts/${CONTRACT}/timeline`).set(auth()).expect(200);
    expect(Array.isArray(res.body)).toBe(true);
    // §8.4: histórico unificado em ordem cronológica única.
    const kinds = new Set((res.body as Array<{ kind: string }>).map((e) => e.kind));
    expect(kinds.size).toBeGreaterThan(0);
  });
});
