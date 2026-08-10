import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Database } from '@imob/db';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';
import { PORT_TOKENS } from './domain/ports/index.js';
import { FakeIndexProvider, FakeLlmProvider } from './infrastructure/providers/fakes.js';

/**
 * Aceite da API. Exercita a stack inteira contra PostgreSQL real, com todas as
 * integrações externas nos `fake` determinísticos (§1.6) — nenhum teste toca a
 * rede.
 *
 * Pré-requisito: `pnpm db:migrate && pnpm db:seed`.
 */

const CONTRACT = '00000000-0000-4000-8000-000000000030';
const USER = '00000000-0000-4000-8000-000000000003';
const ORG = '00000000-0000-4000-8000-000000000001';

let app: INestApplication;
let token: string;

beforeAll(async () => {
  process.env.AUTH_DEV_MODE = 'true';
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();

  const res = await request(app.getHttpServer())
    .post('/api/auth/dev-session')
    .send({ userId: USER })
    .expect(201);
  token = res.body.token as string;
});

afterAll(async () => {
  await app?.get(Database).end().catch(() => undefined);
  await app?.close();
});

const auth = () => ({ Authorization: `Bearer ${token}` });

describe('autenticação e isolamento', () => {
  it('rota protegida sem sessão devolve 401', async () => {
    await request(app.getHttpServer()).get('/api/semantic/rent-roll').expect(401);
  });

  it('token inválido devolve 401, sem revelar se a sessão existiu', async () => {
    await request(app.getHttpServer())
      .get('/api/semantic/rent-roll')
      .set({ Authorization: 'Bearer nao-existe' })
      .expect(401);
  });

  it('a sessão devolve o contexto de tenant resolvido', async () => {
    const res = await request(app.getHttpServer()).get('/api/auth/me').set(auth()).expect(200);
    expect(res.body.organizationId).toBe('00000000-0000-4000-8000-000000000001');
    expect(res.body.userId).toBe(USER);
  });
});

describe('health e degradação (§7.1)', () => {
  it('expõe a capacidade de cada porta', async () => {
    const res = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.database).toBe('up');
    expect(res.body.ports).toHaveLength(6);
    expect(res.body.coreOperationsDependOnLlm).toBe(false);
    expect(res.body.formulaCatalog).toContain('lease.readjustment.accumulated_index@2.1.0');
  });

  it('o provedor de LLM fora NÃO impede nenhuma operação central', async () => {
    // §7.1: "indisponibilidade do provedor de LLM não impede nenhuma operação
    // central. A IA acelera; não é caminho crítico." Aqui isso é verificado, e
    // não afirmado: sobe a stack com o provedor derrubado e exercita o núcleo.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PORT_TOKENS.llm)
      .useValue(new FakeLlmProvider({ alwaysFail: true }))
      .compile();
    const degraded = moduleRef.createNestApplication();
    degraded.setGlobalPrefix('api');
    await degraded.init();

    try {
      const health = await request(degraded.getHttpServer()).get('/api/health').expect(200);
      expect(health.body.ports.find((p: { name: string }) => p.name === 'llm:fake').available).toBe(
        false,
      );

      // O núcleo continua: leitura de portfólio, contrato e reajuste em dry-run.
      await request(degraded.getHttpServer()).get('/api/semantic/rent-roll').set(auth()).expect(200);
      await request(degraded.getHttpServer())
        .get(`/api/contracts/${CONTRACT}`)
        .set(auth())
        .expect(200);
      await request(degraded.getHttpServer())
        .post(`/api/contracts/${CONTRACT}/readjustment/dry-run`)
        .set(auth())
        .send({ anniversaryOn: '2026-06-01' })
        .expect(201);
    } finally {
      await degraded.get(Database).end().catch(() => undefined);
      await degraded.close();
    }
  });

  it('o provedor de índice fora BLOQUEIA a coleta em vez de estimar', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PORT_TOKENS.index)
      .useValue(new FakeIndexProvider({ alwaysFail: true }))
      .compile();
    const degraded = moduleRef.createNestApplication();
    degraded.setGlobalPrefix('api');
    await degraded.init();
    try {
      const health = await request(degraded.getHttpServer()).get('/api/health').expect(200);
      const port = health.body.ports.find((p: { name: string }) => p.name === 'index:fake');
      expect(port.available).toBe(false);
      expect(port.degraded).toBe(true);
    } finally {
      await degraded.get(Database).end().catch(() => undefined);
      await degraded.close();
    }
  });
});

