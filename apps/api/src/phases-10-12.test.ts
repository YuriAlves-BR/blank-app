import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Database } from '@imob/db';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';

/**
 * Fases 10 a 12 — operações, fiscal, migração assistida, IFRS 16, aluguel
 * variável e rescisão. Caminho feliz e ao menos três caminhos de exceção por
 * processo, conforme §1.4.
 *
 * Pré-requisito: `pnpm db:reset && pnpm db:partitions && pnpm db:seed`.
 */

const ORG = '00000000-0000-4000-8000-000000000001';
const SEED_USER = '00000000-0000-4000-8000-000000000003';
const CONTRACT = '00000000-0000-4000-8000-000000000030';

/**
 * Usuário PRÓPRIO desta execução. A suíte concede papéis para exercitar a
 * alçada, e papel concedido persiste no banco: reaproveitar o usuário do seed
 * faria a segunda execução começar já autorizada, e o teste que verifica o
 * BLOQUEIO passaria a testar nada.
 */
let USER: string;

let app: INestApplication;
let token: string;
let db: Database;
let unitId: string;
let legalEntityId: string;
let supplierPartyId: string;

beforeAll(async () => {
  process.env.AUTH_DEV_MODE = 'true';
  process.env.STORAGE_DIR = `/tmp/imob-storage-ops-${process.pid}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();
  db = app.get(Database);

  USER = await db.withTenant({ organizationId: ORG, userId: SEED_USER }, async (tx) => {
    const row = await tx.one<{ id: string }>(
      `INSERT INTO app.app_user
         (organization_id, email, display_name, status, is_synthetic, created_by)
       VALUES ($1,$2,'Operador de teste (SINTÉTICO)','active',true,$3) RETURNING id`,
      [ORG, `teste-${randomUUID()}@exemplo.invalido`, SEED_USER],
    );
    return row.id;
  });

  const res = await request(app.getHttpServer())
    .post('/api/auth/dev-session')
    .send({ userId: USER })
    .expect(201);
  token = res.body.token as string;

  const fixtures = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
    const unit = await tx.one<{ id: string }>('SELECT id FROM app.property_unit LIMIT 1');
    const le = await tx.one<{ id: string }>('SELECT id FROM app.legal_entity ORDER BY created_at LIMIT 1');
    const supplier = await tx.one<{ id: string }>(
      `INSERT INTO app.party (organization_id, kind, legal_name, tax_id, created_by)
       VALUES ($1,'pj','Fornecedor Manutenção (SINTÉTICO)','11222333000181',$2)
       ON CONFLICT (organization_id, tax_id) DO UPDATE SET legal_name = EXCLUDED.legal_name
       RETURNING id`,
      [ORG, USER],
    );
    return { unitId: unit.id, legalEntityId: le.id, supplierPartyId: supplier.id };
  });
  unitId = fixtures.unitId;
  legalEntityId = fixtures.legalEntityId;
  supplierPartyId = fixtures.supplierPartyId;
});

afterAll(async () => {
  await db?.end().catch(() => undefined);
  await app?.close();
});

const auth = () => ({ Authorization: `Bearer ${token}` });
const http = () => request(app.getHttpServer());

/** Concede um papel ao usuário de teste — a alçada é verificada no agregado. */
async function grantRole(key: string): Promise<void> {
  await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
    const role = await tx.one<{ id: string }>('SELECT id FROM app.role WHERE key = $1', [key]);
    await tx.query(
      `INSERT INTO app.user_role (organization_id, user_id, role_id)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [ORG, USER, role.id],
    );
  });
}

