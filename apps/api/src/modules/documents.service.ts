import { createHash } from 'node:crypto';
import {
  type AutonomyPolicyEntry,
  type Criticality,
  assertDocumentTransition,
  detectMimeByMagic,
  extractionMetrics,
  routeExtraction,
  trigramSimilarity,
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
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  type IAntivirusScanner,
  type IDocumentParser,
  type IObjectStorage,
  PORT_TOKENS,
} from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Pipeline documental (§6.3) e extração com verificação (§7.2, V-02) — Aceite 2.
 *
 *   upload → hash e deduplicação → antivírus → validação de tipo por magic bytes
 *   → parsing estrutural → extração por schema tipado → validação sintática e
 *   semântica → scoring por campo → roteamento por faixa de autonomia
 *   → fila de revisão ou commit direto → materialização em FieldValue
 *
 * Duas regras governam tudo aqui:
 *   · Campo sem citação localizável é REJEITADO, não apresentado com confiança
 *     baixa. Dado não verificável entra no sistema com aparência de verificado,
 *     e esse é o passivo que V-02 existe para evitar.
 *   · Falha em qualquer etapa mantém o documento ACESSÍVEL com estado explícito.
 *     Documento nunca desaparece por erro de pipeline.
 */

export interface IngestRequest {
  readonly filename: string;
  readonly documentType: string;
  /** Conteúdo em base64 — o transporte multipart entra com o portal externo. */
  readonly contentBase64: string;
  readonly links?: ReadonlyArray<{ entity: string; entityId: string; role?: string }>;
  readonly sensitivity?: 'publico' | 'interno' | 'pessoal' | 'pessoal_sensivel';
}

