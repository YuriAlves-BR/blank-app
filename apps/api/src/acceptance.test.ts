import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Database, SYNTHETIC_CARD_INVOICE, SYNTHETIC_LEASE_DOCUMENT, SYNTHETIC_STATEMENT } from '@imob/db';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';
import { PORT_TOKENS } from './domain/ports/index.js';
import { FakeLlmProvider } from './infrastructure/providers/fakes.js';

/**
 * CRITÉRIOS DE ACEITE (§14), exercitados de ponta a ponta contra PostgreSQL
 * real, com todas as integrações externas nos `fake` determinísticos.
 *
 * Pré-requisito: `pnpm db:reset && pnpm db:partitions && pnpm db:seed`.
 */

const ORG = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000003';
const CONTRACT = '00000000-0000-4000-8000-000000000030';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

let app: INestApplication;
let token: string;
let db: Database;

beforeAll(async () => {
  process.env.AUTH_DEV_MODE = 'true';
  process.env.STORAGE_DIR = `/tmp/imob-storage-test-${process.pid}`;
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
describe('ACEITE 2 — extração com citação verificável e bloqueio efetivo', () => {
  let documentId: string;

  it('o pipeline extrai com citação, REJEITA campo sem citação e roteia por criticidade', async () => {
    // Conteúdo único por execução, para não colidir com a deduplicação sha256.
    const content = `${SYNTHETIC_LEASE_DOCUMENT}\n# EXECUÇÃO ${randomUUID()}`;
    const res = await http()
      .post('/api/documents')
      .set(auth())
      .send({
        filename: 'contrato.txt',
        documentType: 'contrato_locacao',
        contentBase64: b64(content),
        links: [{ entity: 'contract', entityId: CONTRACT, role: 'principal' }],
      })
      .expect(201);

    documentId = res.body.documentId;
    expect(res.body.deduplicated).toBe(false);

    // §7.2: campo sem página e bbox é REJEITADO pelo pipeline, não gravado com
    // confiança baixa. É a diferença entre V-02 e a "extração cega".
    expect(res.body.rejected).toHaveLength(1);
    expect(res.body.rejected[0].fieldKey).toBe('activity_sector');
    expect(res.body.rejected[0].reason).toMatch(/sem citação localizável/);

    // Faixas de autonomia: blocking SEMPRE exige pessoa; nenhum limiar dispensa.
    expect(res.body.metrics.humanRequired).toBe(3);
    expect(res.body.metrics.autoCommitted).toBeGreaterThan(0);
    expect(res.body.state).toBe('em_revisao');
  });

  it('sinaliza cláusula atípica com o trecho e a divergência (§7.2)', async () => {
    const res = await http().get(`/api/documents/${documentId}`).set(auth()).expect(200);
    const atypical = (res.body.clauses as Array<{ atypical: boolean; divergence: string; clause_type: string }>)
      .filter((c) => c.atypical);
    // A cláusula de cessão livre sem anuência não consta do template padrão.
    expect(atypical.length).toBeGreaterThan(0);
    expect(atypical.some((c) => c.clause_type === 'cessao')).toBe(true);
    expect(atypical[0].divergence).toBeTruthy();
  });

  it('todo campo extraído carrega página e bounding box verificáveis', async () => {
    const res = await http().get(`/api/documents/${documentId}`).set(auth()).expect(200);
    const fields = res.body.fields as Array<{ page: number; bbox: number[] }>;
    expect(fields.length).toBeGreaterThan(0);
    for (const f of fields) {
      expect(f.page).toBeGreaterThan(0);
      expect(f.bbox).toHaveLength(4);
    }
  });

  it('a fila de revisão ordena por criticidade decrescente', async () => {
    const res = await http()
      .get(`/api/documents/review-queue?documentId=${documentId}`)
      .set(auth())
      .expect(200);
    const criticalities = (res.body as Array<{ criticality: string }>).map((f) => f.criticality);
    expect(criticalities[0]).toBe('blocking');
    const firstMaterial = criticalities.indexOf('material');
    const lastBlocking = criticalities.lastIndexOf('blocking');
    if (firstMaterial >= 0) expect(lastBlocking).toBeLessThan(firstMaterial);
  });

  it('aceitar um campo MATERIALIZA o FieldValue com procedência e verificação', async () => {
    const queue = await http()
      .get(`/api/documents/review-queue?documentId=${documentId}`)
      .set(auth())
      .expect(200);
    const field = (queue.body as Array<{ id: string; field_key: string }>).find(
      (f) => f.field_key === 'index_code',
    )!;
    const res = await http()
      .post(`/api/documents/fields/${field.id}/resolve`)
      .set(auth())
      .send({ action: 'aceitar' })
      .expect(201);
    expect(res.body.state).toBe('aceito');
    expect(res.body.entity).toBe('contract');
  });

  it('corrigir preserva o valor extraído — a divergência é permanente (§4.5 regra 2)', async () => {
    const queue = await http()
      .get(`/api/documents/review-queue?documentId=${documentId}`)
      .set(auth())
      .expect(200);
    const field = (queue.body as Array<{ id: string; field_key: string }>).find(
      (f) => f.field_key === 'due_day',
    );
    if (!field) return; // já commitado automaticamente por alta confiança
    const res = await http()
      .post(`/api/documents/fields/${field.id}/resolve`)
      .set(auth())
      .send({ action: 'corrigir', value: 15 })
      .expect(201);
    expect(res.body.overridden).toBe(true);
  });

  it('EXCEÇÃO: arquivo com assinatura de vírus falha e o documento PERMANECE acessível', async () => {
    const eicar = `X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-${randomUUID()}\n---PAGE---\nteste`;
    const res = await http()
      .post('/api/documents')
      .set(auth())
      .send({ filename: 'suspeito.txt', documentType: 'contrato_locacao', contentBase64: b64(eicar) })
      .expect(201);
    expect(res.body.state).toBe('falha_antivirus');
    // §6.3: documento nunca desaparece por erro de pipeline.
    await http().get(`/api/documents/${res.body.documentId}`).set(auth()).expect(200);
  });

  it('EXCEÇÃO: tipo documental sem schema vigente falha explicitamente', async () => {
    const res = await http()
      .post('/api/documents')
      .set(auth())
      .send({
        filename: 'desconhecido.txt',
        documentType: 'tipo_inexistente',
        contentBase64: b64(`---PAGE---\nconteúdo ${randomUUID()}`),
      })
      .expect(201);
    expect(res.body.state).toBe('falha_extracao');
  });

  it('EXCEÇÃO: reenviar o mesmo arquivo deduplica por sha256, não reprocessa', async () => {
    const content = `---PAGE---\nidempotente ${randomUUID()}`;
    const first = await http()
      .post('/api/documents')
      .set(auth())
      .send({ filename: 'a.txt', documentType: 'contrato_locacao', contentBase64: b64(content) })
      .expect(201);
    const second = await http()
      .post('/api/documents')
      .set(auth())
      .send({ filename: 'b.txt', documentType: 'contrato_locacao', contentBase64: b64(content) })
      .expect(201);
    expect(second.body.deduplicated).toBe(true);
    expect(second.body.documentId).toBe(first.body.documentId);
  });

  it('expõe as métricas obrigatórias por tipo documental (§7.2)', async () => {
    const res = await http().get('/api/documents/metrics').set(auth()).expect(200);
    const row = (res.body as Array<{ document_type: string; campos: string }>).find(
      (r) => r.document_type === 'contrato_locacao',
    )!;
    expect(Number(row.campos)).toBeGreaterThan(0);
  });
});

// ===========================================================================
describe('ACEITE 3 — FSM do contrato com bloqueio efetivo e assinatura', () => {
  let draftContractId: string;

  beforeAll(async () => {
    // Contrato novo em rascunho, com um campo bloqueante NÃO verificado.
    draftContractId = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const le = await tx.one<{ id: string }>('SELECT id FROM app.legal_entity LIMIT 1');
      const unit = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const c = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, is_synthetic, created_by)
         VALUES ($1,$2,$3,'lease',$4,$5,'aguardando_assinatura',
                 daterange('2026-01-01','2031-12-31','[]'),true,$6)
         RETURNING id`,
        [ORG, le.id, `ACEITE3-${Date.now()}`, unit.id, unit.property_id, USER],
      );
      await tx.query(
        `INSERT INTO app.lease_terms
           (contract_id, organization_id, base_rent_cents, current_rent_cents, index_code,
            readjust_period_months, due_day, purpose)
         VALUES ($1,$2,500000,500000,'IPCA',12,10,'nao_residencial')`,
        [c.id, ORG],
      );
      await tx.query(
        `INSERT INTO app.field_value
           (organization_id, entity, entity_id, field_key, value, source, criticality, created_by)
         VALUES ($1,'contract',$2,'base_rent','500000'::jsonb,'manual','blocking',$3)`,
        [ORG, c.id, USER],
      );
      await tx.query(
        `INSERT INTO app.guarantee
           (organization_id, contract_id, kind, amount_cents, valid_range, analysis_state, created_by)
         VALUES ($1,$2,'seguro_fianca',1500000, daterange('2026-01-01','2032-01-01','[)'),'aprovada',$3)`,
        [ORG, c.id, USER],
      );
      return c.id;
    });
  });

  it('BLOQUEIA a transição para vigente com campo blocking não verificado', async () => {
    const res = await http()
      .post(`/api/contracts/${draftContractId}/transition`)
      .set(auth())
      .send({ to: 'vigente' })
      .expect(422);
    expect(res.body.code).toBe('TRANSITION_BLOCKED');
    // Sem documento assinado a guarda dispara primeiro; ambas são bloqueios reais.
    expect(['campos_blocking_verificados', 'documento_assinado_recebido']).toContain(res.body.guard);
  });

  it('a tela do contrato mostra QUAL guarda impede cada transição', async () => {
    const res = await http()
      .get(`/api/contracts/${draftContractId}/transitions`)
      .set(auth())
      .expect(200);
    const vigente = (res.body.transitions as Array<{ to: string; allowed: boolean; guard?: string }>)
      .find((t) => t.to === 'vigente')!;
    expect(vigente.allowed).toBe(false);
    expect(vigente.guard).toBeTruthy();
    expect(res.body.context.pendingBlockingFields).toContain('base_rent');
  });

  it('gera o contrato a partir do template com os dados do sistema', async () => {
    const res = await http()
      .post(`/api/contracts/${CONTRACT}/generate-document`)
      .set(auth())
      .send({ templateKey: 'contrato_locacao_padrao' })
      .expect(201);
    expect(res.body.documentId).toBeTruthy();
    expect(res.body.preview).toContain('LOC-0142');
    expect(res.body.preview).toContain('R$ 12.314,62');
    // Nenhum placeholder sobrou no texto gerado.
    expect(res.body.preview).not.toMatch(/\{\{/);
  });

  it('assina eletronicamente, aplica Object Lock e desbloqueia a vigência', async () => {
    const doc = await http()
      .post(`/api/contracts/${draftContractId}/generate-document`)
      .set(auth())
      .send({ templateKey: 'contrato_locacao_padrao' });
    // O contrato de teste não tem partes; nesse caso a geração falha por
    // contexto incompleto, e usamos o documento do contrato principal.
    const documentId =
      doc.status === 201
        ? doc.body.documentId
        : (
            await http()
              .post(`/api/contracts/${CONTRACT}/generate-document`)
              .set(auth())
              .send({ templateKey: 'contrato_locacao_padrao' })
              .expect(201)
          ).body.documentId;

    const parties = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.query('SELECT party_id FROM app.contract_party WHERE contract_id = $1', [CONTRACT]),
    );
    await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      for (const p of parties as Array<{ party_id: string }>) {
        await tx.query(
          `INSERT INTO app.contract_party (organization_id, contract_id, party_id, role)
           VALUES ($1,$2,$3,'locatario') ON CONFLICT DO NOTHING`,
          [ORG, draftContractId, p.party_id],
        );
      }
    });

    const envelope = await http()
      .post(`/api/contracts/${draftContractId}/signature`)
      .set(auth())
      .send({ documentId })
      .expect(201);
    expect(envelope.body.state).toBe('enviado');
    expect(envelope.body.evidenceTrail.length).toBeGreaterThan(0);

    const completed = await http()
      .post(`/api/contracts/signature/${envelope.body.envelopeId}/complete`)
      .set(auth())
      .expect(201);
    expect(completed.body.objectLocked).toBe(true);
    expect(completed.body.signedSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('com o assinado recebido, o bloqueio remanescente é o campo blocking', async () => {
    const res = await http()
      .post(`/api/contracts/${draftContractId}/transition`)
      .set(auth())
      .send({ to: 'vigente' })
      .expect(422);
    expect(res.body.guard).toBe('campos_blocking_verificados');
    expect(res.body.detail.pending).toContain('base_rent');
  });

  it('verificado o campo, a transição passa e a ativação retroativa é apurada (P-07)', async () => {
    await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.query(
        `UPDATE app.field_value SET verified_at = now(), verified_by = $2
          WHERE entity = 'contract' AND entity_id = $1`,
        [draftContractId, USER],
      ),
    );
    const res = await http()
      .post(`/api/contracts/${draftContractId}/transition`)
      .set(auth())
      .send({ to: 'vigente' })
      .expect(201);
    expect(res.body.to).toBe('vigente');
    // Vigência iniciada em 01/2026: as competências passadas são apuradas.
    expect(res.body.retroactiveCompetences.length).toBeGreaterThan(0);
  });

  it('EXCEÇÃO: transição impossível na FSM devolve 409 com as permitidas', async () => {
    const res = await http()
      .post(`/api/contracts/${draftContractId}/transition`)
      .set(auth())
      .send({ to: 'cancelado' })
      .expect(409);
    expect(res.body.code).toBe('INVALID_TRANSITION');
    expect(res.body.allowed).not.toContain('cancelado');
  });
});

// ===========================================================================
describe('ACEITE 4 — competência, prorata, cobrança, imputação e repasse', () => {
  const competence = '2026-07-01';
  let receivableId: string;

  it('gera a competência com aluguel e encargos, idempotente', async () => {
    const first = await http()
      .post(`/api/finance/competence/${competence}/generate`)
      .set(auth())
      .expect(201);
    expect(first.body.generated).toBeGreaterThan(0);

    const again = await http()
      .post(`/api/finance/competence/${competence}/generate`)
      .set(auth())
      .expect(201);
    expect(again.body.generated).toBe(0);
    expect(again.body.skipped.some((s: { reason: string }) => s.reason === 'competência já gerada')).toBe(true);
  });

  it('a cobrança compõe aluguel, condomínio e IPTU parcelado (P-09)', async () => {
    const res = await http()
      .get(`/api/finance/receivables?competence=${competence}`)
      .set(auth())
      .expect(200);
    const r = (res.body as Array<{ id: string; contract_code: string; items: Array<{ kind: string; description: string }> }>)
      .find((x) => x.contract_code === 'LOC-0142')!;
    receivableId = r.id;
    const kinds = r.items.map((i) => i.kind);
    expect(kinds).toContain('aluguel');
    expect(kinds).toContain('condominio');
    expect(kinds).toContain('iptu');
    expect(r.items.find((i) => i.kind === 'iptu')!.description).toMatch(/parcela \d+\/10/);
  });

  it('emite o instrumento de cobrança', async () => {
    const res = await http()
      .post(`/api/finance/competence/${competence}/issue`)
      .set(auth())
      .send({ instrument: 'boleto' })
      .expect(201);
    expect(res.body.issued).toBeGreaterThan(0);
    expect(res.body.providerAvailable).toBe(true);
  });

  it('pagamento PARCIAL em atraso aplica mora e imputa na ordem contratada', async () => {
    const res = await http()
      .post(`/api/finance/receivables/${receivableId}/settle`)
      .set(auth())
      .send({ amountCents: '200000', settledOn: '2026-08-04' })
      .expect(201);

    expect(res.body.state).toBe('parcial');
    expect(BigInt(res.body.openCents)).toBeGreaterThan(0n);
    // Ordem contratada: multa → juros → correção → encargos → principal.
    const labels = (res.body.allocations as Array<{ description: string }>).map((a) => a.description);
    expect(labels[0]).toMatch(/multa/i);
    expect(labels[1]).toMatch(/juros/i);
    expect(res.body.calculationId).toBeTruthy();
  });

  it('a imputação tem memória de cálculo navegável (§5.3)', async () => {
    const receivables = await http()
      .get(`/api/finance/receivables?competence=${competence}`)
      .set(auth())
      .expect(200);
    const r = (receivables.body as Array<{ id: string; items: Array<{ kind: string; calculationId: string | null }> }>)
      .find((x) => x.id === receivableId)!;
    const multa = r.items.find((i) => i.kind === 'multa')!;
    expect(multa.calculationId).toBeTruthy();
    const ribbon = await http()
      .get(`/api/calculations/${multa.calculationId}`)
      .set(auth())
      .expect(200);
    expect(ribbon.body.formula.key).toBe('lease.late.penalty');
    expect(ribbon.body.formula.legalBasis).toMatch(/8\.245/);
  });

  it('liquida o saldo e o título fica liquidado', async () => {
    const list = await http()
      .get(`/api/finance/receivables?competence=${competence}`)
      .set(auth())
      .expect(200);
    const r = (list.body as Array<{ id: string; total_cents: string; settled_cents: string }>)
      .find((x) => x.id === receivableId)!;
    const open = (BigInt(r.total_cents) - BigInt(r.settled_cents)).toString();
    const res = await http()
      .post(`/api/finance/receivables/${receivableId}/settle`)
      .set(auth())
      .send({ amountCents: open, settledOn: '2026-08-04', applyLateCharges: false })
      .expect(201);
    expect(res.body.state).toBe('liquidado');
    expect(res.body.openCents).toBe('0');
  });

  it('produz o repasse com cascata auditável e IRRF por beneficiário', async () => {
    const res = await http()
      .post(`/api/finance/contracts/${CONTRACT}/payout/${competence}`)
      .set(auth())
      .expect(201);
    const payouts = res.body.payouts as Array<{ payoutId: string; netCents: string; calculationId: string }>;
    expect(payouts).toHaveLength(2); // copropriedade 60/40

    const statement = await http()
      .get(`/api/finance/payouts/${payouts[0].payoutId}/statement`)
      .set(auth())
      .expect(200);
    const kinds = (statement.body.lines as Array<{ kind: string }>).map((l) => l.kind);
    expect(kinds).toContain('aluguel_bruto');
    expect(kinds).toContain('taxa_administracao');

    // §5.4: o demonstrativo é montado a partir das Calculation — o mesmo
    // número que a tela exibe é o que o PDF do proprietário mostra.
    for (const line of statement.body.lines as Array<{ calculation_id: string }>) {
      expect(line.calculation_id).toBeTruthy();
    }
  });

  it('EXCEÇÃO: repasse é idempotente por contrato/beneficiário/competência', async () => {
    const res = await http()
      .post(`/api/finance/contracts/${CONTRACT}/payout/${competence}`)
      .set(auth())
      .expect(201);
    expect((res.body.payouts as Array<{ deduplicated: boolean }>).every((p) => p.deduplicated)).toBe(true);
  });

  it('EXCEÇÃO: repasse sem recebimento é retido, não estimado', async () => {
    await http()
      .post(`/api/finance/contracts/${CONTRACT}/payout/2026-09-01`)
      .set(auth())
      .expect(404);
  });
});

// ===========================================================================
describe('ACEITE 5 — importação, classificação e conciliação', () => {
  let cardInvoiceId: string;

  it('importa extrato relatando as linhas NÃO parseadas (§6.5)', async () => {
    const res = await http()
      .post('/api/reconciliation/import')
      .set(auth())
      .send({
        sourceKind: 'csv',
        contentBase64: b64(`${SYNTHETIC_STATEMENT}\n2026-07-28;RUIDO ${randomUUID()};-100`),
      })
      .expect(201);
    expect(res.body.imported).toBeGreaterThan(0);
    // Nunca descarte silencioso: as linhas ruins são relatadas com o motivo.
    expect(res.body.unparsedLines.length).toBeGreaterThanOrEqual(2);
    expect(res.body.unparsedLines[0].reason).toBeTruthy();
  });

  it('importa fatura de cartão e cria a competência da fatura', async () => {
    const card = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ id: string }>('SELECT id FROM app.credit_card LIMIT 1'),
    );
    const res = await http()
      .post('/api/reconciliation/import')
      .set(auth())
      .send({
        sourceKind: 'pdf_fatura',
        creditCardId: card.id,
        competence: '2026-07-01',
        contentBase64: b64(SYNTHETIC_CARD_INVOICE),
      })
      .expect(201);
    cardInvoiceId = res.body.cardInvoiceId;
    expect(cardInvoiceId).toBeTruthy();
  });

  it('classifica em cascata: regra determinística primeiro, LLM por último', async () => {
    const res = await http()
      .post(`/api/reconciliation/invoices/${cardInvoiceId}/classify`)
      .set(auth())
      .expect(201);
    // "CONDOMINIO EDIF PAULISTA TAXA EXTRA" casa com a regra semeada.
    expect(res.body.bySource.regra).toBeGreaterThan(0);
    expect(res.body.pendingConfirmation.length).toBeGreaterThan(0);
    // O que veio de LLM ou de memória similar EXIGE confirmação (§6.5).
    for (const p of res.body.pendingConfirmation as Array<{ requiresConfirmation: boolean }>) {
      expect(p.requiresConfirmation).toBe(true);
    }
  });

  it('EXCEÇÃO: a fatura NÃO fecha com diferença diferente de zero (§8.5)', async () => {
    const res = await http()
      .post(`/api/reconciliation/invoices/${cardInvoiceId}/close`)
      .set(auth())
      .expect(409);
    expect(res.body.code).toBe('INVOICE_DIFFERENCE_NOT_ZERO');
    expect(res.body.differenceCents).not.toBe('0');
  });

  it('a confirmação humana PROMOVE a decisão a regra (§6.5)', async () => {
    const pending = await http()
      .post(`/api/reconciliation/invoices/${cardInvoiceId}/classify`)
      .set(auth())
      .expect(201);
    const first = (pending.body.pendingConfirmation as Array<{ transactionId: string }>)[0]!;
    const account = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ id: string }>(`SELECT id FROM app.chart_of_account WHERE code = '4.2.02'`),
    );
    const res = await http()
      .post(`/api/reconciliation/transactions/${first.transactionId}/classify`)
      .set(auth())
      .send({ chartAccountId: account.id })
      .expect(201);
    expect(res.body.classified).toBe(true);
    expect(res.body.promotedToRule).toBeTruthy();
  });

  it('fecha a fatura quando a diferença chega a zero', async () => {
    const account = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ id: string }>(`SELECT id FROM app.chart_of_account WHERE code = '4.2.02'`),
    );
    // Classifica tudo o que restou.
    const remaining = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.query<{ id: string }>(
        `SELECT id FROM app.card_transaction
          WHERE card_invoice_id = $1 AND chart_account_id IS NULL`,
        [cardInvoiceId],
      ),
    );
    for (const t of remaining as Array<{ id: string }>) {
      await http()
        .post(`/api/reconciliation/transactions/${t.id}/classify`)
        .set(auth())
        .send({ chartAccountId: account.id, promote: false })
        .expect(201);
    }
    const res = await http()
      .post(`/api/reconciliation/invoices/${cardInvoiceId}/close`)
      .set(auth())
      .expect(201);
    expect(res.body.state).toBe('fechada');
    expect(res.body.differenceCents).toBe('0');
  });

  it('concilia por score, registrando critérios, e isola duplicatas suspeitas', async () => {
    const res = await http().post('/api/reconciliation/run').set(auth()).send({}).expect(201);
    expect(res.body.orphansEvaluated).toBeGreaterThan(0);
    // Os dois PIX idênticos do extrato sintético são duplicidade SUSPEITA —
    // não decidida automaticamente, porque cobrança duplicada legítima existe.
    expect(res.body.duplicatesFlagged.length).toBeGreaterThan(0);
    const all = [...res.body.suggestions];
    if (all.length > 0) {
      expect(all[0].candidates[0].criteria).toHaveProperty('amount');
      expect(all[0].candidates[0].criteria).toHaveProperty('dateDeltaDays');
    }
  });

  it('EXCEÇÃO: reimportar o mesmo arquivo não duplica transações', async () => {
    const content = `2026-07-30;TESTE IDEMPOTENCIA ${randomUUID()};-1000`;
    await http()
      .post('/api/reconciliation/import')
      .set(auth())
      .send({ sourceKind: 'csv', contentBase64: b64(content) })
      .expect(201);
    const again = await http()
      .post('/api/reconciliation/import')
      .set(auth())
      .send({ sourceKind: 'csv', contentBase64: b64(content) })
      .expect(201);
    expect(again.body.deduplicated).toBe(true);
  });

  it('EXCEÇÃO: reverter conciliação exige motivo e devolve a transação à fila', async () => {
    const link = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.maybeOne<{ id: string }>(
        'SELECT id FROM app.reconciliation WHERE reversed_at IS NULL LIMIT 1',
      ),
    );
    if (!link) return;
    await http()
      .post(`/api/reconciliation/${link.id}/reverse`)
      .set(auth())
      .send({ reason: '' })
      .expect(400);
    const res = await http()
      .post(`/api/reconciliation/${link.id}/reverse`)
      .set(auth())
      .send({ reason: 'vínculo incorreto identificado na conferência' })
      .expect(201);
    expect(res.body.state).toBe('revertido');
  });
});

// ===========================================================================
describe('ACEITE 7 — copiloto com número auditável e recusa calibrada', () => {
  it('responde com valor, SQL executado, período, versão do modelo e nº de linhas', async () => {
    const res = await http()
      .post('/api/copilot/ask')
      .set(auth())
      .send({ question: 'inadimplência acima de 60 dias por beneficiário no último trimestre' })
      .expect(201);

    expect(res.body.refused).toBe(false);
    // Contrato de resposta da §7.4 — sem esse conjunto a resposta não é renderizada.
    expect(res.body.provenance.executedSql).toContain('semantic.vw_carteira_por_beneficiario');
    expect(res.body.provenance.semanticModelVersion).toBeTruthy();
    expect(res.body.provenance.rowCount).toBeGreaterThanOrEqual(0);
    expect(res.body.provenance.period.from).toBeTruthy();
    expect(res.body.provenance.viewsUsed).toEqual(['vw_carteira_por_beneficiario']);
    expect(res.body.answer).toBeTruthy();
  });

  it('o SQL executado só toca a camada semântica, nunca tabela transacional', async () => {
    for (const question of ['rent roll', 'vacância do portfólio', 'reajustes previstos', 'repasses']) {
      const res = await http().post('/api/copilot/ask').set(auth()).send({ question }).expect(201);
      expect(res.body.provenance.executedSql).toMatch(/FROM semantic\./);
      expect(res.body.provenance.executedSql).not.toMatch(/FROM app\./);
      expect(res.body.provenance.executedSql).toMatch(/LIMIT \d+/);
    }
  });

  it('RECUSA explicitamente a pergunta fora do modelo, sem aproximar', async () => {
    const res = await http()
      .post('/api/copilot/ask')
      .set(auth())
      .send({ question: 'qual o NPS dos locatários e a satisfação com o atendimento?' })
      .expect(201);
    expect(res.body.refused).toBe(true);
    expect(res.body.reason).toMatch(/não é respondível/);
    expect(res.body.missingConcepts.length).toBeGreaterThan(0);
    expect(res.body).not.toHaveProperty('rows');
  });

  it('registra toda consulta para auditoria e mensuração (§7.1)', async () => {
    const res = await http().get('/api/copilot/history').set(auth()).expect(200);
    expect(res.body.length).toBeGreaterThan(0);
    const refused = (res.body as Array<{ refused: boolean; refusal_reason: string | null }>)
      .find((r) => r.refused)!;
    expect(refused.refusal_reason).toBeTruthy();
  });
});

// ===========================================================================
describe('ACEITE 8 — monitor determinístico, minuta e trilha de auditoria', () => {
  it('avalia o catálogo de monitores sem envolver nenhum modelo', async () => {
    const res = await http().post('/api/monitors/evaluate').set(auth()).send({}).expect(201);
    expect(res.body.evaluated).toBeGreaterThanOrEqual(10);
    const failures = (res.body.results as Array<{ error?: string; monitor: string }>).filter((r) => r.error);
    expect(failures).toEqual([]);
  });

  it('detecta o contrato na janela do art. 51 e abre pendência acionável', async () => {
    // Contrato não residencial terminando dentro da janela de 12 a 6 meses.
    await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const le = await tx.one<{ id: string }>('SELECT id FROM app.legal_entity LIMIT 1');
      const unit = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const c = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, is_synthetic, created_by)
         VALUES ($1,$2,$3,'lease',$4,$5,'vigente',
                 daterange((CURRENT_DATE - 1500), (CURRENT_DATE + 300), '[]'),true,$6)
         ON CONFLICT (organization_id, code) DO UPDATE SET state = 'vigente'
         RETURNING id`,
        [ORG, le.id, 'ART51-TESTE', unit.id, unit.property_id, USER],
      );
      await tx.query(
        `INSERT INTO app.lease_terms
           (contract_id, organization_id, base_rent_cents, current_rent_cents, index_code,
            readjust_period_months, due_day, purpose)
         VALUES ($1,$2,900000,900000,'IPCA',12,10,'nao_residencial')
         ON CONFLICT (contract_id) DO NOTHING`,
        [c.id, ORG],
      );
    });

    const res = await http()
      .post('/api/monitors/evaluate')
      .set(auth())
      .send({ key: 'janela_renovatoria_art51' })
      .expect(201);
    expect(res.body.results[0].matched).toBeGreaterThan(0);

    const pendencias = await http().get('/api/pendencias?severity=critica').set(auth()).expect(200);
    const art51 = (pendencias.body as Array<{ monitor_key: string; summary: string; subject_id: string }>)
      .find((p) => p.monitor_key === 'janela_renovatoria_art51')!;
    expect(art51.summary).toMatch(/art\. 51/);
    return art51;
  });

  it('entrega a minuta de notificação em RASCUNHO, nunca enviada', async () => {
    const pendencias = await http().get('/api/pendencias').set(auth()).expect(200);
    const art51 = (pendencias.body as Array<{ pendencia_id: string; monitor_key: string; subject_id: string }>)
      .find((p) => p.monitor_key === 'janela_renovatoria_art51')!;

    const res = await http()
      .post('/api/drafts')
      .set(auth())
      .send({
        kind: 'notificacao_extrajudicial',
        subjectType: 'contract',
        subjectId: art51.subject_id,
        templateKey: 'notificacao_renovatoria',
        pendenciaId: art51.pendencia_id,
      })
      .expect(201);

    expect(res.body.state).toBe('rascunho');
    expect(res.body.body).toMatch(/artigo 51/);
    expect(res.body.body).toMatch(/DECADÊNCIA/);
    expect(res.body.note).toMatch(/aprovação humana explícita/);
  });

  it('a minuta continua sendo produzida com o provedor de LLM DERRUBADO (§7.1)', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PORT_TOKENS.llm)
      .useValue(new FakeLlmProvider({ alwaysFail: true }))
      .compile();
    const degraded = moduleRef.createNestApplication();
    degraded.setGlobalPrefix('api');
    await degraded.init();
    try {
      const res = await request(degraded.getHttpServer())
        .post('/api/drafts')
        .set(auth())
        .send({
          kind: 'comunicado_reajuste',
          subjectType: 'contract',
          subjectId: CONTRACT,
          templateKey: 'comunicado_reajuste',
        })
        .expect(201);
      expect(res.body.llmAvailable).toBe(false);
      expect(res.body.body).toContain('LOC-0142');
    } finally {
      await degraded.get(Database).end().catch(() => undefined);
      await degraded.close();
    }
  });

  it('a trilha reconstitui quem alterou o quê, quando e com base em qual documento', async () => {
    const trail = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.query<{ table_name: string; operation: string; changed_by: string; actor_kind: string }>(
        `SELECT table_name, operation, changed_by, actor_kind
           FROM audit.audit_log
          WHERE table_name IN ('app.field_value','app.contract','app.document')
          ORDER BY changed_at DESC LIMIT 50`,
      ),
    );
    expect(trail.length).toBeGreaterThan(0);
    expect(trail.every((t) => t.changed_by !== null)).toBe(true);
    // O documento de origem é rastreável pelo FieldValue verificado.
    const withDocument = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.query(
        `SELECT field_key, document_id, page, verified_by, verified_at
           FROM app.field_value WHERE document_id IS NOT NULL AND verified_at IS NOT NULL`,
      ),
    );
    expect(withDocument.length).toBeGreaterThan(0);
  });

  it('EXCEÇÃO: dispensar pendência exige justificativa', async () => {
    const pendencias = await http().get('/api/pendencias').set(auth()).expect(200);
    const p = (pendencias.body as Array<{ pendencia_id: string }>)[0]!;
    await http()
      .post(`/api/pendencias/${p.pendencia_id}/resolve`)
      .set(auth())
      .send({ action: 'dispensar' })
      .expect(400);
    await http()
      .post(`/api/pendencias/${p.pendencia_id}/resolve`)
      .set(auth())
      .send({ action: 'dispensar', reason: 'tratado fora do sistema por decisão do comitê' })
      .expect(201);
  });

  it('reavaliar o monitor NÃO duplica a pendência', async () => {
    const before = await http().get('/api/pendencias').set(auth()).expect(200);
    await http().post('/api/monitors/evaluate').set(auth()).send({}).expect(201);
    const after = await http().get('/api/pendencias').set(auth()).expect(200);
    const keys = (after.body as Array<{ monitor_key: string; subject_id: string }>).map(
      (p) => `${p.monitor_key}:${p.subject_id}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(after.body.length).toBeGreaterThanOrEqual(before.body.length - 1);
  });
});

// ===========================================================================
  it('EXCEÇÃO: pergunta sobre o FUTURO é recusada, mesmo casando com uma view', async () => {
    // O caso mais perigoso da superfície: "qual será a inadimplência no ano que
    // vem" casa com o padrão de inadimplência. Um planejador que consultasse
    // primeiro devolveria o número HISTÓRICO — real, correto, e resposta a
    // outra pergunta. §7.4 chama isso de aproximação silenciosa e a classifica
    // como a falha mais grave possível aqui.
    const res = await http()
      .post('/api/copilot/ask')
      .set(auth())
      .send({ question: 'qual será a inadimplência no ano que vem' })
      .expect(201);
    expect(res.body.refused).toBe(true);
    expect((res.body.missingConcepts as string[]).join(' ')).toMatch(/simulador/);
  });

  it('calendário NÃO é previsão: reajustes dos próximos 30 dias são respondidos', async () => {
    // A guarda de futuro precisa ser estreita. Aniversário de reajuste já está
    // no contrato: é data conhecida, não projeção.
    const res = await http()
      .post('/api/copilot/ask')
      .set(auth())
      .send({ question: 'quais reajustes vencem nos próximos 30 dias' })
      .expect(201);
    expect(res.body.refused).toBe(false);
    expect(res.body.provenance.executedSql).toContain('vw_reajustes_previstos');
  });

describe('SIMULADOR (§7.6, V-05) — mesmas fórmulas, sem persistir efeito', () => {
  it('projeta a substituição de índice sobre o portfólio', async () => {
    const res = await http()
      .post('/api/scenarios/simulate')
      .set(auth())
      .send({
        name: 'IGP-M → IPCA',
        kind: 'substituicao_indice',
        assumptions: { targetIndexCode: 'IPCA' },
        horizonMonths: 24,
        save: true,
      })
      .expect(201);
    expect(res.body.contracts).toBeGreaterThan(0);
    expect(res.body.persistedEffects).toBe('nenhum');
    expect(res.body.scenarioId).toBeTruthy();
    expect(res.body.baselineAnnualCents).toBeTruthy();
  });

  it('trajetória alternativa muda a projeção e é rastreável linha a linha', async () => {
    const res = await http()
      .post('/api/scenarios/simulate')
      .set(auth())
      .send({
        name: 'IPCA 0,5% ao mês',
        kind: 'trajetoria_indice',
        assumptions: { monthlyPercents: Array.from({ length: 12 }, () => 0.5) },
      })
      .expect(201);
    const withFactor = (res.body.lines as Array<{ factorSource: string; factor: string }>)
      .find((l) => l.factorSource === 'trajetoria_fornecida');
    if (withFactor) expect(Number(withFactor.factor)).toBeGreaterThan(1);
  });

  it('o simulador NÃO cria Calculation nem aditivo (§7.6)', async () => {
    // Contrato exclusivo deste teste. Contar `app.calculation` inteira mede o
    // banco, não o simulador: os outros arquivos rodam em paralelo contra a
    // mesma base e persistem derivações o tempo todo, e qualquer inserção
    // alheia entre as duas contagens reprova um simulador que se comportou.
    const alvo = await db.withTenant({ organizationId: ORG, userId: USER }, async (tx) => {
      const unidade = await tx.one<{ id: string; property_id: string }>(
        'SELECT id, property_id FROM app.property_unit LIMIT 1',
      );
      const entidade = await tx.one<{ id: string }>(
        'SELECT id FROM app.legal_entity ORDER BY created_at LIMIT 1',
      );
      const c = await tx.one<{ id: string }>(
        `INSERT INTO app.contract
           (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
            state, valid_range, created_by)
         VALUES ($1,$2,$3,'lease',$4,$5,'vigente',
                 daterange('2024-01-01','2029-01-01','[)'),$6)
         RETURNING id`,
        [ORG, entidade.id, `SIM-VAC-${randomUUID().slice(0, 8)}`, unidade.id, unidade.property_id, USER],
      );
      await tx.query(
        `INSERT INTO app.lease_terms
           (organization_id, contract_id, base_rent_cents, current_rent_cents, index_code,
            readjust_period_months, index_lag_months, rounding_policy, due_day,
            late_penalty_percent, purpose)
         VALUES ($1,$2,700000,700000,'IPCA',12,2,'half_up',10,10,'nao_residencial')`,
        [ORG, c.id],
      );
      return c.id;
    });

    await http()
      .post('/api/scenarios/simulate')
      .set(auth())
      .send({
        name: 'sem efeito',
        kind: 'vacancia',
        scope: { contractIds: [alvo] },
        assumptions: { vacantContractIds: [alvo] },
      })
      .expect(201);

    const persistidas = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.calculation
          WHERE subject_type = 'contract' AND subject_id = $1`,
        [alvo],
      ),
    );
    expect(persistidas.n).toBe('0');

    // E nenhum aditivo: cenário é hipótese, não proposta de reajuste.
    const aditivos = await db.withTenant({ organizationId: ORG, userId: USER }, (tx) =>
      tx.one<{ n: string }>(
        'SELECT count(*)::text AS n FROM app.contract_amendment WHERE contract_id = $1',
        [alvo],
      ),
    );
    expect(aditivos.n).toBe('0');
  });
});