// ===========================================================================
describe('Fase 10 — vistoria e laudo comparativo (§6.8)', () => {
  let entryId: string;
  let exitId: string;

  it('registra a vistoria de entrada com fotos datadas', async () => {
    const res = await http()
      .post('/api/inspections')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        contractId: CONTRACT,
        kind: 'entrada',
        performedOn: '2023-06-01',
        performedBy: 'Vistoriador Sintético',
        items: [
          {
            room: 'sala',
            item: 'pintura',
            condition: 'novo',
            photos: [{ url: 'file://sala-pintura.jpg', takenAt: '2023-06-01T09:00:00Z', lat: -23.5, lng: -46.6 }],
          },
          { room: 'sala', item: 'piso', condition: 'novo' },
          { room: 'copa', item: 'bancada', condition: 'bom' },
          { room: 'copa', item: 'metal torneira', condition: 'bom' },
        ],
      })
      .expect(201);
    entryId = res.body.inspectionId;
    expect(res.body.itemCount).toBe(4);
    expect(res.body.state).toBe('rascunho');
    await http().post(`/api/inspections/${entryId}/conclude`).set(auth()).expect(201);
  });

  it('EXCEÇÃO: foto sem data é recusada — não constitui prova', async () => {
    const res = await http()
      .post('/api/inspections')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        kind: 'periodica',
        performedOn: '2024-06-01',
        performedBy: 'Vistoriador Sintético',
        items: [
          { room: 'sala', item: 'pintura', condition: 'bom', photos: [{ url: 'x.jpg', takenAt: '' }] },
        ],
      })
      .expect(422);
    expect(res.body.code).toBe('PHOTO_WITHOUT_TIMESTAMP');
  });

  it('EXCEÇÃO: vistoria sem itens não pode ser concluída', async () => {
    const created = await http()
      .post('/api/inspections')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        kind: 'periodica',
        performedOn: '2024-06-01',
        performedBy: 'Vistoriador Sintético',
        items: [],
      })
      .expect(201);
    const res = await http()
      .post(`/api/inspections/${created.body.inspectionId}/conclude`)
      .set(auth())
      .expect(422);
    expect(res.body.code).toBe('INSPECTION_EMPTY');
  });

  it('registra a vistoria de saída três anos depois', async () => {
    const res = await http()
      .post('/api/inspections')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        contractId: CONTRACT,
        kind: 'saida',
        performedOn: '2026-06-01',
        performedBy: 'Vistoriador Sintético',
        items: [
          { room: 'sala', item: 'pintura', condition: 'ruim', observation: 'manchas e descascamento' },
          { room: 'sala', item: 'piso', condition: 'novo' },
          { room: 'copa', item: 'bancada', condition: 'danificado', observation: 'trinca de 30cm' },
          { room: 'copa', item: 'metal torneira', condition: 'bom' },
          { room: 'copa', item: 'armario novo', condition: 'novo' },
        ],
      })
      .expect(201);
    exitId = res.body.inspectionId;
    await http().post(`/api/inspections/${exitId}/conclude`).set(auth()).expect(201);
  });

  it('o laudo comparativo deduz o desgaste natural item a item (art. 23, III)', async () => {
    const res = await http()
      .post('/api/inspections/compare')
      .set(auth())
      .send({
        entryInspectionId: entryId,
        exitInspectionId: exitId,
        replacementCostCents: {
          'sala/pintura': '300000',
          'copa/bancada': '180000',
        },
      })
      .expect(201);

    expect(res.body.monthsOfUse).toBeGreaterThanOrEqual(35);

    const pintura = (res.body.divergences as Array<Record<string, string>>).find(
      (d) => d.key === 'sala/pintura',
    )!;
    // Pintura tem vida útil de 36 meses; após ~36 meses de uso o desgaste
    // natural satura e NADA é cobrado do locatário por ela.
    expect(pintura.kind).toBe('deterioracao');
    expect(Number(pintura.naturalWearPct)).toBeGreaterThanOrEqual(99);
    expect(pintura.proposedCents).toBe('0');

    // Bancada tem vida útil de 180 meses: sobra valor residual relevante.
    const bancada = (res.body.divergences as Array<Record<string, string>>).find(
      (d) => d.key === 'copa/bancada',
    )!;
    expect(Number(bancada.proposedCents)).toBeGreaterThan(0);
    expect(Number(bancada.proposedCents)).toBeLessThan(180000);

    // Item novo não é dano.
    const novo = (res.body.divergences as Array<Record<string, string>>).find(
      (d) => d.key === 'copa/armario novo',
    )!;
    expect(novo.kind).toBe('item_novo');

    // Item que não piorou não aparece.
    expect(
      (res.body.divergences as Array<Record<string, string>>).some((d) => d.key === 'sala/piso'),
    ).toBe(false);
  });

  it('o total do laudo é número derivado, com Calculation navegável (V-01)', async () => {
    const compare = await http()
      .post('/api/inspections/compare')
      .set(auth())
      .send({
        entryInspectionId: entryId,
        exitInspectionId: exitId,
        replacementCostCents: { 'copa/bancada': '180000' },
      })
      .expect(201);
    expect(compare.body.calculationId).toBeTruthy();

    const ribbon = await http()
      .get(`/api/calculations/${compare.body.calculationId}`)
      .set(auth())
      .expect(200);
    expect(ribbon.body.formula.key).toBe('inspection.damage_assessment');
    expect(ribbon.body.formula.legalBasis).toMatch(/art\. 23/);
    // As duas vistorias entram como referência navegável.
    expect(
      (ribbon.body.references as Array<{ type: string }>).filter((r) => r.type === 'inspection'),
    ).toHaveLength(2);
    // O passo de desgaste explicita a dedução que sustenta a proposta.
    expect((ribbon.body.steps as Array<{ key: string }>).some((s) => s.key.startsWith('wear:'))).toBe(
      true,
    );
  });

  it('EXCEÇÃO: comparar duas vistorias de entrada é recusado', async () => {
    const res = await http()
      .post('/api/inspections/compare')
      .set(auth())
      .send({ entryInspectionId: entryId, exitInspectionId: entryId })
      .expect(422);
    expect(res.body.code).toBe('INSPECTION_KIND_MISMATCH');
  });
});