export interface IngestResult {
  readonly documentId: string;
  readonly deduplicated: boolean;
  readonly state: string;
  readonly pageCount: number;
  readonly extractionId?: string;
  readonly metrics?: ReturnType<typeof extractionMetrics>;
  readonly rejected?: ReadonlyArray<{ fieldKey: string; reason: string }>;
  readonly clauses?: number;
  readonly atypicalClauses?: ReadonlyArray<{
    ordinal: number;
    heading: string | null;
    /** Tipo classificado da cláusula — o consumidor filtra por ele, não pelo texto. */
    clauseType: string | null;
    divergence: string;
  }>;
  /** §7.3: cláusula esperada pelo template padrão que NÃO apareceu no documento. */
  readonly missingExpectedClauses?: readonly string[];
}

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.storage) private readonly storage: IObjectStorage,
    @Inject(PORT_TOKENS.antivirus) private readonly antivirus: IAntivirusScanner,
    @Inject(PORT_TOKENS.documentParser) private readonly parser: IDocumentParser,
  ) {}

  async ingest(req: RequestWithTenant, request: IngestRequest): Promise<IngestResult> {
    const tenant = requireTenant(req);
    const body = Buffer.from(request.contentBase64, 'base64');
    if (body.byteLength === 0) throw new BadRequestException('arquivo vazio');
    const sha256 = createHash('sha256').digest !== undefined
      ? createHash('sha256').update(body).digest()
      : Buffer.alloc(0);

    return this.db.withTenant(tenant, async (tx) => {
      // --- Deduplicação por sha256 (§6.3: pipeline idempotente) -------------
      const existing = await tx.maybeOne<{ id: string; processing_state: string; page_count: number }>(
        'SELECT id, processing_state, page_count FROM app.document WHERE sha256 = $1',
        [sha256],
      );
      if (existing) {
        await this.link(tx, tenant.organizationId, existing.id, request.links ?? []);
        return {
          documentId: existing.id,
          deduplicated: true,
          state: existing.processing_state,
          pageCount: existing.page_count ?? 0,
        };
      }

      const stored = await this.storage.put(
        `org/${tenant.organizationId}/${request.documentType}/${sha256.toString('hex')}`,
        body,
        { contentType: 'application/octet-stream' },
      );

      const doc = await tx.one<{ id: string }>(
        `INSERT INTO app.document
           (organization_id, sha256, filename, mime_type, byte_size, document_type,
            storage_key, storage_version, sensitivity, processing_state, created_by)
         VALUES ($1,$2,$3,'application/octet-stream',$4,$5,$6,$7,$8,'recebido',$9)
         RETURNING id`,
        [
          tenant.organizationId,
          sha256,
          request.filename,
          body.byteLength,
          request.documentType,
          stored.key,
          stored.version,
          request.sensitivity ?? 'pessoal',
          tenant.userId ?? null,
        ],
      );
      await this.link(tx, tenant.organizationId, doc.id, request.links ?? []);

      // --- Antivírus --------------------------------------------------------
      const scan = await this.antivirus.scan(body);
      if (!scan.clean) {
        await this.setState(tx, doc.id, 'recebido', 'falha_antivirus', `assinatura ${scan.signature}`);
        // O documento PERMANECE acessível, com estado explícito (§6.3).
        return { documentId: doc.id, deduplicated: false, state: 'falha_antivirus', pageCount: 0 };
      }
      await this.setState(tx, doc.id, 'recebido', 'antivirus');

      // --- Validação de tipo por magic bytes (§6.3, §10) --------------------
      const detected = detectMimeByMagic(body.subarray(0, 32));
      const declaredText = request.filename.endsWith('.txt') || request.filename.endsWith('.md');
      if (!detected && !declaredText && !body.subarray(0, 64).toString('utf8').includes('---PAGE---')) {
        await this.setState(tx, doc.id, 'antivirus', 'falha_tipo', 'magic bytes não reconhecidos');
        return { documentId: doc.id, deduplicated: false, state: 'falha_tipo', pageCount: 0 };
      }
      const mime = detected ?? 'text/plain';
      await tx.query('UPDATE app.document SET mime_type = $2 WHERE id = $1', [doc.id, mime]);
      await this.setState(tx, doc.id, 'antivirus', 'validado');

      // --- Parsing estrutural ----------------------------------------------
      let parsed;
      try {
        parsed = await this.parser.parse(body, mime);
      } catch (err) {
        await this.setState(tx, doc.id, 'validado', 'falha_parsing', (err as Error).message);
        return { documentId: doc.id, deduplicated: false, state: 'falha_parsing', pageCount: 0 };
      }
      await tx.query('UPDATE app.document SET page_count = $2 WHERE id = $1', [
        doc.id,
        parsed.pageCount,
      ]);
      await this.setState(tx, doc.id, 'validado', 'parseado');

      // --- Extração por schema tipado (§7.2) --------------------------------
      const schema = await tx.maybeOne<{
        id: string;
        version: number;
        json_schema: unknown;
        field_map: Record<string, { entity: string; criticality: Criticality; data_type?: string }>;
      }>(
        `SELECT id, version, json_schema, field_map
           FROM app.document_schema
          WHERE document_type = $1
            AND (organization_id = $2 OR organization_id IS NULL)
            AND valid_range @> CURRENT_DATE
          ORDER BY organization_id NULLS LAST, version DESC
          LIMIT 1`,
        [request.documentType, tenant.organizationId],
      );
      if (!schema) {
        await this.setState(
          tx, doc.id, 'parseado', 'falha_extracao',
          `nenhum schema de extração vigente para o tipo "${request.documentType}"`,
        );
        return { documentId: doc.id, deduplicated: false, state: 'falha_extracao', pageCount: parsed.pageCount };
      }

      const extraction = await this.parser.extract(parsed, {
        documentType: request.documentType,
        version: schema.version,
        jsonSchema: schema.json_schema,
        fieldMap: schema.field_map,
      });

      const policy = await tx.query<{ criticality: Criticality; min_confidence: string | null; action: string }>(
        `SELECT criticality, min_confidence, action FROM app.autonomy_policy
          WHERE valid_range @> CURRENT_DATE`,
      );
      const autonomy: AutonomyPolicyEntry[] = policy.map((p) => ({
        criticality: p.criticality,
        minConfidence: p.min_confidence === null ? null : Number(p.min_confidence),
        action: p.action as AutonomyPolicyEntry['action'],
      }));

      const knownTaxIds = (
        await tx.query<{ tax_id: string }>('SELECT tax_id FROM app.party WHERE deleted_at IS NULL')
      ).map((r: { tax_id: string }) => r.tax_id);

      const fieldTypes: Record<string, string> = {};
      for (const [key, meta] of Object.entries(schema.field_map)) {
        if (meta.data_type) fieldTypes[key] = meta.data_type;
      }

      const { routed, rejected } = routeExtraction(
        extraction.fields.map((f) => ({
          fieldKey: f.fieldKey,
          targetEntity: f.targetEntity,
          value: f.value,
          confidence: f.confidence,
          page: f.page,
          bbox: f.bbox,
          snippet: f.snippet,
          criticality: schema.field_map[f.fieldKey]?.criticality ?? 'material',
        })),
        autonomy,
        fieldTypes,
        { knownTaxIds },
      );

      const metrics = extractionMetrics(routed, rejected);
      const run = await tx.one<{ id: string }>(
        `INSERT INTO app.document_extraction
           (organization_id, document_id, document_schema_id, model, model_version, schema_version,
            raw_result, normalized_result, cost_cents, latency_ms, input_tokens, output_tokens,
            field_count, rejected_count, mean_confidence, state, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,'concluida',$16)
         RETURNING id`,
        [
          tenant.organizationId, doc.id, schema.id, extraction.model, extraction.modelVersion,
          schema.version, JSON.stringify(extraction.raw),
          JSON.stringify({ routed: routed.map((r) => ({ ...r, bbox: [...r.bbox] })), rejected }),
          extraction.costCents, extraction.latencyMs, extraction.inputTokens,
          extraction.outputTokens, metrics.fieldCount, metrics.rejectedCount,
          metrics.meanConfidence, tenant.userId ?? null,
        ],
      );

      for (const field of routed) {
        await tx.query(
          `INSERT INTO app.extraction_field
             (organization_id, extraction_id, field_key, target_entity, proposed_value,
              confidence, page, bbox, snippet, criticality, routing, validation)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::numeric[],$9,$10,$11,$12::jsonb)`,
          [
            tenant.organizationId, run.id, field.fieldKey, field.targetEntity,
            JSON.stringify(field.value), field.confidence, field.page, [...field.bbox],
            field.snippet ?? null, field.criticality, field.routing,
            JSON.stringify(field.validation),
          ],
        );
      }

      // --- Segmentação de cláusulas e comparação com o template (§7.2) ------
      const clauses = await this.parser.segmentClauses(parsed);
      const templates = await tx.query<{ clause_type: string; reference_text: string; expected: boolean }>(
        `SELECT clause_type, reference_text, expected FROM app.clause_template
          WHERE contract_kind = 'lease'`,
      );
      const atypical: Array<{
        ordinal: number;
        heading: string | null;
        clauseType: string | null;
        divergence: string;
      }> = [];
      const seenTypes = new Set<string>();
      for (const clause of clauses) {
        if (clause.clauseType) seenTypes.add(clause.clauseType);
        const template = templates.find((t) => t.clause_type === clause.clauseType);
        const similarity = template ? trigramSimilarity(clause.body, template.reference_text) : null;

        // Duas formas de atipicidade, ambas sinalizadas com o trecho e a
        // divergência (§7.2) — não um alerta genérico de que "algo é diferente":
        //   · cláusula reconhecida mas com redação distante do template;
        //   · cláusula de tipo que o template padrão da organização NÃO prevê,
        //     que é o caso mais perigoso (a cessão livre sem anuência, por ex.).
        const divergentWording = template !== undefined && (similarity ?? 0) < 0.45;
        const unforeseenType = clause.clauseType !== null && template === undefined;
        const isAtypical = divergentWording || unforeseenType;
        const divergence = divergentWording
          ? `Redação diverge do template padrão de "${clause.clauseType}" (similaridade ${((similarity ?? 0) * 100).toFixed(0)}%).`
          : unforeseenType
            ? `Cláusula de tipo "${clause.clauseType}" não prevista no template padrão da organização.`
            : null;
        if (isAtypical) {
          atypical.push({
            ordinal: clause.ordinal,
            heading: clause.heading,
            clauseType: clause.clauseType,
            divergence: divergence!,
          });
        }
        await tx.query(
          `INSERT INTO app.document_clause
             (organization_id, document_id, ordinal, clause_type, heading, body, page, bbox,
              atypical, divergence, similarity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::numeric[],$9,$10,$11)
           ON CONFLICT (document_id, ordinal) DO NOTHING`,
          [
            tenant.organizationId, doc.id, clause.ordinal, clause.clauseType, clause.heading,
            clause.body, clause.page, [...clause.bbox], isAtypical, divergence,
            similarity === null ? null : Number(similarity.toFixed(4)),
          ],
        );
      }

      // §7.3: detecção de AUSÊNCIA de cláusula esperada. Uma garantia que não
      // aparece no contrato é tão relevante quanto uma cláusula abusiva que
      // aparece — e é mais fácil de passar despercebida.
      const missingClauses = templates
        .filter((t) => t.expected && !seenTypes.has(t.clause_type))
        .map((t) => t.clause_type);

      await this.setState(tx, doc.id, 'parseado', 'extraido');
      // Campos que exigem pessoa levam o documento à fila de revisão.
      if (metrics.humanRequired + metrics.queued > 0) {
        await this.setState(tx, doc.id, 'extraido', 'em_revisao');
      } else {
        await this.commitAutoFields(tx, tenant.organizationId, run.id, tenant.userId ?? null);
        await this.setState(tx, doc.id, 'extraido', 'concluido');
      }

      return {
        documentId: doc.id,
        deduplicated: false,
        state: metrics.humanRequired + metrics.queued > 0 ? 'em_revisao' : 'concluido',
        pageCount: parsed.pageCount,
        extractionId: run.id,
        metrics,
        rejected,
        clauses: clauses.length,
        atypicalClauses: atypical,
        missingExpectedClauses: missingClauses,
      };
    });
  }

  /** Fila de revisão documental (§8.5), ordenada por criticidade decrescente. */
  async reviewQueue(req: RequestWithTenant, documentId?: string): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT ef.id, ef.field_key, ef.target_entity, ef.proposed_value, ef.confidence,
                ef.page, ef.bbox, ef.snippet, ef.criticality, ef.routing, ef.state,
                ef.validation, d.id AS document_id, d.filename, d.document_type,
                fc.label, fc.data_type
           FROM app.extraction_field ef
           JOIN app.document_extraction de ON de.id = ef.extraction_id
           JOIN app.document d ON d.id = de.document_id
           LEFT JOIN app.field_catalog fc
                  ON fc.entity = ef.target_entity AND fc.field_key = ef.field_key
          WHERE ef.state = 'pendente'
            AND ($1::uuid IS NULL OR d.id = $1)
          ORDER BY CASE ef.criticality WHEN 'blocking' THEN 0 WHEN 'material' THEN 1 ELSE 2 END,
                   ef.confidence ASC`,
        [documentId ?? null],
      ),
    );
  }

  /**
   * Aceitar, corrigir ou rejeitar um campo (§8.5).
   *
   * Aceitar ou corrigir MATERIALIZA o `FieldValue` — é o ato que registra a
   * responsabilidade humana e desbloqueia a transição do contrato.
   */
  async resolveField(
    req: RequestWithTenant,
    fieldId: string,
    action: 'aceitar' | 'corrigir' | 'rejeitar',
    correctedValue?: unknown,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (action === 'corrigir' && correctedValue === undefined) {
      throw new BadRequestException('correção exige o valor corrigido');
    }

    return this.db.withTenant(tenant, async (tx) => {
      const field = await tx.maybeOne<{
        id: string; extraction_id: string; field_key: string; target_entity: string;
        proposed_value: unknown; confidence: string; page: number; bbox: number[];
        criticality: Criticality; state: string; document_id: string;
      }>(
        `SELECT ef.*, de.document_id
           FROM app.extraction_field ef
           JOIN app.document_extraction de ON de.id = ef.extraction_id
          WHERE ef.id = $1`,
        [fieldId],
      );
      if (!field) throw new NotFoundException(`campo ${fieldId} não encontrado`);
      if (field.state !== 'pendente') {
        throw new ConflictException(`campo já resolvido como "${field.state}"`);
      }

      if (action === 'rejeitar') {
        await tx.query(
          `UPDATE app.extraction_field
              SET state = 'rejeitado', resolved_by = $2, resolved_at = now() WHERE id = $1`,
          [fieldId, tenant.userId ?? null],
        );
        return { state: 'rejeitado' };
      }

      const value = action === 'corrigir' ? correctedValue : field.proposed_value;
      const entityId = await this.resolveEntityId(tx, field.target_entity, field.document_id);
      if (!entityId) {
        throw new UnprocessableEntityException(
          `documento não está vinculado a nenhum(a) ${field.target_entity}; vincule antes de commitar o campo`,
        );
      }

      await tx.query(
        `INSERT INTO app.field_value
           (organization_id, entity, entity_id, field_key, value, source, confidence,
            document_id, page, bbox, extracted_value, criticality,
            verified_by, verified_at, verification_mode, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,'extracted',$6,$7,$8,$9::numeric[],$10::jsonb,$11,
                 $12, now(), 'individual', $12)
         ON CONFLICT (entity, entity_id, field_key) DO UPDATE
           SET value = EXCLUDED.value,
               extracted_value = COALESCE(app.field_value.extracted_value, EXCLUDED.extracted_value),
               verified_by = EXCLUDED.verified_by,
               verified_at = EXCLUDED.verified_at,
               confidence = EXCLUDED.confidence,
               document_id = EXCLUDED.document_id,
               page = EXCLUDED.page,
               bbox = EXCLUDED.bbox`,
        [
          tenant.organizationId, field.target_entity, entityId, field.field_key,
          JSON.stringify(value), Number(field.confidence), field.document_id, field.page,
          field.bbox, JSON.stringify(field.proposed_value), field.criticality,
          tenant.userId ?? null,
        ],
      );

      await tx.query(
        `UPDATE app.extraction_field
            SET state = $3, resolved_value = $4::jsonb, resolved_by = $2, resolved_at = now()
          WHERE id = $1`,
        [
          fieldId, tenant.userId ?? null,
          action === 'corrigir' ? 'corrigido' : 'aceito',
          JSON.stringify(value),
        ],
      );

      const pending = await tx.one<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.extraction_field ef
           JOIN app.document_extraction de ON de.id = ef.extraction_id
          WHERE de.document_id = $1 AND ef.state = 'pendente'`,
        [field.document_id],
      );
      if (Number(pending.n) === 0) {
        await tx.query(
          `UPDATE app.document SET processing_state = 'concluido'
            WHERE id = $1 AND processing_state = 'em_revisao'`,
          [field.document_id],
        );
      }

      return {
        state: action === 'corrigir' ? 'corrigido' : 'aceito',
        entity: field.target_entity,
        entityId,
        // §4.5 regra 2: a divergência fica permanentemente visível.
        overridden: JSON.stringify(value) !== JSON.stringify(field.proposed_value),
        remainingPending: Number(pending.n),
      };
    });
  }

  async getDocument(req: RequestWithTenant, id: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const doc = await tx.maybeOne(
        `SELECT id, filename, document_type, mime_type, byte_size, page_count,
                processing_state, processing_error, sensitivity, encode(sha256,'hex') AS sha256,
                object_locked, created_at
           FROM app.document WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!doc) throw new NotFoundException(`documento ${id} não encontrado`);
      const [fields, clauses, links, extractions] = await Promise.all([
        tx.query(
          `SELECT ef.id, ef.field_key, ef.proposed_value, ef.confidence, ef.page, ef.bbox,
                  ef.snippet, ef.criticality, ef.routing, ef.state, ef.resolved_value,
                  ef.validation, fc.label, fc.data_type
             FROM app.extraction_field ef
             JOIN app.document_extraction de ON de.id = ef.extraction_id
             LEFT JOIN app.field_catalog fc
                    ON fc.entity = ef.target_entity AND fc.field_key = ef.field_key
            WHERE de.document_id = $1
            ORDER BY CASE ef.criticality WHEN 'blocking' THEN 0 WHEN 'material' THEN 1 ELSE 2 END,
                     ef.field_key`,
          [id],
        ),
        tx.query(
          `SELECT ordinal, clause_type, heading, body, page, bbox, atypical, divergence, similarity
             FROM app.document_clause WHERE document_id = $1 ORDER BY ordinal`,
          [id],
        ),
        tx.query('SELECT entity, entity_id, role FROM app.document_link WHERE document_id = $1', [id]),
        tx.query(
          `SELECT id, model, model_version, schema_version, field_count, rejected_count,
                  mean_confidence, cost_cents, latency_ms, created_at
             FROM app.document_extraction WHERE document_id = $1 ORDER BY created_at DESC`,
          [id],
        ),
      ]);
      return { ...doc, fields, clauses, links, extractions };
    });
  }

  /** Métricas obrigatórias por tipo documental (§7.2), expostas em painel. */
  async metrics(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT d.document_type,
                COUNT(DISTINCT de.id)                                       AS extracoes,
                SUM(de.field_count)                                         AS campos,
                SUM(de.rejected_count)                                      AS rejeitados,
                round(AVG(de.mean_confidence), 4)                           AS confianca_media,
                round(AVG(de.latency_ms))                                   AS latencia_ms,
                SUM(de.cost_cents)                                          AS custo_centavos,
                COUNT(*) FILTER (WHERE ef.state = 'corrigido')              AS correcoes_humanas,
                COUNT(*) FILTER (WHERE ef.state IN ('aceito','corrigido'))  AS revisados,
                round(
                  COUNT(*) FILTER (WHERE ef.state = 'corrigido')::numeric
                  / NULLIF(COUNT(*) FILTER (WHERE ef.state IN ('aceito','corrigido')), 0), 4)
                                                                            AS taxa_correcao
           FROM app.document d
           JOIN app.document_extraction de ON de.document_id = d.id
           LEFT JOIN app.extraction_field ef ON ef.extraction_id = de.id
          GROUP BY d.document_type`,
      ),
    );
  }

  // -- auxiliares ------------------------------------------------------------

  private async setState(
    tx: Tx, documentId: string, from: string, to: string, error?: string,
  ): Promise<void> {
    assertDocumentTransition(from as never, to as never);
    await tx.query(
      'UPDATE app.document SET processing_state = $2, processing_error = $3 WHERE id = $1',
      [documentId, to, error ?? null],
    );
  }

  private async link(
    tx: Tx, organizationId: string, documentId: string,
    links: ReadonlyArray<{ entity: string; entityId: string; role?: string }>,
  ): Promise<void> {
    for (const l of links) {
      await tx.query(
        `INSERT INTO app.document_link (organization_id, document_id, entity, entity_id, role)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [organizationId, documentId, l.entity, l.entityId, l.role ?? 'anexo'],
      );
    }
  }

  private async resolveEntityId(tx: Tx, entity: string, documentId: string): Promise<string | null> {
    const row = await tx.maybeOne<{ entity_id: string }>(
      'SELECT entity_id FROM app.document_link WHERE document_id = $1 AND entity = $2 LIMIT 1',
      [documentId, entity],
    );
    return row?.entity_id ?? null;
  }

  private async commitAutoFields(
    tx: Tx, organizationId: string, extractionId: string, userId: string | null,
  ): Promise<void> {
    const fields = await tx.query<{
      id: string; field_key: string; target_entity: string; proposed_value: unknown;
      confidence: string; page: number; bbox: number[]; criticality: string; document_id: string;
    }>(
      `SELECT ef.*, de.document_id FROM app.extraction_field ef
         JOIN app.document_extraction de ON de.id = ef.extraction_id
        WHERE ef.extraction_id = $1 AND ef.routing = 'auto_commit' AND ef.state = 'pendente'`,
      [extractionId],
    );
    for (const f of fields) {
      const entityId = await this.resolveEntityId(tx, f.target_entity, f.document_id);
      if (!entityId) continue;
      await tx.query(
        `INSERT INTO app.field_value
           (organization_id, entity, entity_id, field_key, value, source, confidence,
            document_id, page, bbox, extracted_value, criticality, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,'extracted',$6,$7,$8,$9::numeric[],$5::jsonb,$10,$11)
         ON CONFLICT (entity, entity_id, field_key) DO NOTHING`,
        [
          organizationId, f.target_entity, entityId, f.field_key,
          JSON.stringify(f.proposed_value), Number(f.confidence), f.document_id, f.page,
          f.bbox, f.criticality, userId,
        ],
      );
      await tx.query(
        `UPDATE app.extraction_field SET state = 'commitado', resolved_at = now() WHERE id = $1`,
        [f.id],
      );
    }
  }
}

@Controller('documents')
export class DocumentsController {
  constructor(@Inject(DocumentsService) private readonly service: DocumentsService) {}

  @Post()
  ingest(@Req() req: RequestWithTenant, @Body() body: IngestRequest): Promise<IngestResult> {
    return this.service.ingest(req, body);
  }

  @Get('review-queue')
  queue(@Req() req: RequestWithTenant, @Query('documentId') documentId?: string): Promise<unknown[]> {
    return this.service.reviewQueue(req, documentId);
  }

  @Get('metrics')
  metrics(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.metrics(req);
  }

  @Get(':id')
  get(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.getDocument(req, id);
  }

  @Post('fields/:id/resolve')
  resolve(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { action: 'aceitar' | 'corrigir' | 'rejeitar'; value?: unknown },
  ): Promise<unknown> {
    return this.service.resolveField(req, id, body.action, body.value);
  }
}
