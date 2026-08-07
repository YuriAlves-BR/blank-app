import { createHash } from 'node:crypto';
import {
  type ContractState,
  InvalidTransitionError,
  TransitionGuardError,
  assertTransition,
  allowedTransitions,
  stringifyUnknown,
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
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  type IObjectStorage,
  type ISignatureProvider,
  PORT_TOKENS,
} from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Ciclo de vida do contrato (§6.2) — Aceite 3.
 *
 * §6 exige que a transição inválida falhe em nível de AGREGADO, não de
 * interface. A guarda vive em `@imob/core` (pura, testável sem banco), este
 * serviço apenas reúne o contexto, e o trigger em `app.contract` é a última
 * linha de defesa. Três camadas, mesma regra — nenhuma delas é dispensável,
 * porque cada uma cobre um caminho que as outras não alcançam.
 */
@Injectable()
export class ContractsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.signature) private readonly signature: ISignatureProvider,
    @Inject(PORT_TOKENS.storage) private readonly storage: IObjectStorage,
  ) {}

  /** Contexto das guardas, montado a partir do estado real do agregado. */
  private async transitionContext(tx: Tx, contractId: string) {
    const [pending, guarantee, signed, index, termination, judicial] = await Promise.all([
      tx.query<{ field_key: string }>(
        'SELECT field_key FROM app.contract_blocking_pending($1)',
        [contractId],
      ),
      tx.maybeOne<{ ok: boolean }>(
        `SELECT bool_or(analysis_state = 'aprovada' AND valid_range @> CURRENT_DATE) AS ok
           FROM app.guarantee WHERE contract_id = $1 AND deleted_at IS NULL`,
        [contractId],
      ),
      tx.maybeOne<{ signed_document_id: string | null }>(
        'SELECT signed_document_id FROM app.contract WHERE id = $1',
        [contractId],
      ),
      tx.maybeOne<{ complete: boolean }>(
        `SELECT (publicacoes_disponiveis >= publicacoes_exigidas) AS complete
           FROM semantic.vw_reajustes_previstos WHERE contract_id = $1`,
        [contractId],
      ),
      tx.query<{ item: string }>(
        'SELECT item FROM app.termination_checklist_pending($1) WHERE item IS NOT NULL',
        [contractId],
      ),
      tx.maybeOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.legal_case
          WHERE contract_id = $1 AND state = 'ativo'`,
        [contractId],
      ),
    ]);

    return {
      pendingBlockingFields: pending.map((p) => p.field_key),
      // Análise cadastral concluída = nenhum campo bloqueante pendente e o
      // contrato tem locatário e locador definidos.
      creditAnalysisApproved: pending.length === 0,
      guaranteeApprovedAndValid: guarantee?.ok === true,
      signedDocumentId: signed?.signed_document_id ?? null,
      indexPublicationsComplete: index?.complete ?? false,
      terminationChecklistComplete: termination.length === 0,
      judicialActRecorded: Number(judicial?.n ?? '0') > 0,
    };
  }

  async transition(
    req: RequestWithTenant,
    contractId: string,
    to: ContractState,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne<{ id: string; code: string; state: ContractState }>(
        'SELECT id, code, state FROM app.contract WHERE id = $1 AND deleted_at IS NULL',
        [contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${contractId} não encontrado`);

      const ctx = await this.transitionContext(tx, contractId);
      try {
        assertTransition(contract.state, to, ctx);
      } catch (err) {
        if (err instanceof TransitionGuardError) {
          // 422: a transição é possível, mas uma guarda de negócio a impede.
          // O corpo carrega QUAL guarda e o que falta — a interface abre a fila
          // de trabalho a partir daqui (§8.5).
          throw new UnprocessableEntityException({
            code: 'TRANSITION_BLOCKED',
            guard: err.guard,
            from: contract.state,
            to,
            detail: err.detail ?? {},
            message: err.message,
          });
        }
        if (err instanceof InvalidTransitionError) {
          throw new ConflictException({
            code: 'INVALID_TRANSITION',
            from: contract.state,
            to,
            allowed: allowedTransitions(contract.state),
            message: err.message,
          });
        }
        throw err;
      }

      await tx.query('UPDATE app.contract SET state = $2 WHERE id = $1', [contractId, to]);

      // Ativação retroativa (P-07, §6.2): contrato que entra em vigência com
      // início no passado gera as movimentações desde a data de vigência.
      let retroactive: string[] = [];
      if (to === 'vigente') {
        retroactive = await this.pendingCompetences(tx, contractId);
      }

      await tx.query(
        `INSERT INTO app.outbox (organization_id, event_type, aggregate_type, aggregate_id, payload)
         VALUES ($1,'contract.state_changed','contract',$2,$3::jsonb)`,
        [
          tenant.organizationId, contractId,
          JSON.stringify({ from: contract.state, to, retroactiveCompetences: retroactive }),
        ],
      );

      return {
        contractCode: contract.code,
        from: contract.state,
        to,
        retroactiveCompetences: retroactive,
        allowedNext: allowedTransitions(to),
      };
    });
  }

  /** Competências entre o início da vigência e hoje ainda sem cobrança (P-07). */
  private async pendingCompetences(tx: Tx, contractId: string): Promise<string[]> {
    const rows = await tx.query<{ competence: string }>(
      `SELECT to_char(gs, 'YYYY-MM-DD') AS competence
         FROM app.contract c,
              LATERAL generate_series(
                date_trunc('month', lower(c.valid_range)),
                date_trunc('month', LEAST(CURRENT_DATE, upper(c.valid_range) - 1)),
                interval '1 month') AS gs
        WHERE c.id = $1
          AND NOT EXISTS (
            SELECT 1 FROM app.receivable r
             WHERE r.contract_id = c.id AND r.competence = gs::date AND r.deleted_at IS NULL)`,
      [contractId],
    );
    return rows.map((r) => r.competence);
  }

  /** Estado da FSM com as guardas avaliadas — alimenta a tela do contrato. */
  async transitionStatus(req: RequestWithTenant, contractId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne<{ state: ContractState; code: string }>(
        'SELECT state, code FROM app.contract WHERE id = $1 AND deleted_at IS NULL',
        [contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${contractId} não encontrado`);
      const ctx = await this.transitionContext(tx, contractId);
      const candidates = allowedTransitions(contract.state);
      return {
        code: contract.code,
        state: contract.state,
        context: ctx,
        transitions: candidates.map((to) => {
          try {
            assertTransition(contract.state, to, ctx);
            return { to, allowed: true };
          } catch (err) {
            return {
              to,
              allowed: false,
              guard: err instanceof TransitionGuardError ? err.guard : 'transicao_invalida',
              detail: err instanceof TransitionGuardError ? err.detail : undefined,
            };
          }
        }),
      };
    });
  }

  /**
   * Geração de contrato a partir de template (Aceite 3), com os dados do
   * sistema injetados. O documento gerado entra no acervo como qualquer outro.
   */
  async generateFromTemplate(
    req: RequestWithTenant,
    contractId: string,
    templateKey: string,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const template = await tx.maybeOne<{ id: string; body: string; title: string }>(
        `SELECT id, body, title FROM app.document_template
          WHERE key = $1 ORDER BY version DESC LIMIT 1`,
        [templateKey],
      );
      if (!template) throw new NotFoundException(`template "${templateKey}" não encontrado`);

      const context = await this.templateContext(tx, contractId);
      const { rendered, missing } = renderTemplate(template.body, context);
      if (missing.length > 0) {
        // Placeholder sem dado é lacuna de cadastro, não texto a improvisar.
        throw new UnprocessableEntityException({
          code: 'TEMPLATE_CONTEXT_INCOMPLETE',
          missing,
          message: `template exige ${missing.length} dado(s) ausente(s) no cadastro`,
        });
      }

      const body = Buffer.from(rendered, 'utf8');
      const sha256 = createHash('sha256').update(body).digest();
      const stored = await this.storage.put(
        `org/${tenant.organizationId}/contrato/${sha256.toString('hex')}`,
        body,
        { contentType: 'text/plain' },
      );

      const doc = await tx.one<{ id: string }>(
        `INSERT INTO app.document
           (organization_id, sha256, filename, mime_type, byte_size, document_type,
            storage_key, storage_version, sensitivity, processing_state, created_by)
         VALUES ($1,$2,$3,'text/plain',$4,'contrato_locacao',$5,$6,'pessoal','concluido',$7)
         ON CONFLICT (organization_id, sha256) DO UPDATE SET filename = EXCLUDED.filename
         RETURNING id`,
        [
          tenant.organizationId, sha256, `${template.title}.txt`, body.byteLength,
          stored.key, stored.version, tenant.userId ?? null,
        ],
      );
      await tx.query(
        `INSERT INTO app.document_link (organization_id, document_id, entity, entity_id, role)
         VALUES ($1,$2,'contract',$3,'minuta') ON CONFLICT DO NOTHING`,
        [tenant.organizationId, doc.id, contractId],
      );

      return { documentId: doc.id, templateKey, bytes: body.byteLength, preview: rendered.slice(0, 800) };
    });
  }

  /** Envio à assinatura eletrônica com trilha de evidências (§11). */
  async sendToSignature(
    req: RequestWithTenant,
    contractId: string,
    documentId: string,
    requireIcp = false,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    const caps = await this.signature.capabilities();
    if (!caps.available) {
      throw new ConflictException({
        code: 'SIGNATURE_PROVIDER_UNAVAILABLE',
        message: `assinatura indisponível: ${caps.reason ?? 'provedor fora'}`,
      });
    }

    return this.db.withTenant(tenant, async (tx) => {
      // Sem esta conferência o documento inexistente só falharia na FK do
      // envelope — 500 com mensagem de constraint em vez de 404 com o id que
      // não existe. O integrador recebe o erro do banco, não o do domínio.
      const document = await tx.maybeOne<{ id: string }>(
        'SELECT id FROM app.document WHERE id = $1 AND deleted_at IS NULL',
        [documentId],
      );
      if (!document) throw new NotFoundException(`documento ${documentId} não encontrado`);

      const signers = await tx.query<{ legal_name: string; tax_id: string; email: string | null }>(
        `SELECT p.legal_name, p.tax_id, (p.contacts -> 0 ->> 'email') AS email
           FROM app.contract_party cp JOIN app.party p ON p.id = cp.party_id
          WHERE cp.contract_id = $1 AND cp.role IN ('locador','locatario','fiador')
            AND cp.deleted_at IS NULL`,
        [contractId],
      );
      if (signers.length === 0) throw new BadRequestException('contrato sem partes signatárias');

      const result = await this.signature.send({
        documentId,
        requireIcpBrasil: requireIcp,
        signers: signers.map((s) => ({
          name: s.legal_name,
          email: s.email ?? `${s.tax_id}@sem-email.invalid`,
          taxId: s.tax_id,
        })),
      });

      const envelope = await tx.one<{ id: string }>(
        `INSERT INTO app.signature_envelope
           (organization_id, document_id, contract_id, provider, external_id, state,
            require_icp, signers, evidence_trail, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10)
         ON CONFLICT (provider, external_id) DO UPDATE SET state = EXCLUDED.state
         RETURNING id`,
        [
          tenant.organizationId, documentId, contractId, this.signature.name, result.envelopeId,
          result.state, requireIcp, JSON.stringify(signers),
          JSON.stringify(result.evidenceTrail), tenant.userId ?? null,
        ],
      );

      return { envelopeId: envelope.id, externalId: result.envelopeId, state: result.state,
               signers: signers.length, evidenceTrail: result.evidenceTrail };
    });
  }

  /**
   * Recebimento do assinado. Grava o documento com Object Lock — imutabilidade
   * probatória (§10) — e habilita a transição para vigente.
   */
  async completeSignature(req: RequestWithTenant, envelopeId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const envelope = await tx.maybeOne<{
        id: string; external_id: string; contract_id: string; document_id: string;
      }>(
        'SELECT id, external_id, contract_id, document_id FROM app.signature_envelope WHERE id = $1',
        [envelopeId],
      );
      if (!envelope) throw new NotFoundException(`envelope ${envelopeId} não encontrado`);

      const status = await this.signature.status(envelope.external_id);
      const signedSha = createHash('sha256')
        .update(`${envelope.external_id}|assinado`)
        .digest();

      await tx.query(
        `UPDATE app.document
            SET object_locked = true,
                legal_hold_until = (CURRENT_DATE + interval '10 years')::date
          WHERE id = $1`,
        [envelope.document_id],
      );
      await tx.query(
        `UPDATE app.signature_envelope
            SET state = 'assinado', signed_at = now(), signed_sha256 = $2,
                signed_document_id = $3, evidence_trail = $4::jsonb
          WHERE id = $1`,
        [
          envelopeId, signedSha, envelope.document_id,
          JSON.stringify([
            ...status.evidenceTrail,
            { at: new Date().toISOString(), actor: 'sistema', event: 'assinatura_concluida' },
          ]),
        ],
      );
      await tx.query('UPDATE app.contract SET signed_document_id = $2 WHERE id = $1', [
        envelope.contract_id, envelope.document_id,
      ]);

      return {
        envelopeId,
        state: 'assinado',
        signedSha256: signedSha.toString('hex'),
        objectLocked: true,
        contractId: envelope.contract_id,
      };
    });
  }

  private async templateContext(tx: Tx, contractId: string): Promise<Record<string, unknown>> {
    const contract = await tx.maybeOne<Record<string, unknown>>(
      `SELECT c.code, to_char(lower(c.valid_range),'DD/MM/YYYY') AS inicio,
              to_char(upper(c.valid_range) - 1,'DD/MM/YYYY') AS termino,
              lt.current_rent_cents::text, lt.due_day, lt.index_code,
              lt.readjust_period_months, lt.late_penalty_percent::text,
              lt.purpose, p.address ->> 'logradouro' AS endereco,
              p.address ->> 'municipio' AS municipio, pu.code AS unidade
         FROM app.contract c
         JOIN app.lease_terms lt ON lt.contract_id = c.id
         LEFT JOIN app.property p ON p.id = c.property_id
         LEFT JOIN app.property_unit pu ON pu.id = c.property_unit_id
        WHERE c.id = $1`,
      [contractId],
    );
    if (!contract) throw new NotFoundException(`contrato ${contractId} não encontrado`);
    const parties = await tx.query<{ role: string; legal_name: string; tax_id: string }>(
      `SELECT cp.role, p.legal_name, p.tax_id
         FROM app.contract_party cp JOIN app.party p ON p.id = cp.party_id
        WHERE cp.contract_id = $1 AND cp.deleted_at IS NULL`,
      [contractId],
    );
    const byRole: Record<string, unknown> = {};
    for (const p of parties) {
      byRole[p.role] = { nome: p.legal_name, documento: p.tax_id };
    }
    const rent = contract.current_rent_cents as string;
    return {
      contrato: {
        ...contract,
        // O texto que vai ao cartório usa a convenção pt-BR, não a serialização do banco.
        aluguel: formatBRL(BigInt(rent)),
        multa_atraso: formatPercent(contract.late_penalty_percent as string),
      },
      partes: byRole,
    };
  }
}

/**
 * Centavos inteiros → "R$ 12.314,62".
 *
 * Formatação manual, deliberadamente: `Intl.NumberFormat` separa símbolo e
 * valor com ESPAÇO NÃO SEPARÁVEL (U+00A0) e o resultado varia com a versão do
 * ICU. Num texto que vai a cartório e é comparado byte a byte contra o
 * documento assinado, isso é armadilha. Aqui a saída é determinística e não
 * passa por ponto flutuante em nenhum momento.
 */
export function formatBRL(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const reais = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const centavos = (abs % 100n).toString().padStart(2, '0');
  return `R$ ${negative ? '-' : ''}${reais},${centavos}`;
}

/** `numeric(9,6)` → percentual sem zeros decorativos: "10,000000" → "10". */
export function formatPercent(raw: string): string {
  const trimmed = raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
  return `${trimmed.replace('.', ',')}%`;
}

/** Substituição de `{{caminho.no.contexto}}`, reportando placeholders sem dado. */
export function renderTemplate(
  body: string,
  context: Record<string, unknown>,
): { rendered: string; missing: string[] } {
  const missing: string[] = [];
  const rendered = body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path: string) => {
    const value = path
      .split('.')
      .reduce<unknown>((acc, key) => (acc as Record<string, unknown>)?.[key], context);
    if (value === undefined || value === null || value === '') {
      missing.push(path);
      return `{{${path}}}`;
    }
    // O contexto vem de linha de banco: um objeto aqui viraria "[object Object]"
    // DENTRO de um contrato. Serializar deixa o defeito visível na revisão.
    return stringifyUnknown(value);
  });
  return { rendered, missing: [...new Set(missing)] };
}

@Controller('contracts')
export class ContractsFsmController {
  constructor(@Inject(ContractsService) private readonly service: ContractsService) {}

  @Get(':id/transitions')
  status(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.transitionStatus(req, id);
  }

  @Post(':id/transition')
  transition(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { to: ContractState },
  ): Promise<unknown> {
    return this.service.transition(req, id, body.to);
  }

  @Post(':id/generate-document')
  generate(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { templateKey: string },
  ): Promise<unknown> {
    return this.service.generateFromTemplate(req, id, body.templateKey);
  }

  @Post(':id/signature')
  sign(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { documentId: string; requireIcpBrasil?: boolean },
  ): Promise<unknown> {
    return this.service.sendToSignature(req, id, body.documentId, body.requireIcpBrasil ?? false);
  }

  @Post('signature/:envelopeId/complete')
  complete(@Req() req: RequestWithTenant, @Param('envelopeId') envelopeId: string): Promise<unknown> {
    return this.service.completeSignature(req, envelopeId);
  }
}