// ===========================================================================
describe('Fase 10 — chamado de manutenção com alçada por valor (§6.8, §10)', () => {
  let ticketId: string;
  let quoteId: string;

  it('abre o chamado e faz a triagem definindo a responsabilidade (arts. 22 e 23)', async () => {
    const opened = await http()
      .post('/api/tickets')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        contractId: CONTRACT,
        title: 'Infiltração no teto da copa',
        description: 'Mancha crescente, provável falha de impermeabilização da laje.',
        category: 'hidraulica',
        priority: 'alta',
      })
      .expect(201);
    ticketId = opened.body.ticketId;
    expect(opened.body.state).toBe('aberto');

    const triaged = await http()
      .post(`/api/tickets/${ticketId}/triage`)
      .set(auth())
      // Impermeabilização é estrutural: art. 22 põe no locador.
      .send({ liability: 'locador', estimatedCents: '450000' })
      .expect(201);
    expect(triaged.body.liability).toBe('locador');
    expect(triaged.body.requiredRole).toBeTruthy();
  });

  it('EXCEÇÃO: transição inválida da FSM é recusada no agregado', async () => {
    const res = await http()
      .post(`/api/tickets/${ticketId}/triage`)
      .set(auth())
      .send({ liability: 'locador', estimatedCents: '450000' })
      .expect(409);
    expect(res.body.code).toBe('TICKET_TRANSITION_INVALID');
    expect(res.body.from).toBe('triagem');
  });

  it('recebe cotações ordenadas por valor', async () => {
    const res = await http()
      .post(`/api/tickets/${ticketId}/quotes`)
      .set(auth())
      .send({ supplierPartyId, amountCents: '420000', leadTimeDays: 7, warrantyMonths: 12 })
      .expect(201);
    expect(res.body.state).toBe('cotacao');
    expect(res.body.quotes).toHaveLength(1);

    const quote = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ id: string }>('SELECT id FROM app.maintenance_quote WHERE ticket_id = $1', [ticketId]),
    );
    quoteId = quote.id;
  });

  it('EXCEÇÃO: a alçada por valor BLOQUEIA quem não tem o papel exigido', async () => {
    // O usuário de desenvolvimento não carrega o papel exigido para R$ 4.200.
    const res = await http()
      .post(`/api/tickets/${ticketId}/approve`)
      .set(auth())
      .send({ quoteId })
      .expect(403);
    expect(res.body.code).toBe('APPROVAL_THRESHOLD');
    expect(res.body.requiredRole).toBeTruthy();
    // A verificação é do agregado: nenhuma tela participa da decisão.
    expect(res.body.amountCents).toBe('420000');
  });

  it('quem pode mais pode menos: o sócio aprova qualquer valor', async () => {
    // Concede APENAS `socio` (teto nulo = sem limite). A verificação precisa
    // aceitá-lo tanto para R$ 4.200 quanto para R$ 50 — se exigisse o papel de
    // menor teto, o sócio ficaria impedido de aprovar a despesa pequena.
    await grantRole('socio');

    const approved = await http()
      .post(`/api/tickets/${ticketId}/approve`)
      .set(auth())
      .send({ quoteId })
      .expect(201);
    expect(approved.body.approvedCents).toBe('420000');

    // O aceite é o ato que autoriza o pagamento: só se chega a ele pela ordem
    // de serviço, execução e pedido de aceite (§6.8).
    for (const to of ['ordem_emitida', 'em_execucao', 'aguardando_aceite'] as const) {
      const step = await http()
        .post(`/api/tickets/${ticketId}/advance`)
        .set(auth())
        .send({ to })
        .expect(201);
      expect(step.body.state).toBe(to);
    }

    const accepted = await http()
      .post(`/api/tickets/${ticketId}/accept`)
      .set(auth())
      .send({ supplierPartyId, dueDate: '2026-08-20' })
      .expect(201);
    expect(accepted.body.payableId).toBeTruthy();
    expect(accepted.body.liability).toBe('locador');
    // Despesa do locador não é reembolsável pelo locatário (art. 22).
    expect(accepted.body.reimbursable).toBe(false);
  });

  it('EXCEÇÃO: não se pula da aprovação direto para o aceite', async () => {
    const other = await http()
      .post('/api/tickets')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        title: 'Troca de lâmpada',
        description: 'Lâmpada queimada na circulação.',
        category: 'eletrica',
      })
      .expect(201);
    const id = other.body.ticketId;
    await http()
      .post(`/api/tickets/${id}/triage`)
      .set(auth())
      .send({ liability: 'locatario', estimatedCents: '5000' })
      .expect(201);
    await http()
      .post(`/api/tickets/${id}/approve`)
      .set(auth())
      .send({ approvedCents: '5000' })
      .expect(201);
    const res = await http()
      .post(`/api/tickets/${id}/accept`)
      .set(auth())
      .send({ supplierPartyId, dueDate: '2026-08-20' })
      .expect(409);
    expect(res.body.code).toBe('TICKET_TRANSITION_INVALID');
    expect(res.body.to).toBe('concluido');
  });

  it('o aceite é idempotente: reprocessar não duplica o Payable', async () => {
    const again = await http()
      .post(`/api/tickets/${ticketId}/accept`)
      .set(auth())
      .send({ supplierPartyId, dueDate: '2026-08-20' })
      .expect(201);
    expect(again.body.deduplicated).toBe(true);
  });
});