describe('reajuste (Aceite 6)', () => {
  it('dry-run devolve o cálculo completo SEM persistir', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/contracts/${CONTRACT}/readjustment/dry-run`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(201);

    expect(res.body.persisted).toBe(false);
    expect(res.body.calculationId).toBeUndefined();
    expect(res.body.window).toHaveLength(12);
    expect(res.body.factor).toBe('1.09951965');
    expect(res.body.references.filter((r: { type: string }) => r.type === 'index_publication')).toHaveLength(12);
    expect(res.body.steps.map((s: { key: string }) => s.key)).toEqual([
      'base',
      'accumulated_factor',
      'readjusted_value',
      'delta',
    ]);
  });

  it('EXCEÇÃO: publicação faltante devolve 409 com as competências ausentes, nunca 200 estimado', async () => {
    // Sem `anniversaryOn`, o próximo aniversário cai em 2027, cujas publicações
    // ainda não existem — é o caminho de bloqueio da §5.2 passo 2.
    const res = await request(app.getHttpServer())
      .post(`/api/contracts/${CONTRACT}/readjustment/dry-run`)
      .set(auth())
      .send({})
      .expect(409);

    expect(res.body.code).toBe('READJUSTMENT_BLOCKED');
    expect(res.body.missingCompetences.length).toBeGreaterThan(0);
    expect(res.body.message).toMatch(/proibidas/);
  });

  it('EXCEÇÃO: contrato inexistente devolve 404', async () => {
    await request(app.getHttpServer())
      .post(`/api/contracts/${randomUUID()}/readjustment/dry-run`)
      .set(auth())
      .send({ anniversaryOn: '2026-06-01' })
      .expect(404);
  });
});

describe('fita de derivação (§8.2, V-01)', () => {
  it('devolve passos, referências e a versão da fórmula aplicada', async () => {
    const contract = await request(app.getHttpServer())
      .get(`/api/contracts/${CONTRACT}`)
      .set(auth())
      .expect(200);

    const calculationId = contract.body.current_rent_calculation_id as string;
    expect(calculationId).toBeTruthy();

    const res = await request(app.getHttpServer())
      .get(`/api/calculations/${calculationId}`)
      .set(auth())
      .expect(200);

    expect(res.body.output.display).toBe('R$ 12.314,62');
    expect(res.body.formula.key).toBe('lease.readjustment.accumulated_index');
    expect(res.body.formula.version).toBe('2.1.0');
    expect(res.body.formula.legalBasis).toMatch(/Lei 8\.245/);
    expect(res.body.output.rounding).toBe('half_up');

    const pubs = res.body.references.filter((r: { type: string }) => r.type === 'index_publication');
    expect(pubs).toHaveLength(12);
    expect(pubs[0].detail.source).toBe('IBGE/SIDRA');
    expect(pubs[0].detail.collectedAt).toBeTruthy();

    // O passo do fator carrega os doze meses que a fita expande.
    const factor = res.body.steps.find((s: { key: string }) => s.key === 'accumulated_factor');
    expect(factor.detail.months).toHaveLength(12);
  });

  it('EXCEÇÃO: Calculation inexistente devolve 404', async () => {
    await request(app.getHttpServer())
      .get(`/api/calculations/${randomUUID()}`)
      .set(auth())
      .expect(404);
  });
});

describe('contrato e procedência (§4.5)', () => {
  it('devolve chip de procedência por campo e a guarda de campos bloqueantes', async () => {
    const res = await request(app.getHttpServer())
      .get(`/api/contracts/${CONTRACT}`)
      .set(auth())
      .expect(200);

    expect(res.body.canBecomeVigente).toBe(true);
    expect(res.body.blockingPending).toHaveLength(0);

    const fields = res.body.fields as Array<{ criticality: string; source: string; verified: boolean }>;
    // Campos bloqueantes vêm primeiro (§8.5: ordenados por criticidade decrescente).
    expect(fields[0].criticality).toBe('blocking');
    expect(fields.some((f) => f.source === 'extracted' && !f.verified)).toBe(true);
    expect(fields.every((f) => f.criticality !== 'blocking' || f.verified)).toBe(true);
  });
});

describe('camada semântica (§5.8)', () => {
  it('rent roll traz MTM gap e semáforo de vigência calculados na camada, não no cliente', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/semantic/rent-roll')
      .set(auth())
      .expect(200);
    // A afirmação é sobre o que a CAMADA calcula, não sobre quantas linhas o
    // banco tem nem sobre qual contrato ocupa qual unidade. `toHaveLength(1)`
    // dizia, na prática, "este é o único imóvel do banco" — verdade acidental
    // que qualquer teste de cadastro em paralelo desfaz; e fixar o código do
    // contrato do seed dependia de nenhum outro teste anexar um contrato de
    // vigência mais longa à mesma unidade, que é o que a view desempata.
    const linhas = res.body as Array<{
      unit_code: string;
      mtm_gap: string | null;
      vigencia_semaforo: string | null;
      contract_code: string | null;
    }>;
    const locadas = linhas.filter((l) => l.contract_code !== null);
    expect(locadas.length, 'o rent roll precisa ter ao menos uma unidade locada').toBeGreaterThan(0);

    // §5.8: o semáforo é derivado da vigência na camada, para toda linha locada.
    for (const l of locadas) {
      expect(l.vigencia_semaforo, `semáforo ausente em ${l.unit_code}`).toBeTruthy();
    }
    // MTM gap exige avaliação de mercado vigente; o portfólio do seed tem uma.
    expect(locadas.some((l) => l.mtm_gap !== null)).toBe(true);
  });

  it('o monitor de índice ausente é determinístico e consultável', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/semantic/upcoming-readjustments')
      .set(auth())
      .expect(200);
    expect(res.body[0].bloqueado).toBe(true);
    expect(Number(res.body[0].publicacoes_disponiveis)).toBeLessThan(
      res.body[0].publicacoes_exigidas,
    );
  });

  it('o dicionário de dados acompanha a versão do modelo semântico (§7.4)', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/semantic/dictionary')
      .set(auth())
      .expect(200);
    expect(res.body.length).toBeGreaterThan(5);

    // A garantia NÃO é uma versão específica — a camada semântica evolui, e um
    // literal aqui só produziria falha a cada evolução legítima. O que precisa
    // valer é que TODA entrada do dicionário carrega a versão HOJE vigente:
    // uma resposta do copiloto declara `semanticModelVersion`, e essa versão
    // tem de descrever exatamente o dicionário que a produziu (§7.4).
    const current = await app.get(Database).withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ version: string }>(
        `SELECT version FROM semantic.model_version ORDER BY released_at DESC LIMIT 1`,
      ),
    );
    expect(current.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const row of res.body as Array<{ model_version: string }>) {
      expect(row.model_version).toBe(current.version);
    }
  });
});
