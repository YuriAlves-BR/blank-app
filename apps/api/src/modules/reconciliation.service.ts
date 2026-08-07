import { createHash } from 'node:crypto';
import {
  type ClassificationMemoryEntry,
  type ClassificationRule,
  Decimal,
  Money,
  type ReconciliationPolicy,
  classifyDeterministic,
  cleanDescriptor,
  competenceOf,
  detectDuplicates,
  promoteToRule,
  rankMatches,
} from '@imob/core';
import { Database, type Tx } from '@imob/db';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { type ILLMProvider, type IStatementParser, PORT_TOKENS } from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Importação, classificação e conciliação (§6.5, V-06) — Aceite 5.
 *
 * Três regras estruturam este módulo:
 *   · Linha não parseada é RELATADA, nunca descartada em silêncio.
 *   · A classificação é uma cascata: regra do usuário > memória > LLM, e a
 *     confirmação humana PROMOVE a decisão a regra — o trabalho decresce
 *     monotonicamente a cada ciclo.
 *   · Todo vínculo automático grava score e critérios acionados, e é reversível
 *     em um clique, com a reversão auditada.
 */
@Injectable()
export class ReconciliationService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.statement) private readonly parser: IStatementParser,
    @Inject(PORT_TOKENS.llm) private readonly llm: ILLMProvider,
  ) {}

  /** Importa extrato bancário ou fatura, relatando as linhas não parseadas. */
  async importStatement(
    req: RequestWithTenant,
    body: {
      sourceKind: 'ofx' | 'csv' | 'cnab240' | 'cnab400' | 'pdf_fatura' | 'open_finance';
      contentBase64: string;
      bankAccountId?: string;
      creditCardId?: string;
      competence?: string;
      invoiceTotalCents?: string;
    },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    const content = Buffer.from(body.contentBase64, 'base64');
    const fileSha = createHash('sha256').update(content).digest();

    return this.db.withTenant(tenant, async (tx) => {
      const duplicate = await tx.maybeOne<{ id: string; parsed_count: number }>(
        'SELECT id, parsed_count FROM app.import_batch WHERE file_sha256 = $1',
        [fileSha],
      );
      if (duplicate) {
        return { importBatchId: duplicate.id, deduplicated: true, imported: 0,
                 note: 'arquivo já importado; reimportação não duplica (§4.6)' };
      }

      const parsed = await this.parser.parse(content, body.sourceKind);
      const batch = await tx.one<{ id: string }>(
        `INSERT INTO app.import_batch
           (organization_id, source_kind, detected_format, bank_account_id, credit_card_id,
            file_sha256, line_count, parsed_count, unparsed, state, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'parseado',$10)
         RETURNING id`,
        [
          tenant.organizationId, body.sourceKind, parsed.detectedFormat,
          body.bankAccountId ?? null, body.creditCardId ?? null, fileSha,
          parsed.transactions.length + parsed.unparsedLines.length,
          parsed.transactions.length, JSON.stringify(parsed.unparsedLines),
          tenant.userId ?? null,
        ],
      );

      let invoiceId: string | null = null;
      if (body.creditCardId) {
        const competence = competenceOf(body.competence ?? new Date().toISOString().slice(0, 10));
        const card = await tx.maybeOne<{ closing_day: number; due_day: number }>(
          'SELECT closing_day, due_day FROM app.credit_card WHERE id = $1',
          [body.creditCardId],
        );
        if (!card) throw new NotFoundException('cartão não encontrado');
        const total =
          body.invoiceTotalCents ??
          Money.sum(parsed.transactions.map((t) => Money.fromCents(t.amountCents))).toString();
        const invoice = await tx.one<{ id: string }>(
          `INSERT INTO app.card_invoice
             (organization_id, credit_card_id, competence, closing_date, due_date,
              total_cents, state, created_by)
           VALUES ($1,$2,$3,
                   ($3::date + ($4 - 1) * interval '1 day')::date,
                   ($3::date + ($5 - 1) * interval '1 day')::date,
                   $6,'em_classificacao',$7)
           ON CONFLICT (credit_card_id, competence) DO UPDATE SET total_cents = EXCLUDED.total_cents
           RETURNING id`,
          [
            tenant.organizationId, body.creditCardId, competence, card.closing_day,
            card.due_day, total, tenant.userId ?? null,
          ],
        );
        invoiceId = invoice.id;
      }

      let imported = 0;
      for (const t of parsed.transactions) {
        const clean = cleanDescriptor(t.descriptor);
        const dedup = createHash('sha256')
          .update(`${t.date}|${t.amountCents}|${clean}|${body.bankAccountId ?? body.creditCardId}`)
          .digest();

        if (invoiceId) {
          await tx.query(
            `INSERT INTO app.card_transaction
               (organization_id, card_invoice_id, posted_on, descriptor_raw, descriptor_clean,
                amount_cents, dedup_hash, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (card_invoice_id, dedup_hash) DO NOTHING`,
            [
              tenant.organizationId, invoiceId, t.date, t.descriptor, clean,
              t.amountCents, dedup, tenant.userId ?? null,
            ],
          );
        } else {
          await tx.query(
            `INSERT INTO app.imported_transaction
               (organization_id, import_batch_id, bank_account_id, posted_on, descriptor_raw,
                descriptor_clean, amount_cents, external_id, dedup_hash, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (organization_id, dedup_hash) DO NOTHING`,
            [
              tenant.organizationId, batch.id, body.bankAccountId ?? null, t.date,
              t.descriptor, clean, t.amountCents, t.externalId ?? null, dedup,
              tenant.userId ?? null,
            ],
          );
        }
        imported++;
      }

      await tx.query(`UPDATE app.import_batch SET state = 'importado' WHERE id = $1`, [batch.id]);

      return {
        importBatchId: batch.id,
        cardInvoiceId: invoiceId,
        deduplicated: false,
        imported,
        // §6.5: relatório de linhas não parseadas — nunca descarte silencioso.
        unparsedLines: parsed.unparsedLines,
        detectedFormat: parsed.detectedFormat,
      };
    });
  }

  /** Classificação em cascata das transações de uma fatura (§6.5). */
  async classifyInvoice(req: RequestWithTenant, invoiceId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const [rules, memory, transactions] = await Promise.all([
        tx.query<{
          id: string; precedence: number; matcher: ClassificationRule['matcher']; pattern: string;
          chart_account_id: string; cost_center_id: string | null;
          supplier_party_id: string | null; property_id: string | null;
        }>(
          `SELECT id, precedence, matcher, pattern, chart_account_id, cost_center_id,
                  supplier_party_id, property_id
             FROM app.classification_rule WHERE deleted_at IS NULL ORDER BY precedence`,
        ),
        tx.query<{ descriptor_clean: string; chart_account_id: string; cost_center_id: string | null; supplier_party_id: string | null; occurrences: number }>(
          'SELECT descriptor_clean, chart_account_id, cost_center_id, supplier_party_id, occurrences FROM app.classification_memory',
        ),
        tx.query<{ id: string; descriptor_raw: string; descriptor_clean: string; amount_cents: string }>(
          `SELECT id, descriptor_raw, descriptor_clean, amount_cents::text
             FROM app.card_transaction
            WHERE card_invoice_id = $1 AND chart_account_id IS NULL`,
          [invoiceId],
        ),
      ]);

      const ruleList: ClassificationRule[] = rules.map((r) => ({
        id: r.id, precedence: r.precedence, matcher: r.matcher, pattern: r.pattern,
        chartAccountId: r.chart_account_id, costCenterId: r.cost_center_id,
        supplierPartyId: r.supplier_party_id, propertyId: r.property_id,
      }));
      const memoryList: ClassificationMemoryEntry[] = memory.map((m) => ({
        descriptorClean: m.descriptor_clean, chartAccountId: m.chart_account_id,
        costCenterId: m.cost_center_id, supplierPartyId: m.supplier_party_id,
        occurrences: m.occurrences,
      }));

      const llmCaps = await this.llm.capabilities();
      const summary = { regra: 0, memoria: 0, llm: 0, pendente: 0 };
      const pending: unknown[] = [];

      for (const t of transactions) {
        const outcome = classifyDeterministic(t.descriptor_raw, ruleList, memoryList);

        if (outcome && !outcome.requiresConfirmation) {
          await tx.query(
            `UPDATE app.card_transaction
                SET chart_account_id = $2, supplier_party_id = $3,
                    classification_source = $4, classification_confidence = $5,
                    classified_at = now()
              WHERE id = $1`,
            [t.id, outcome.chartAccountId, outcome.supplierPartyId, outcome.source, outcome.confidence],
          );
          if (outcome.source === 'regra') {
            await tx.query(
              `UPDATE app.classification_rule SET hit_count = hit_count + 1 WHERE id = $1`,
              [(outcome.evidence as { ruleId: string }).ruleId],
            );
          }
          summary[outcome.source as 'regra' | 'memoria']++;
          continue;
        }

        // 3ª etapa: LLM, ÚLTIMO recurso, e SEMPRE com confirmação (§6.5).
        // Sem provedor, a transação simplesmente fica pendente — a fatura não
        // fecha, mas nada é classificado por adivinhação.
        if (llmCaps.available) summary.llm++;
        else summary.pendente++;

        pending.push({
          transactionId: t.id,
          descriptor: t.descriptor_raw,
          amountCents: t.amount_cents,
          suggestion: outcome
            ? {
                source: outcome.source,
                chartAccountId: outcome.chartAccountId,
                confidence: outcome.confidence,
                evidence: outcome.evidence,
              }
            : null,
          requiresConfirmation: true,
        });
      }

      return {
        invoiceId,
        classified: summary.regra + summary.memoria,
        bySource: summary,
        pendingConfirmation: pending,
        llmAvailable: llmCaps.available,
      };
    });
  }

  /**
   * Confirmação humana de uma classificação. PROMOVE a decisão a regra e
   * reforça a memória — é o que faz a cascata melhorar a cada ciclo (§6.5).
   */
  async confirmClassification(
    req: RequestWithTenant,
    transactionId: string,
    body: { chartAccountId: string; costCenterId?: string; supplierPartyId?: string; promote?: boolean },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const t = await tx.maybeOne<{ id: string; descriptor_raw: string; descriptor_clean: string }>(
        'SELECT id, descriptor_raw, descriptor_clean FROM app.card_transaction WHERE id = $1',
        [transactionId],
      );
      if (!t) throw new NotFoundException(`transação ${transactionId} não encontrada`);

      await tx.query(
        `UPDATE app.card_transaction
            SET chart_account_id = $2, cost_center_id = NULLIF($3,'')::uuid,
                supplier_party_id = NULLIF($4,'')::uuid,
                classification_source = 'manual', classification_confidence = 1,
                classified_by = $5, classified_at = now()
          WHERE id = $1`,
        [
          transactionId, body.chartAccountId, body.costCenterId ?? '',
          body.supplierPartyId ?? '', tenant.userId ?? null,
        ],
      );

      await tx.query(
        `INSERT INTO app.classification_memory
           (organization_id, descriptor_clean, chart_account_id, cost_center_id, supplier_party_id)
         VALUES ($1,$2,$3,NULLIF($4,'')::uuid,NULLIF($5,'')::uuid)
         ON CONFLICT (organization_id, descriptor_clean, chart_account_id) DO UPDATE
           SET occurrences = app.classification_memory.occurrences + 1, last_used_at = now()`,
        [
          tenant.organizationId, t.descriptor_clean, body.chartAccountId,
          body.costCenterId ?? '', body.supplierPartyId ?? '',
        ],
      );

      let promoted = null;
      if (body.promote !== false) {
        const rule = promoteToRule(t.descriptor_raw, {
          chartAccountId: body.chartAccountId,
          costCenterId: body.costCenterId ?? null,
          supplierPartyId: body.supplierPartyId ?? null,
        });
        if (rule) {
          promoted = await tx.maybeOne(
            `INSERT INTO app.classification_rule
               (organization_id, precedence, matcher, pattern, chart_account_id,
                cost_center_id, supplier_party_id, origin, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'promovida',$8)
             ON CONFLICT (organization_id, matcher, pattern) DO NOTHING
             RETURNING id, pattern`,
            [
              tenant.organizationId, rule.precedence, rule.matcher, rule.pattern,
              rule.chartAccountId, rule.costCenterId, rule.supplierPartyId, tenant.userId ?? null,
            ],
          );
        }
      }

      return {
        transactionId,
        classified: true,
        promotedToRule: promoted,
        note: promoted
          ? 'Decisão promovida a regra: o mesmo descritor não voltará à fila.'
          : 'Memória reforçada.',
      };
    });
  }

  /** Fechamento de fatura (§6.5): só fecha com diferença ZERO. */
  async closeInvoice(req: RequestWithTenant, invoiceId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const status = await tx.maybeOne<{
        total_cents: string; classificado_cents: string; diferenca_cents: string;
        nao_classificadas: string; state: string;
      }>(
        `SELECT total_cents::text, classificado_cents::text, diferenca_cents::text,
                nao_classificadas::text, state
           FROM semantic.vw_fatura_cartao WHERE card_invoice_id = $1`,
        [invoiceId],
      );
      if (!status) throw new NotFoundException(`fatura ${invoiceId} não encontrada`);

      if (status.diferenca_cents !== '0') {
        throw new ConflictException({
          code: 'INVOICE_DIFFERENCE_NOT_ZERO',
          totalCents: status.total_cents,
          classifiedCents: status.classificado_cents,
          differenceCents: status.diferenca_cents,
          unclassified: Number(status.nao_classificadas),
          message:
            'A fatura só fecha com diferença zero (§8.5). Classifique as transações restantes.',
        });
      }

      await tx.query(
        `UPDATE app.card_invoice
            SET state = 'fechada', classified_cents = $2, closed_at = now(), closed_by = $3
          WHERE id = $1`,
        [invoiceId, status.classificado_cents, tenant.userId ?? null],
      );
      return { invoiceId, state: 'fechada', differenceCents: '0' };
    });
  }

  /**
   * Motor de conciliação (§6.5). Sugere e vincula automaticamente acima do
   * limiar, registrando SCORE e CRITÉRIOS — e nada disso é irreversível.
   */
  async reconcile(req: RequestWithTenant, options: { autoLink?: boolean } = {}): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const policyRow = await tx.one<{
        amount_tolerance_cents: string; amount_tolerance_pct: string;
        date_window_before_days: number; date_window_after_days: number;
        weight_amount: string; weight_date: string; weight_descriptor: string;
        weight_recurrence: string; auto_link_threshold: string; suggest_threshold: string;
        duplicate_window_days: number; duplicate_descriptor_similarity: string;
      }>(
        `SELECT * FROM app.reconciliation_policy
          WHERE valid_range @> CURRENT_DATE ORDER BY organization_id NULLS LAST LIMIT 1`,
      );
      const policy: ReconciliationPolicy = {
        amountToleranceCents: BigInt(policyRow.amount_tolerance_cents),
        amountTolerancePct: new Decimal(policyRow.amount_tolerance_pct),
        dateWindowBeforeDays: policyRow.date_window_before_days,
        dateWindowAfterDays: policyRow.date_window_after_days,
        weightAmount: new Decimal(policyRow.weight_amount),
        weightDate: new Decimal(policyRow.weight_date),
        weightDescriptor: new Decimal(policyRow.weight_descriptor),
        weightRecurrence: new Decimal(policyRow.weight_recurrence),
        autoLinkThreshold: new Decimal(policyRow.auto_link_threshold),
        suggestThreshold: new Decimal(policyRow.suggest_threshold),
        duplicateWindowDays: policyRow.duplicate_window_days,
        duplicateDescriptorSimilarity: new Decimal(policyRow.duplicate_descriptor_similarity),
      };

      const orphans = await tx.query<{
        id: string; posted_on: string; amount_cents: string; descriptor_clean: string;
      }>(
        `SELECT id, to_char(posted_on,'YYYY-MM-DD') AS posted_on, amount_cents::text, descriptor_clean
           FROM app.imported_transaction WHERE state = 'orfao' ORDER BY posted_on`,
      );

      const expected = await tx.query<{
        id: string; kind: string; due_date: string; open_cents: string;
        counterpart_name: string; recurrence: string;
      }>(
        `SELECT r.id, 'receivable' AS kind, to_char(r.due_date,'YYYY-MM-DD') AS due_date,
                (r.total_cents - r.settled_cents)::text AS open_cents,
                p.legal_name AS counterpart_name,
                (SELECT count(*) FROM app.settlement s WHERE s.receivable_id IN (
                   SELECT r2.id FROM app.receivable r2 WHERE r2.payer_party_id = r.payer_party_id))::text
                  AS recurrence
           FROM app.receivable r JOIN app.party p ON p.id = r.payer_party_id
          WHERE r.deleted_at IS NULL AND r.state IN ('emitido','parcial')
            AND r.total_cents > r.settled_cents
          UNION ALL
         SELECT pa.id, 'payable', to_char(pa.due_date,'YYYY-MM-DD'),
                (pa.total_cents - pa.paid_cents)::text,
                COALESCE(sp.legal_name, pa.description), '0'
           FROM app.payable pa LEFT JOIN app.party sp ON sp.id = pa.supplier_party_id
          WHERE pa.deleted_at IS NULL AND pa.state IN ('previsto','aprovado')`,
      );

      const duplicates = detectDuplicates(
        orphans.map((o) => ({
          id: o.id, postedOn: o.posted_on,
          amountCents: Money.fromCents(o.amount_cents), descriptorClean: o.descriptor_clean,
        })),
        policy,
      );
      for (const dup of duplicates) {
        await tx.query(
          `UPDATE app.imported_transaction SET state = 'duplicado_suspeito' WHERE id = ANY($1::uuid[])`,
          [[dup.a, dup.b]],
        );
      }
      const flagged = new Set(duplicates.flatMap((d: { a: string; b: string }) => [d.a, d.b]));

      const suggestions: unknown[] = [];
      let linked = 0;

      for (const o of orphans) {
        if (flagged.has(o.id)) continue;
        const ranked = rankMatches(
          {
            id: o.id, postedOn: o.posted_on,
            amountCents: Money.fromCents(o.amount_cents), descriptorClean: o.descriptor_clean,
          },
          expected.map((e) => ({
            id: e.id, kind: e.kind as 'receivable' | 'payable', dueDate: e.due_date,
            openCents: Money.fromCents(e.open_cents), counterpartName: e.counterpart_name,
            recurrenceCount: Number(e.recurrence),
          })),
          policy,
        );
        if (ranked.length === 0) continue;
        const best = ranked[0]!;
        const side = expected.find((e) => e.id === best.expectedId)!;

        if (best.decision === 'auto' && options.autoLink !== false) {
          await tx.query(
            `INSERT INTO app.reconciliation
               (organization_id, imported_transaction_id, receivable_id, payable_id,
                amount_cents, state, method, score, criteria, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,'score',$7,$8::jsonb,$9)`,
            [
              tenant.organizationId, o.id,
              side.kind === 'receivable' ? side.id : null,
              side.kind === 'payable' ? side.id : null,
              o.amount_cents, best.state, best.score.toFixed(4),
              JSON.stringify(best.criteria), tenant.userId ?? null,
            ],
          );
          await tx.query('UPDATE app.imported_transaction SET state = $2 WHERE id = $1', [
            o.id, best.state,
          ]);
          linked++;
        } else {
          suggestions.push({
            importedTransactionId: o.id,
            descriptor: o.descriptor_clean,
            amountCents: o.amount_cents,
            candidates: ranked.slice(0, 3).map((m: (typeof ranked)[number]) => ({
              expectedId: m.expectedId,
              score: m.score.toFixed(4),
              criteria: m.criteria,
              decision: m.decision,
            })),
          });
        }
      }

      return {
        orphansEvaluated: orphans.length,
        autoLinked: linked,
        suggestions,
        duplicatesFlagged: duplicates,
        policy: {
          autoLinkThreshold: policy.autoLinkThreshold.toFixed(4),
          suggestThreshold: policy.suggestThreshold.toFixed(4),
          dateWindow: `−${policy.dateWindowBeforeDays}/+${policy.dateWindowAfterDays} dias`,
          duplicateWindowDays: policy.duplicateWindowDays,
        },
      };
    });
  }

  /** Reversão em um clique, auditada (§4.6). */
  async reverse(req: RequestWithTenant, reconciliationId: string, reason: string): Promise<unknown> {
    const tenant = requireTenant(req);
    if (!reason?.trim()) throw new BadRequestException('reversão exige motivo registrado');
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.maybeOne<{ imported_transaction_id: string }>(
        `UPDATE app.reconciliation
            SET state = 'revertido', reversed_at = now(), reversed_by = $2, reversal_reason = $3
          WHERE id = $1 AND reversed_at IS NULL
          RETURNING imported_transaction_id`,
        [reconciliationId, tenant.userId ?? null, reason],
      );
      if (!row) throw new NotFoundException('conciliação não encontrada ou já revertida');
      await tx.query(`UPDATE app.imported_transaction SET state = 'orfao' WHERE id = $1`, [
        row.imported_transaction_id,
      ]);
      return { reconciliationId, state: 'revertido', reason };
    });
  }

  async status(req: RequestWithTenant, competence?: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const [byState, invoices] = await Promise.all([
        tx.query(
          `SELECT * FROM semantic.vw_conciliacao_status
            WHERE ($1::date IS NULL OR competence = $1::date) ORDER BY competence DESC, state`,
          [competence ? competenceOf(competence) : null],
        ),
        tx.query('SELECT * FROM semantic.vw_fatura_cartao ORDER BY competence DESC'),
      ]);
      return { byState, cardInvoices: invoices };
    });
  }
}

@Controller('reconciliation')
export class ReconciliationController {
  constructor(@Inject(ReconciliationService) private readonly service: ReconciliationService) {}

  @Post('import')
  import(@Req() req: RequestWithTenant, @Body() body: never): Promise<unknown> {
    return this.service.importStatement(req, body);
  }

  @Post('invoices/:id/classify')
  classify(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.classifyInvoice(req, id);
  }

  @Post('transactions/:id/classify')
  confirm(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { chartAccountId: string; costCenterId?: string; supplierPartyId?: string; promote?: boolean },
  ): Promise<unknown> {
    return this.service.confirmClassification(req, id, body);
  }

  @Post('invoices/:id/close')
  close(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.closeInvoice(req, id);
  }

  @Post('run')
  run(@Req() req: RequestWithTenant, @Body() body: { autoLink?: boolean } = {}): Promise<unknown> {
    return this.service.reconcile(req, body);
  }

  @Post(':id/reverse')
  reverse(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { reason: string },
  ): Promise<unknown> {
    return this.service.reverse(req, id, body.reason);
  }

  @Get('status')
  status(@Req() req: RequestWithTenant, @Query('competence') competence?: string): Promise<unknown> {
    return this.service.status(req, competence);
  }
}