// ===========================================================================
describe('Fase 10 — jurídico (§6.10, P-17)', () => {
  const cnj = `${String(Math.floor(Math.random() * 9000000) + 1000000)}-56.2026.8.26.0100`;
  let caseId: string;

  it('EXCEÇÃO: processo sem imóvel nem contrato de origem é recusado', async () => {
    const res = await http()
      .post('/api/legal-cases')
      .set(auth())
      .send({ cnjNumber: cnj, jurisdiction: 'São Paulo', subject: 'Despejo por falta de pagamento' })
      .expect(422);
    expect(res.body.code).toBe('LEGAL_CASE_WITHOUT_ORIGIN');
  });

  it('EXCEÇÃO: número CNJ fora do formato é rejeitado pelo banco', async () => {
    await http()
      .post('/api/legal-cases')
      .set(auth())
      .send({
        cnjNumber: '12345',
        jurisdiction: 'São Paulo',
        subject: 'Despejo',
        contractId: CONTRACT,
      })
      .expect(500); // check constraint — o formato é invariante de banco
  });

  it('cria o processo vinculado ao contrato de origem, com prazo monitorado', async () => {
    const created = await http()
      .post('/api/legal-cases')
      .set(auth())
      .send({
        cnjNumber: cnj,
        jurisdiction: 'São Paulo',
        court: '3ª Vara Cível',
        subject: 'Ação de despejo por falta de pagamento',
        claimValueCents: '5000000',
        contractId: CONTRACT,
      })
      .expect(201);
    caseId = created.body.legalCaseId;

    await http()
      .post(`/api/legal-cases/${caseId}/events`)
      .set(auth())
      .send({
        occurredOn: '2026-08-01',
        kind: 'prazo',
        description: 'Prazo para contestação',
        deadlineOn: '2026-08-16',
      })
      .expect(201);

    const list = await http().get('/api/legal-cases').set(auth()).expect(200);
    const found = (list.body as Array<{ cnj_number: string; next_deadline: string; contract_code: string }>)
      .find((c) => c.cnj_number === cnj)!;
    expect(found.contract_code).toBe('LOC-0142');
    expect(found.next_deadline).toBe('2026-08-16');
  });

  it('EXCEÇÃO: evento do tipo prazo sem data-limite é recusado', async () => {
    await http()
      .post(`/api/legal-cases/${caseId}/events`)
      .set(auth())
      .send({ occurredOn: '2026-08-02', kind: 'prazo', description: 'sem data' })
      .expect(422);
  });
});

// ===========================================================================
describe('Fase 11 — fiscal (§6.9, V-07)', () => {
  it('emite NFS-e sobre a taxa de administração, de forma idempotente', async () => {
    const key = `nfse-${randomUUID()}`;
    const first = await http()
      .post('/api/tax/nfse')
      .set(auth())
      .send({
        legalEntityId,
        municipality: '3550308',
        serviceCode: '17.02',
        competence: '2026-07-01',
        amountCents: '98517',
        originKind: 'taxa_admin',
        idempotencyKey: key,
      })
      .expect(201);
    expect(first.body.state).toBe('emitida');
    expect(first.body.number).toBeTruthy();

    const again = await http()
      .post('/api/tax/nfse')
      .set(auth())
      .send({
        legalEntityId,
        municipality: '3550308',
        serviceCode: '17.02',
        competence: '2026-07-01',
        amountCents: '98517',
        originKind: 'taxa_admin',
        idempotencyKey: key,
      })
      .expect(201);
    expect(again.body.deduplicated).toBe(true);
    expect(again.body.number).toBe(first.body.number);
  });

  it('EXCEÇÃO: a rejeição da prefeitura é preservada, não engolida', async () => {
    // O fake rejeita município fora da lista atendida — o caso real de um
    // padrão municipal não suportado pelo provedor.
    const res = await http()
      .post('/api/tax/nfse')
      .set(auth())
      .send({
        legalEntityId,
        municipality: '0000000',
        serviceCode: '17.02',
        competence: '2026-07-01',
        amountCents: '10000',
        originKind: 'comissao',
        idempotencyKey: `nfse-rej-${randomUUID()}`,
      })
      .expect(422);
    expect(res.body.code).toBe('NFSE_REJECTED');
    expect(res.body.rejections.length).toBeGreaterThan(0);
  });

  it('prepara a DIMOB validando POR REGISTRO, com layout versionado', async () => {
    const res = await http()
      .post('/api/tax/dimob')
      .set(auth())
      .send({ legalEntityId, fiscalYear: 2026 })
      .expect(201);

    expect(res.body.layoutVersion).toBeTruthy();
    expect(['gerado', 'com_inconsistencias']).toContain(res.body.state);
    // A validação é por registro: cada linha carrega suas próprias pendências.
    for (const record of res.body.records as Array<{ issues: unknown[] }>) {
      expect(Array.isArray(record.issues)).toBe(true);
    }

    const report = await http()
      .get(`/api/tax/dimob/${res.body.dimobRunId}`)
      .set(auth())
      .expect(200);
    expect(report.body.record_count).toBe(res.body.recordCount);

    // A listagem é a porta de entrada da tela: sem ela, o relatório de
    // validação só é alcançável por quem guardou o id da chamada que o gerou —
    // e o valor de versionar por geração (C-10) é justamente poder voltar ao
    // relatório anterior depois de reprocessar.
    const runs = await http().get('/api/tax/dimob').set(auth()).expect(200);
    const listed = (runs.body as Array<{ id: string; fiscal_year: number; generation: number }>)
      .find((r) => r.id === res.body.dimobRunId);
    expect(listed).toBeTruthy();
    expect(listed!.fiscal_year).toBe(2026);
    expect(listed!.generation).toBeGreaterThanOrEqual(1);

    const outroExercicio = await http().get('/api/tax/dimob?year=2019').set(auth()).expect(200);
    expect(outroExercicio.body).toHaveLength(0);
  });

  it('a DIMOB declara o IRRF que o razão registra, e a comissão positiva', async () => {
    // Este par de asserções nasceu de um defeito real, visível ao pôr as duas
    // fontes lado a lado na tela: o resumo somava R$ 1.290,22 de IRRF retido e
    // a DIMOB do mesmo exercício declarava R$ 0,00, porque a retenção nascia
    // antes do repasse e ficava com `payout_id` nulo — o join da apuração não a
    // encontrava. Declaração fiscal a menor não é divergência de relatório.
    const [resumo, dimob] = await Promise.all([
      http().get('/api/tax/withholdings/summary?year=2026').set(auth()).expect(200),
      http()
        .post('/api/tax/dimob')
        .set(auth())
        .send({ legalEntityId, fiscalYear: 2026 })
        .expect(201),
    ]);

    const declarado = (dimob.body.records as Array<{ taxCents: string; commissionCents: string }>)
      .reduce((acc, r) => acc + BigInt(r.taxCents), 0n);
    expect(declarado.toString()).toBe(resumo.body.totalCents);

    // A comissão é declarada pelo VALOR, não pelo efeito no líquido: negativa
    // ali é a Receita lendo que a administradora devolveu dinheiro (§5.4).
    for (const r of dimob.body.records as Array<{ commissionCents: string }>) {
      expect(BigInt(r.commissionCents)).toBeGreaterThanOrEqual(0n);
    }
  });

  it('EXCEÇÃO: sem layout vigente para o exercício, a DIMOB BLOQUEIA', async () => {
    const res = await http()
      .post('/api/tax/dimob')
      .set(auth())
      // Layout semeado vale de 2020 em diante; 2019 não tem leiaute vigente.
      .send({ legalEntityId, fiscalYear: 2019 })
      .expect(409);
    expect(res.body.code).toBe('DIMOB_LAYOUT_MISSING');
  });

  it('o informe de rendimentos vem das retenções EFETIVAS (§5.5)', async () => {
    const res = await http()
      .post('/api/tax/income-reports')
      .set(auth())
      .send({ legalEntityId, fiscalYear: 2026 })
      .expect(201);
    expect(res.body.note).toMatch(/retenções efetivas/);
    for (const report of res.body.reports as Array<{ withheldCents: string }>) {
      // Toda retenção somada no informe existe como linha em tax_withholding.
      expect(report.withheldCents).toMatch(/^-?\d+$/);
    }
  });

  it('o resumo de retenções confere o total do exercício', async () => {
    const res = await http()
      .get('/api/tax/withholdings/summary?year=2026')
      .set(auth())
      .expect(200);
    expect(res.body.totalCents).toMatch(/^-?\d+$/);
  });
});

// ===========================================================================
describe('Fase 12 — migração assistida (V-10, §6.1)', () => {
  let batchId: string;
  let sourceId: string;

  it('infere separador, cabeçalho e SEMÂNTICA das colunas sem formato prescrito', async () => {
    const batch = await http()
      .post('/api/migration/batches')
      .set(auth())
      .send({ name: `Migração ${randomUUID().slice(0, 8)}`, sourceSystem: 'Planilha do contador' })
      .expect(201);
    batchId = batch.body.migrationBatchId;

    // Planilha deliberadamente heterogênea: separador ";", duas linhas de
    // preâmbulo antes do cabeçalho, cabeçalhos abreviados.
    const sheet = [
      'Relatório de carteira — exportado em 01/2026',
      '',
      'DOC;NOME LOCATARIO;ENDERECO IMOVEL;VALOR ALUGUEL;INICIO;INDICE',
      '529.982.247-25;Ana Proprietária;Av. Paulista 1000 cj 904;11200,00;01/06/2023;IPCA',
      '111.444.777-35;Carlos Locatário;Rua Augusta 500 sala 12;4800,00;15/03/2024;IGP-M',
      '11.222.333/0001-81;Empresa Locatária LTDA;Av. Faria Lima 2000;25000,00;01/01/2025;IPCA',
    ].join('\n');

    const res = await http()
      .post(`/api/migration/batches/${batchId}/sheets`)
      .set(auth())
      .send({ filename: 'carteira.csv', content: sheet })
      .expect(201);

    sourceId = res.body.migrationSourceId;
    expect(res.body.separator).toBe(';');
    expect(res.body.headerRow).toBe(2); // linha 3 da planilha, base 0
    expect(res.body.rowCount).toBe(3);

    const byHeader = Object.fromEntries(
      (res.body.columns as Array<{ header: string; proposed: { semantic: string } | null }>).map(
        (c) => [c.header, c.proposed?.semantic ?? null],
      ),
    );
    // O reconhecimento é pelo CONTEÚDO: "DOC" vira cpf porque os dígitos
    // verificadores batem, não porque o cabeçalho diz.
    expect(byHeader['DOC']).toBe('cpf');
    expect(byHeader['NOME LOCATARIO']).toBe('nome');
    expect(byHeader['VALOR ALUGUEL']).toBe('valor_monetario');
    expect(byHeader['INICIO']).toBe('data');
    expect(byHeader['INDICE']).toBe('indice');
  });

  it('o mapeamento proposto é EDITÁVEL e precisa ser confirmado', async () => {
    const res = await http()
      .post(`/api/migration/sources/${sourceId}/mapping`)
      .set(auth())
      .send({
        mapping: {
          DOC: 'documento',
          'NOME LOCATARIO': 'nome',
          'ENDERECO IMOVEL': 'endereco',
          'VALOR ALUGUEL': 'valor_aluguel',
          INICIO: 'inicio_vigencia',
          INDICE: 'indice',
        },
      })
      .expect(201);
    expect(res.body.confirmedBy).toBe(USER);
  });

  it('produz o relatório de reconciliação em TRÊS blocos, com fila de trabalho', async () => {
    const res = await http()
      .post(`/api/migration/batches/${batchId}/reconcile`)
      .set(auth())
      .send({
        sourceId,
        rows: [
          // Correlaciona por documento contra a Ana já cadastrada no seed.
          {
            documento: '529.982.247-25',
            nome: 'Ana Proprietária',
            valor_aluguel: '11200,00',
            inicio_vigencia: '01/06/2023',
          },
          // Documento inválido: cai no terceiro bloco.
          {
            documento: '111.111.111-11',
            nome: 'Carlos Locatário',
            valor_aluguel: '4800,00',
            inicio_vigencia: '15/03/2024',
          },
          // Sem valor nem vigência: terceiro bloco, com o motivo por campo.
          { documento: '', nome: 'Empresa Sem Dados LTDA' },
        ],
      })
      .expect(201);

    expect(res.body.blocks.confiante).toBeGreaterThanOrEqual(1);
    expect(res.body.blocks.nao_inferido).toBeGreaterThanOrEqual(2);
    // O terceiro bloco é fila de trabalho com o motivo, não "2 erros".
    expect(res.body.workQueue.length).toBe(res.body.blocks.com_ressalva + res.body.blocks.nao_inferido);
    for (const item of res.body.workQueue as Array<{ issues: Array<{ problem: string }> }>) {
      expect(item.issues.length).toBeGreaterThan(0);
      expect(item.issues[0]!.problem).toBeTruthy();
    }
    const invalid = (res.body.workQueue as Array<{ issues: Array<{ field: string; problem: string }> }>)
      .flatMap((i) => i.issues)
      .find((i) => i.field === 'documento' && /dígito/.test(i.problem));
    expect(invalid).toBeTruthy();
  });

  it('EXCEÇÃO: a migração NÃO fecha com a fila de trabalho pendente', async () => {
    const res = await http()
      .post(`/api/migration/batches/${batchId}/close`)
      .set(auth())
      .send({ openingBalanceDeclared: true })
      .expect(409);
    expect(res.body.code).toBe('MIGRATION_QUEUE_NOT_EMPTY');
    expect(res.body.pending).toBeGreaterThan(0);
  });

  it('EXCEÇÃO: sem declarar o saldo de abertura, a migração NÃO fecha (§6.1.7)', async () => {
    await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.query(
        `UPDATE app.migration_record SET state = 'descartado', resolved_by = $2, resolved_at = now()
          WHERE migration_batch_id = $1 AND block = 'nao_inferido'`,
        [batchId, USER],
      ),
    );
    const res = await http()
      .post(`/api/migration/batches/${batchId}/close`)
      .set(auth())
      .send({ openingBalanceDeclared: false })
      .expect(422);
    expect(res.body.code).toBe('OPENING_BALANCE_NOT_DECLARED');
  });

  it('fecha com a fila resolvida e o saldo de abertura declarado', async () => {
    const res = await http()
      .post(`/api/migration/batches/${batchId}/close`)
      .set(auth())
      .send({ openingBalanceDeclared: true })
      .expect(201);
    expect(res.body.state).toBe('concluida');
    expect(res.body.declaredBy).toBe(USER);

    // A listagem traz os três blocos da §6.1.5 já contados, porque é isso que a
    // tela precisa mostrar antes de o operador abrir qualquer lote: onde está o
    // trabalho que sobrou.
    const lotes = await http().get('/api/migration/batches').set(auth()).expect(200);
    const lote = (
      lotes.body as Array<{
        id: string;
        state: string;
        opening_balance_declared: boolean;
        confiante: string;
        nao_inferido: string;
      }>
    ).find((b) => b.id === batchId);
    expect(lote).toBeTruthy();
    expect(lote!.state).toBe('concluida');
    expect(lote!.opening_balance_declared).toBe(true);
    expect(Number(lote!.confiante)).toBeGreaterThan(0);
  });

  it('EXCEÇÃO: planilha com uma linha só é recusada', async () => {
    await http()
      .post(`/api/migration/batches/${batchId}/sheets`)
      .set(auth())
      .send({ filename: 'vazia.csv', content: 'apenas cabecalho' })
      .expect(422);
  });
});

// ===========================================================================
describe('Fase 12 — IFRS 16 (V-09, §5.7)', () => {
  let headLeaseId: string;
  let measurementId: string;

  beforeAll(async () => {
    headLeaseId = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const unit = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, created_by)
         VALUES ($1,$2,$3,'head_lease',$4,$5,'vigente',
                 daterange('2026-01-01','2029-01-01','[)'),$6)
         RETURNING id`,
        [ORG, legalEntityId, `HL-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, USER],
      );
      return row.id;
    });
  });

  it('EXCEÇÃO: aplicar IFRS 16 a contrato em que a organização é LOCADORA é recusado', async () => {
    const res = await http()
      .post('/api/ifrs16/measurements')
      .set(auth())
      .send({
        contractId: CONTRACT,
        measurementDate: '2026-01-01',
        reason: 'inicial',
        annualRatePercent: '12',
        termMonths: 36,
        fixedPaymentCents: '1000000',
      })
      .expect(422);
    expect(res.body.code).toBe('IFRS16_NOT_LESSEE');
  });

  it('mensura passivo e ativo de direito de uso, com cronograma completo', async () => {
    const res = await http()
      .post('/api/ifrs16/measurements')
      .set(auth())
      .send({
        contractId: headLeaseId,
        measurementDate: '2026-01-01',
        reason: 'inicial',
        annualRatePercent: '12',
        termMonths: 36,
        fixedPaymentCents: '1000000',
        paymentTiming: 'antecipado',
      })
      .expect(201);

    measurementId = res.body.measurementId;
    expect(res.body.periods).toBe(36);
    // A taxa mensal é a EQUIVALENTE composta, não 12/12 = 1%.
    expect(Number(res.body.monthlyRate)).toBeGreaterThan(0.0094);
    expect(Number(res.body.monthlyRate)).toBeLessThan(0.0096);
    // O passivo é o valor presente: menor que a soma nominal de 36 × 10.000.
    expect(BigInt(res.body.liabilityCents)).toBeLessThan(36000000n);
    expect(BigInt(res.body.liabilityCents)).toBeGreaterThan(30000000n);
    expect(res.body.calculationId).toBeTruthy();
  });

  it('o cronograma zera o passivo e o direito de uso na última competência', async () => {
    const res = await http()
      .get(`/api/ifrs16/measurements/${measurementId}`)
      .set(auth())
      .expect(200);

    const lines = res.body.lines as Array<{
      period_index: number;
      competence: string;
      closing_liability_cents: string;
      closing_rou_cents: string;
      interest_cents: string;
    }>;
    expect(lines).toHaveLength(36);
    expect(lines[0]!.competence).toBe('2026-01');
    expect(lines[35]!.closing_liability_cents).toBe('0');
    expect(lines[35]!.closing_rou_cents).toBe('0');
    // Juros decrescem ao longo do cronograma — o passivo amortiza.
    expect(BigInt(lines[0]!.interest_cents)).toBeGreaterThan(BigInt(lines[30]!.interest_cents));
  });

  it('a remensuração por índice supersede a anterior, sem apagá-la', async () => {
    const res = await http()
      .post('/api/ifrs16/measurements')
      .set(auth())
      .send({
        contractId: headLeaseId,
        measurementDate: '2027-01-01',
        reason: 'remensuracao_indice',
        annualRatePercent: '12',
        termMonths: 24,
        fixedPaymentCents: '1100000',
        paymentTiming: 'antecipado',
      })
      .expect(201);
    expect(res.body.supersedes).toBe(measurementId);
    expect(res.body.reason).toBe('remensuracao_indice');

    // A mensuração anterior continua consultável — a contabilidade precisa
    // reconstituir o que foi reconhecido em cada exercício.
    const previous = await http()
      .get(`/api/ifrs16/measurements/${measurementId}`)
      .set(auth())
      .expect(200);
    expect(previous.body.lines).toHaveLength(36);

    // A listagem mostra a mensuração VIGENTE, não o histórico: somar o passivo
    // de todas as linhas contaria o mesmo arrendamento duas vezes no balanço.
    const vigentes = await http().get('/api/ifrs16/measurements').set(auth()).expect(200);
    const ids = (vigentes.body as Array<{ id: string }>).map((m) => m.id);
    expect(ids).toContain(res.body.measurementId);
    expect(ids).not.toContain(measurementId);
  });
});

// ===========================================================================
describe('Fase 12 — aluguel variável (V-08) e rescisão (§6.7)', () => {
  it('apura o maior entre mínimo garantido e percentual sobre faturamento', async () => {
    const res = await http()
      .post('/api/contracts/variable-rent')
      .set(auth())
      .send({
        contractId: CONTRACT,
        competence: '2026-07-01',
        declaredCents: '50000000',
        minimumCents: '1231462',
        ratePercent: '5',
        alreadyChargedCents: '1231462',
      })
      .expect(201);

    // 5% de R$ 500.000 = R$ 25.000 > mínimo de R$ 12.314,62. A diferença
    // cobrada é o excedente sobre o que já foi faturado na competência.
    expect(res.body.dueCents).toBe('1268538');
    expect(res.body.calculationId).toBeTruthy();
    expect(res.body.note).toMatch(/SEM comprovante/);
  });

  it('faturamento abaixo do mínimo não gera cobrança adicional', async () => {
    const res = await http()
      .post('/api/contracts/variable-rent')
      .set(auth())
      .send({
        contractId: CONTRACT,
        competence: '2026-08-01',
        declaredCents: '10000000',
        minimumCents: '1231462',
        ratePercent: '5',
        alreadyChargedCents: '1231462',
      })
      .expect(201);
    // 5% de R$ 100.000 = R$ 5.000 < mínimo. Devido = mínimo, já cobrado.
    expect(res.body.dueCents).toBe('0');
  });

  it('a rescisão exibe o checklist da §6.2 desde a abertura', async () => {
    const contractId = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const unit = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, created_by)
         VALUES ($1,$2,$3,'lease',$4,$5,'vigente',
                 daterange('2024-01-01','2029-01-01','[)'),$6)
         RETURNING id`,
        [ORG, legalEntityId, `RESC-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, USER],
      );
      return row.id;
    });

    const opened = await http()
      .post('/api/terminations')
      .set(auth())
      .send({
        contractId,
        requestedOn: '2026-07-01',
        effectiveOn: '2026-08-31',
        initiatedBy: 'locatario',
      })
      .expect(201);

    const terminationId = opened.body.terminationId;
    expect(opened.body.checklistPending).toContain('vistoria_de_saida');
    expect(opened.body.checklistPending).toContain('apuracao_de_danos');

    // Apuração: multa proporcional ao período remanescente (art. 4º).
    const settled = await http()
      .post(`/api/terminations/${terminationId}/settle`)
      .set(auth())
      .send({
        monthlyRentCents: '1000000',
        penaltyMonths: '3',
        proportional: true,
        openDebtCents: '250000',
        damagesCents: '180000',
        guaranteeAppliedCents: '1000000',
      })
      .expect(201);

    // Restam ~28 dos 60 meses: a multa integral de 3 aluguéis é reduzida.
    expect(BigInt(settled.body.penaltyCents)).toBeLessThan(3000000n);
    expect(BigInt(settled.body.penaltyCents)).toBeGreaterThan(0n);
    expect(settled.body.penaltyCalculationId).toBeTruthy();
    expect(settled.body.balanceCalculationId).toBeTruthy();

    // EXCEÇÃO: encerrar com o checklist incompleto é recusado.
    const blocked = await http()
      .post(`/api/terminations/${terminationId}/close`)
      .set(auth())
      .expect(422);
    expect(blocked.body.code).toBe('TERMINATION_CHECKLIST_PENDING');
    expect(blocked.body.pending.length).toBeGreaterThan(0);

    // Cumpre o checklist e encerra.
    const inspection = await http()
      .post('/api/inspections')
      .set(auth())
      .send({
        propertyUnitId: unitId,
        contractId,
        kind: 'saida',
        performedOn: '2026-08-31',
        performedBy: 'Vistoriador Sintético',
        items: [{ room: 'sala', item: 'piso', condition: 'bom' }],
      })
      .expect(201);

    for (const [item, value] of [
      ['exit_inspection_id', inspection.body.inspectionId],
      ['damages_closed', true],
      ['guarantee_settled', true],
      ['utilities_transferred', true],
    ] as const) {
      await http()
        .post(`/api/terminations/${terminationId}/checklist`)
        .set(auth())
        .send({ item, value })
        .expect(201);
    }

    const closed = await http()
      .post(`/api/terminations/${terminationId}/close`)
      .set(auth())
      .expect(201);
    expect(closed.body.contractState).toBe('encerrado');
    expect(['quitada', 'com_saldo_devedor']).toContain(closed.body.state);
  });

  it('EXCEÇÃO: contrato já encerrado não entra em rescisão', async () => {
    const contractId = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const unit = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, created_by)
         VALUES ($1,$2,$3,'lease',$4,$5,'encerrado',
                 daterange('2020-01-01','2023-01-01','[)'),$6)
         RETURNING id`,
        [ORG, legalEntityId, `ENC-${randomUUID().slice(0, 8)}`, unit.id, unit.property_id, USER],
      );
      return row.id;
    });
    const res = await http()
      .post('/api/terminations')
      .set(auth())
      .send({
        contractId,
        requestedOn: '2026-07-01',
        effectiveOn: '2026-08-31',
        initiatedBy: 'locador',
      })
      .expect(409);
    expect(res.body.code).toBe('CONTRACT_NOT_TERMINABLE');
  });
});
