import { CalculationEngine, diffDays, registry } from '@imob/core';
import { CalculationRepository, Database, type Tx } from '@imob/db';
import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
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
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Operações — Fase 10 (§6.8) e Jurídico (§6.10, P-17).
 *
 * Duas coisas distinguem este módulo de um CRUD de chamados:
 *
 * 1. O **laudo comparativo** entrada × saída é gerado pelo sistema, item a
 *    item, com depreciação por tempo de uso — não é um campo de texto onde
 *    alguém digita o que achou. É dele que sai a proposta de responsabilização
 *    que sustenta a retenção da garantia na rescisão (§6.7).
 *
 * 2. A **alçada por valor** é verificada no agregado (§10, segregação de
 *    funções): quem aprova acima do teto precisa do papel exigido, e a
 *    verificação não depende da interface esconder o botão.
 */

const ENGINE_CTX = (organizationId: string, userId?: string | null) => ({
  computedAt: new Date(),
  organizationId,
  computedBy: userId ?? undefined,
  actorKind: 'user' as const,
  engineVersion: CalculationEngine.VERSION,
});

/**
 * Estados terminais e transições legítimas do chamado (§6.8). A FSM vive aqui,
 * no domínio: transição inválida falha no agregado, não na tela.
 */
const TICKET_FSM: Record<string, readonly string[]> = {
  aberto: ['triagem', 'cancelado'],
  // `aguardando_aprovacao` é onde o chamado espera a alçada; aprovar direto da
  // triagem ou da cotação é o caminho normal quando quem opera JÁ tem o papel
  // exigido pelo valor. Exigir a parada intermediária apenas para reencaminhar
  // ao mesmo usuário seria burocracia sem controle.
  triagem: ['aguardando_aprovacao', 'cotacao', 'aprovado', 'recusado', 'cancelado'],
  cotacao: ['aguardando_aprovacao', 'aprovado', 'recusado', 'cancelado'],
  aguardando_aprovacao: ['aprovado', 'recusado', 'cancelado'],
  aprovado: ['ordem_emitida', 'cancelado'],
  ordem_emitida: ['em_execucao', 'cancelado'],
  em_execucao: ['aguardando_aceite'],
  // O aceite é o único caminho para `concluido`: é o ato que autoriza o
  // pagamento ao fornecedor, e por isso não pode ser pulado (§6.8).
  aguardando_aceite: ['concluido', 'em_execucao'],
  concluido: [],
  recusado: [],
  cancelado: [],
};

/** Estados que o chamado percorre entre a aprovação e o aceite (§6.8). */
const TICKET_EXECUTION_STATES = ['ordem_emitida', 'em_execucao', 'aguardando_aceite'] as const;

/** Condições ordenadas do pior ao melhor — a distância mede a deterioração. */
const CONDITION_RANK: Record<string, number> = {
  ausente: 0,
  danificado: 1,
  ruim: 2,
  regular: 3,
  bom: 4,
  novo: 5,
};

/**
 * Vida útil de referência, em meses, por categoria de item. A depreciação
 * exigida pela §6.8 precisa de uma base, e essa base é editável por
 * organização — aqui ela é o default do sistema, não um parâmetro normativo.
 */
const USEFUL_LIFE_MONTHS: Record<string, number> = {
  pintura: 36,
  piso: 120,
  eletrica: 120,
  hidraulica: 120,
  esquadria: 180,
  bancada: 180,
  louca: 120,
  metal: 96,
  default: 60,
};


// -----------------------------------------------------------------------------
// Contratos de entrada dos endpoints. Nomeados para que o controller declare o
// que aceita — `any` numa fronteira HTTP é o lugar mais caro para não ter tipo.
// -----------------------------------------------------------------------------

export interface InspectionPhotoDto {
  url: string;
  takenAt: string;
  lat?: number;
  lng?: number;
}

export interface InspectionItemDto {
  room: string;
  item: string;
  condition: string;
  observation?: string;
  photos?: InspectionPhotoDto[];
}

export interface CreateInspectionDto {
  propertyUnitId: string;
  contractId?: string;
  kind: 'entrada' | 'saida' | 'periodica';
  performedOn: string;
  performedBy: string;
  items: InspectionItemDto[];
}

export interface CompareInspectionsDto {
  entryInspectionId: string;
  exitInspectionId: string;
  replacementCostCents?: Record<string, string>;
}

export interface OpenTicketDto {
  propertyUnitId?: string;
  propertyId?: string;
  contractId?: string;
  openedByPartyId?: string;
  title: string;
  description: string;
  category: string;
  priority?: 'baixa' | 'normal' | 'alta' | 'emergencia';
}

export interface TriageTicketDto {
  liability: 'locador' | 'locatario' | 'condominio' | 'indefinido';
  estimatedCents: string;
}

export interface QuoteDto {
  supplierPartyId: string;
  amountCents: string;
  leadTimeDays?: number;
  warrantyMonths?: number;
  documentId?: string;
}

export interface ApproveTicketDto {
  quoteId?: string;
  approvedCents?: string;
}

export interface AdvanceTicketDto {
  to: 'ordem_emitida' | 'em_execucao' | 'aguardando_aceite';
}

export interface AcceptTicketDto {
  supplierPartyId: string;
  dueDate: string;
  chartAccountCode?: string;
}

export interface LegalCaseDto {
  cnjNumber: string;
  jurisdiction: string;
  court?: string;
  subject: string;
  claimValueCents?: string;
  contractId?: string;
  propertyId?: string;
  parties?: Array<{ partyId: string; role: 'autor' | 'reu' | 'terceiro' | 'assistente' }>;
}

export interface LegalEventDto {
  occurredOn: string;
  kind: 'andamento' | 'prazo' | 'audiencia' | 'custa' | 'honorario' | 'decisao';
  description: string;
  deadlineOn?: string;
  amountCents?: string;
}

export interface OpportunityDto {
  propertyUnitId?: string;
  partyId?: string;
  brokerPartyId?: string;
  kind: 'locacao' | 'venda';
  amountCents?: string;
}

export interface OpportunityStageDto {
  stage: string;
  lostReason?: string;
}

@Injectable()
export class OperationsService {
  private readonly engine = new CalculationEngine(registry);
  private readonly calculations = new CalculationRepository();

  constructor(@Inject(Database) private readonly db: Database) {}

  // -------------------------------------------------------------------------
  // Vistoria (§6.8)
  // -------------------------------------------------------------------------

  async createInspection(
    req: RequestWithTenant,
    body: CreateInspectionDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (!(body.kind in { entrada: 1, saida: 1, periodica: 1 })) {
      throw new UnprocessableEntityException(`tipo de vistoria inválido: ${body.kind}`);
    }

    return this.db.withTenant(tenant, async (tx) => {
      const inspection = await tx.one<{ id: string }>(
        `INSERT INTO app.inspection
           (organization_id, property_unit_id, contract_id, kind, performed_on,
            performed_by, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [
          tenant.organizationId, body.propertyUnitId, body.contractId ?? null,
          body.kind, body.performedOn, body.performedBy, tenant.userId ?? null,
        ],
      );

      // §6.8 exige foto DATADA e georreferenciada. Foto sem data não serve de
      // prova: rejeitamos na entrada, em vez de descobrir na contestação.
      const undated: string[] = [];
      for (const item of body.items) {
        for (const photo of item.photos ?? []) {
          if (!photo.takenAt) undated.push(`${item.room}/${item.item}`);
        }
      }
      if (undated.length > 0) {
        throw new UnprocessableEntityException({
          code: 'PHOTO_WITHOUT_TIMESTAMP',
          items: undated,
          message: 'foto de vistoria sem data não constitui prova (§6.8)',
        });
      }

      for (const item of body.items) {
        await tx.query(
          `INSERT INTO app.inspection_item
             (organization_id, inspection_id, room, item, condition, observation, photos)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
           ON CONFLICT (inspection_id, room, item) DO UPDATE
             SET condition = EXCLUDED.condition, observation = EXCLUDED.observation,
                 photos = EXCLUDED.photos`,
          [
            tenant.organizationId, inspection.id, item.room, item.item,
            item.condition, item.observation ?? null, JSON.stringify(item.photos ?? []),
          ],
        );
      }

      return {
        inspectionId: inspection.id,
        kind: body.kind,
        state: 'rascunho',
        itemCount: body.items.length,
      };
    });
  }

  async concludeInspection(req: RequestWithTenant, inspectionId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const count = await tx.one<{ n: string }>(
        'SELECT count(*)::text AS n FROM app.inspection_item WHERE inspection_id = $1',
        [inspectionId],
      );
      if (Number(count.n) === 0) {
        throw new UnprocessableEntityException({
          code: 'INSPECTION_EMPTY',
          message: 'vistoria sem itens não pode ser concluída',
        });
      }
      const row = await tx.maybeOne<{ id: string }>(
        `UPDATE app.inspection SET state = 'concluida', updated_by = $2
          WHERE id = $1 AND state = 'rascunho' RETURNING id`,
        [inspectionId, tenant.userId ?? null],
      );
      if (!row) {
        throw new ConflictException({
          code: 'INSPECTION_NOT_DRAFT',
          message: 'apenas vistoria em rascunho pode ser concluída',
        });
      }
      return { inspectionId, state: 'concluida', itemCount: Number(count.n) };
    });
  }

  /**
   * Laudo comparativo entrada × saída (§6.8).
   *
   * Compara item a item, destaca as divergências e propõe responsabilização
   * **com depreciação por tempo de uso** — o locatário não devolve pintura
   * nova depois de cinco anos, e cobrar como se devolvesse é o erro que gera
   * contestação. A proposta é isso: proposta. Homologar é ato humano.
   */
  async compareInspections(
    req: RequestWithTenant,
    /** `replacementCostCents` é indexado por "cômodo/item": {"sala/pintura": "80000"}. */
    body: CompareInspectionsDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const [entry, exit] = await Promise.all([
        this.loadInspection(tx, body.entryInspectionId),
        this.loadInspection(tx, body.exitInspectionId),
      ]);
      if (entry.property_unit_id !== exit.property_unit_id) {
        throw new UnprocessableEntityException({
          code: 'INSPECTION_UNIT_MISMATCH',
          message: 'as duas vistorias precisam ser da mesma unidade',
        });
      }
      if (entry.kind !== 'entrada' || exit.kind !== 'saida') {
        throw new UnprocessableEntityException({
          code: 'INSPECTION_KIND_MISMATCH',
          message: 'o laudo compara uma vistoria de entrada com uma de saída',
        });
      }

      const monthsOfUse = Math.max(
        0,
        Math.round(diffDays(entry.performed_on, exit.performed_on) / 30),
      );

      const entryItems = new Map(entry.items.map((i) => [`${i.room}/${i.item}`, i]));
      const divergences: Array<Record<string, unknown>> = [];
      const damaged: Array<{
        key: string;
        entryCondition: string;
        exitCondition: string;
        conditionDrop: number;
        conditionScale: number;
        replacementCents: string;
        usefulLifeMonths: number;
      }> = [];

      for (const item of exit.items) {
        const key = `${item.room}/${item.item}`;
        const before = entryItems.get(key);
        if (!before) {
          // Item que não existia na entrada não é dano: é benfeitoria ou item
          // acrescentado. Registrar, não cobrar.
          divergences.push({ key, kind: 'item_novo', exit: item.condition });
          continue;
        }
        const drop = CONDITION_RANK[before.condition]! - CONDITION_RANK[item.condition]!;
        if (drop <= 0) continue;

        damaged.push({
          key,
          entryCondition: before.condition,
          exitCondition: item.condition,
          conditionDrop: drop,
          conditionScale: CONDITION_RANK.novo!,
          replacementCents: body.replacementCostCents?.[key] ?? '0',
          usefulLifeMonths: this.usefulLife(item.item),
        });
        divergences.push({
          key,
          kind: 'deterioracao',
          entry: before.condition,
          exit: item.condition,
          drop,
          replacementCents: body.replacementCostCents?.[key] ?? '0',
          observation: item.observation,
        });
      }

      // O total é número derivado: nasce de fórmula versionada e persiste uma
      // `Calculation` navegável (V-01). O laudo que o locatário contesta abre a
      // fita de derivação item a item, com o desgaste natural explicitado.
      const draft = this.engine.executeLatest(
        'inspection.damage_assessment',
        {
          entryInspectionId: body.entryInspectionId,
          exitInspectionId: body.exitInspectionId,
          monthsOfUse,
          items: damaged,
          rounding: 'half_up',
        },
        ENGINE_CTX(tenant.organizationId, tenant.userId),
      );
      const persisted = await this.calculations.persist(tx, draft);
      const total = draft.output.money!;

      for (const d of divergences) {
        if (d.kind !== 'deterioracao') continue;
        const step = draft.steps.find((st) => st.key === `damage:${d.key as string}`);
        const wear = draft.steps.find((st) => st.key === `wear:${d.key as string}`);
        d.proposedCents = step?.exact ? step.exact.times(100).toFixed(0) : '0';
        d.naturalWearPct = wear?.exact ? wear.exact.times(100).toFixed(1) : '0.0';
      }

      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.inspection_comparison
           (organization_id, entry_inspection_id, exit_inspection_id, divergences,
            proposed_liability, depreciation_months, total_cents,
            calculation_id, calculation_computed_at)
         VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9)
         ON CONFLICT (entry_inspection_id, exit_inspection_id) DO UPDATE
           SET divergences = EXCLUDED.divergences,
               proposed_liability = EXCLUDED.proposed_liability,
               depreciation_months = EXCLUDED.depreciation_months,
               total_cents = EXCLUDED.total_cents,
               calculation_id = EXCLUDED.calculation_id,
               calculation_computed_at = EXCLUDED.calculation_computed_at
         RETURNING id`,
        [
          tenant.organizationId, body.entryInspectionId, body.exitInspectionId,
          JSON.stringify(divergences),
          JSON.stringify({ responsavel: 'locatario', criterio: 'art. 23 III, deduzido o desgaste natural' }),
          monthsOfUse, total.toString(), persisted.id, persisted.computedAt,
        ],
      );

      return {
        comparisonId: row.id,
        monthsOfUse,
        divergences,
        totalCents: total.toString(),
        // Nenhum número derivado aparece sem procedência (§5.1).
        calculationId: persisted.id,
        note:
          'Proposta de responsabilização, não apuração homologada. ' +
          'O desgaste natural (art. 23, III) já está deduzido item a item.',
      };
    });
  }

  // -------------------------------------------------------------------------
  // Chamado de manutenção (§6.8)
  // -------------------------------------------------------------------------

  async openTicket(
    req: RequestWithTenant,
    body: OpenTicketDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (!body.propertyUnitId && !body.propertyId) {
      throw new UnprocessableEntityException('chamado exige unidade ou imóvel');
    }
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.one<{ id: string; state: string }>(
        `INSERT INTO app.maintenance_ticket
           (organization_id, property_unit_id, property_id, contract_id, opened_by_party_id,
            title, description, category, priority, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, state`,
        [
          tenant.organizationId, body.propertyUnitId ?? null, body.propertyId ?? null,
          body.contractId ?? null, body.openedByPartyId ?? null, body.title,
          body.description, body.category, body.priority ?? 'normal', tenant.userId ?? null,
        ],
      );
      return { ticketId: row.id, state: row.state };
    });
  }

  /**
   * Triagem: define a responsabilidade contratual (arts. 22 e 23) e a
   * estimativa. É a triagem que determina quem paga — e portanto se o
   * `Payable` gerado no aceite vai para o locador ou é repassado ao locatário.
   */
  async triageTicket(
    req: RequestWithTenant,
    ticketId: string,
    body: TriageTicketDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const ticket = await this.loadTicket(tx, ticketId);
      this.assertTicketTransition(ticket.state, 'triagem');
      await tx.query(
        `UPDATE app.maintenance_ticket
            SET state = 'triagem', liability = $2, estimated_cents = $3, updated_by = $4
          WHERE id = $1`,
        [ticketId, body.liability, body.estimatedCents, tenant.userId ?? null],
      );
      const threshold = await this.thresholdFor(tx, 'manutencao', BigInt(body.estimatedCents));
      return {
        ticketId,
        state: 'triagem',
        liability: body.liability,
        estimatedCents: body.estimatedCents,
        requiredRole: threshold?.required_role_key ?? null,
        note: threshold
          ? `Aprovação acima de ${threshold.max_cents ?? 'qualquer valor'} exige o papel "${threshold.required_role_key}".`
          : 'Nenhuma alçada configurada para este valor.',
      };
    });
  }

  async addQuote(
    req: RequestWithTenant,
    ticketId: string,
    body: QuoteDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const ticket = await this.loadTicket(tx, ticketId);
      if (!['triagem', 'cotacao'].includes(ticket.state)) {
        throw new ConflictException({
          code: 'TICKET_NOT_QUOTABLE',
          state: ticket.state,
          message: 'cotação só é aceita em triagem ou cotação',
        });
      }
      await tx.query(
        `INSERT INTO app.maintenance_quote
           (organization_id, ticket_id, supplier_party_id, amount_cents,
            lead_time_days, warranty_months, document_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (ticket_id, supplier_party_id) DO UPDATE
           SET amount_cents = EXCLUDED.amount_cents,
               lead_time_days = EXCLUDED.lead_time_days,
               warranty_months = EXCLUDED.warranty_months`,
        [
          tenant.organizationId, ticketId, body.supplierPartyId, body.amountCents,
          body.leadTimeDays ?? null, body.warrantyMonths ?? null, body.documentId ?? null,
        ],
      );
      await tx.query(
        `UPDATE app.maintenance_ticket SET state = 'cotacao', updated_by = $2
          WHERE id = $1 AND state = 'triagem'`,
        [ticketId, tenant.userId ?? null],
      );
      const quotes = await tx.query<{ supplier: string; amount_cents: string }>(
        `SELECT p.legal_name AS supplier, q.amount_cents::text
           FROM app.maintenance_quote q JOIN app.party p ON p.id = q.supplier_party_id
          WHERE q.ticket_id = $1 ORDER BY q.amount_cents`,
        [ticketId],
      );
      return { ticketId, state: 'cotacao', quotes };
    });
  }

  /**
   * Aprovação com **alçada por valor** (§6.8, §10). A verificação é do
   * agregado: esconder o botão não é controle, e um POST direto contornaria.
   */
  async approveTicket(
    req: RequestWithTenant,
    ticketId: string,
    body: ApproveTicketDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const ticket = await this.loadTicket(tx, ticketId);
      this.assertTicketTransition(ticket.state, 'aprovado');

      let amount = body.approvedCents ? BigInt(body.approvedCents) : null;
      if (body.quoteId) {
        const quote = await tx.maybeOne<{ amount_cents: string }>(
          'SELECT amount_cents::text FROM app.maintenance_quote WHERE id = $1 AND ticket_id = $2',
          [body.quoteId, ticketId],
        );
        if (!quote) throw new NotFoundException(`cotação ${body.quoteId} não encontrada`);
        amount = BigInt(quote.amount_cents);
        await tx.query(
          'UPDATE app.maintenance_quote SET selected = (id = $2) WHERE ticket_id = $1',
          [ticketId, body.quoteId],
        );
      }
      if (amount === null) {
        throw new UnprocessableEntityException('aprovação exige cotação selecionada ou valor');
      }

      // Quem pode mais, pode menos: basta o usuário deter ALGUM papel cujo teto
      // alcance o valor. Exigir exatamente o papel de menor teto impediria o
      // sócio de aprovar a troca de uma lâmpada, o que não é controle — é
      // burocracia que empurra a operação para fora do sistema.
      const eligible = await tx.query<{ required_role_key: string; max_cents: string | null }>(
        `SELECT required_role_key, max_cents::text
           FROM app.approval_threshold
          WHERE scope = 'manutencao' AND (max_cents IS NULL OR max_cents >= $1)
          ORDER BY max_cents ASC NULLS LAST`,
        [amount.toString()],
      );
      if (eligible.length > 0) {
        const held = await tx.maybeOne<{ key: string }>(
          `SELECT r.key FROM app.user_role ur JOIN app.role r ON r.id = ur.role_id
            WHERE ur.user_id = $1 AND r.key = ANY($2::text[]) LIMIT 1`,
          [tenant.userId ?? null, eligible.map((e) => e.required_role_key)],
        );
        if (!held) {
          throw new ForbiddenException({
            code: 'APPROVAL_THRESHOLD',
            requiredRole: eligible[0]!.required_role_key,
            acceptedRoles: eligible.map((e) => e.required_role_key),
            amountCents: amount.toString(),
            maxCents: eligible[0]!.max_cents,
            message:
              `aprovação de ${amount} centavos exige o papel ` +
              `"${eligible[0]!.required_role_key}" ou superior — alçada por valor (§10)`,
          });
        }
      }
      const threshold = eligible[0] ?? null;

      await tx.query(
        `UPDATE app.maintenance_ticket
            SET state = 'aprovado', approved_cents = $2, approved_by = $3, updated_by = $3
          WHERE id = $1`,
        [ticketId, amount.toString(), tenant.userId ?? null],
      );
      return {
        ticketId,
        state: 'aprovado',
        approvedCents: amount.toString(),
        thresholdApplied: threshold?.required_role_key ?? null,
      };
    });
  }

  /**
   * Avanço pela FSM entre a aprovação e o aceite: ordem de serviço, execução e
   * pedido de aceite (§6.8). São estados de acompanhamento, e não simples
   * rótulos: é a ordem emitida que autoriza o fornecedor a começar, e é o
   * pedido de aceite que abre a janela para o locador contestar o serviço.
   */
  async advanceTicket(
    req: RequestWithTenant,
    ticketId: string,
    body: AdvanceTicketDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (!(TICKET_EXECUTION_STATES as readonly string[]).includes(body.to)) {
      throw new UnprocessableEntityException({
        code: 'TICKET_STATE_NOT_ADVANCEABLE',
        allowed: TICKET_EXECUTION_STATES,
        message: `use este endpoint apenas para ${TICKET_EXECUTION_STATES.join(', ')}`,
      });
    }
    return this.db.withTenant(tenant, async (tx) => {
      const ticket = await this.loadTicket(tx, ticketId);
      this.assertTicketTransition(ticket.state, body.to);
      await tx.query(
        'UPDATE app.maintenance_ticket SET state = $2, updated_by = $3 WHERE id = $1',
        [ticketId, body.to, tenant.userId ?? null],
      );
      return { ticketId, state: body.to };
    });
  }

  /**
   * Aceite da execução. Gera o `Payable` com rateio conforme a
   * responsabilidade apurada na triagem (§6.8, arts. 22 e 23).
   */
  async acceptTicket(
    req: RequestWithTenant,
    ticketId: string,
    body: AcceptTicketDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const ticket = await this.loadTicket(tx, ticketId);

      // A idempotência é verificada ANTES da guarda de transição: reprocessar
      // um aceite já efetivado precisa devolver o mesmo `Payable`, não bater na
      // FSM dizendo que `concluido → concluido` é inválido (§3.3.4).
      if (ticket.payable_id) {
        return { ticketId, state: ticket.state, payableId: ticket.payable_id, deduplicated: true };
      }
      this.assertTicketTransition(ticket.state, 'concluido');
      if (!ticket.approved_cents) {
        throw new ConflictException({
          code: 'TICKET_NOT_APPROVED',
          message: 'aceite exige valor aprovado',
        });
      }

      const account = await tx.maybeOne<{ id: string }>(
        `SELECT id FROM app.chart_of_account WHERE code = $1`,
        [body.chartAccountCode ?? '4.1.03'],
      );

      const legalEntity = await tx.one<{ id: string }>(
        `SELECT COALESCE(
                  (SELECT c.legal_entity_id FROM app.contract c WHERE c.id = $1),
                  (SELECT le.id FROM app.legal_entity le ORDER BY le.created_at LIMIT 1)
                ) AS id`,
        [ticket.contract_id],
      );

      // Responsabilidade do locatário torna a despesa REEMBOLSÁVEL, e o
      // contrato de destino é obrigatório nesse caso (`ck_payable_reimburse`):
      // é ele que diz em qual cobrança o valor volta como encargo.
      const reimbursable = ticket.liability === 'locatario' && Boolean(ticket.contract_id);

      const payable = await tx.one<{ id: string }>(
        `INSERT INTO app.payable
           (organization_id, legal_entity_id, supplier_party_id, chart_account_id,
            description, competence, due_date, total_cents, state,
            reimbursable, reimburse_contract_id, created_by)
         VALUES ($1,$2,$3,$4,$5,date_trunc('month',$6::date)::date,$6,$7,'previsto',$8,$9,$10)
         RETURNING id`,
        [
          tenant.organizationId, legalEntity.id, body.supplierPartyId,
          account?.id ?? null, `Manutenção: ${ticket.title}`, body.dueDate,
          ticket.approved_cents, reimbursable,
          reimbursable ? ticket.contract_id : null, tenant.userId ?? null,
        ],
      );

      // O rateio leva a despesa ao imóvel e ao contrato: sem ele, o P&L do
      // ativo (§8.5) não enxergaria a manutenção.
      await tx.query(
        `INSERT INTO app.cost_allocation
           (organization_id, payable_id, property_id, contract_id, legal_entity_id,
            percent, amount_cents)
         VALUES ($1,$2,$3,$4,$5,1,$6)`,
        [
          tenant.organizationId, payable.id, ticket.property_id,
          ticket.contract_id, legalEntity.id, ticket.approved_cents,
        ],
      );

      await tx.query(
        `UPDATE app.maintenance_ticket
            SET state = 'concluido', payable_id = $2, updated_by = $3 WHERE id = $1`,
        [ticketId, payable.id, tenant.userId ?? null],
      );

      return {
        ticketId,
        state: 'concluido',
        payableId: payable.id,
        liability: ticket.liability,
        reimbursable,
        amountCents: ticket.approved_cents,
      };
    });
  }

  async listTickets(req: RequestWithTenant, state?: string): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT t.id, t.title, t.category, t.priority, t.state, t.liability,
                t.estimated_cents::text, t.approved_cents::text, t.payable_id,
                pu.code AS unit_code, t.created_at
           FROM app.maintenance_ticket t
           LEFT JOIN app.property_unit pu ON pu.id = t.property_unit_id
          WHERE ($1::text IS NULL OR t.state = $1)
          ORDER BY CASE t.priority WHEN 'emergencia' THEN 0 WHEN 'alta' THEN 1
                                   WHEN 'normal' THEN 2 ELSE 3 END, t.created_at`,
        [state ?? null],
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Jurídico (§6.10, P-17)
  // -------------------------------------------------------------------------

  async createLegalCase(
    req: RequestWithTenant,
    body: LegalCaseDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (!body.contractId && !body.propertyId) {
      // §6.10: "vínculo OBRIGATÓRIO ao imóvel ou contrato de origem". Processo
      // sem origem é processo que não alimenta nem o P&L do ativo nem os
      // monitores de prazo.
      throw new UnprocessableEntityException({
        code: 'LEGAL_CASE_WITHOUT_ORIGIN',
        message: 'processo exige vínculo a contrato ou imóvel de origem (§6.10)',
      });
    }
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.legal_case
           (organization_id, cnj_number, jurisdiction, court, subject, claim_value_cents,
            contract_id, property_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [
          tenant.organizationId, body.cnjNumber, body.jurisdiction, body.court ?? null,
          body.subject, body.claimValueCents ?? null, body.contractId ?? null,
          body.propertyId ?? null, tenant.userId ?? null,
        ],
      );
      for (const p of body.parties ?? []) {
        await tx.query(
          `INSERT INTO app.legal_party (legal_case_id, party_id, organization_id, role)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [row.id, p.partyId, tenant.organizationId, p.role],
        );
      }
      return { legalCaseId: row.id, cnjNumber: body.cnjNumber, state: 'ativo' };
    });
  }

  async addLegalEvent(
    req: RequestWithTenant,
    legalCaseId: string,
    body: LegalEventDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const exists = await tx.maybeOne('SELECT 1 FROM app.legal_case WHERE id = $1', [legalCaseId]);
      if (!exists) throw new NotFoundException(`processo ${legalCaseId} não encontrado`);
      if (body.kind === 'prazo' && !body.deadlineOn) {
        throw new UnprocessableEntityException('evento do tipo prazo exige data-limite');
      }
      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.legal_event
           (organization_id, legal_case_id, occurred_on, kind, description,
            deadline_on, amount_cents, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [
          tenant.organizationId, legalCaseId, body.occurredOn, body.kind, body.description,
          body.deadlineOn ?? null, body.amountCents ?? null, tenant.userId ?? null,
        ],
      );
      return { legalEventId: row.id, kind: body.kind, deadlineOn: body.deadlineOn ?? null };
    });
  }

  async listLegalCases(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT lc.id, lc.cnj_number, lc.jurisdiction, lc.court, lc.subject, lc.phase,
                lc.state, lc.claim_value_cents::text, c.code AS contract_code,
                (SELECT min(le.deadline_on) FROM app.legal_event le
                  WHERE le.legal_case_id = lc.id AND le.kind = 'prazo'
                    AND le.deadline_on >= CURRENT_DATE) AS next_deadline
           FROM app.legal_case lc
           LEFT JOIN app.contract c ON c.id = lc.contract_id
          ORDER BY lc.created_at DESC`,
      ),
    );
  }

  // -------------------------------------------------------------------------
  // CRM (Fase 10)
  // -------------------------------------------------------------------------

  async createOpportunity(
    req: RequestWithTenant,
    body: OpportunityDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.one<{ id: string; stage: string }>(
        `INSERT INTO app.crm_opportunity
           (organization_id, property_unit_id, party_id, broker_party_id, kind,
            amount_cents, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, stage`,
        [
          tenant.organizationId, body.propertyUnitId ?? null, body.partyId ?? null,
          body.brokerPartyId ?? null, body.kind, body.amountCents ?? null, tenant.userId ?? null,
        ],
      );
      return { opportunityId: row.id, stage: row.stage };
    });
  }

  async advanceOpportunity(
    req: RequestWithTenant,
    id: string,
    body: OpportunityStageDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (body.stage === 'perdido' && !body.lostReason) {
      // Oportunidade perdida sem motivo não gera aprendizado nenhum.
      throw new UnprocessableEntityException({
        code: 'LOST_REASON_REQUIRED',
        message: 'oportunidade perdida exige motivo',
      });
    }
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.maybeOne<{ id: string; stage: string }>(
        `UPDATE app.crm_opportunity SET stage = $2, lost_reason = $3, updated_by = $4
          WHERE id = $1 RETURNING id, stage`,
        [id, body.stage, body.lostReason ?? null, tenant.userId ?? null],
      );
      if (!row) throw new NotFoundException(`oportunidade ${id} não encontrada`);
      return { opportunityId: row.id, stage: row.stage };
    });
  }

  // -------------------------------------------------------------------------

  private usefulLife(item: string): number {
    const normalized = item.toLowerCase();
    for (const [key, months] of Object.entries(USEFUL_LIFE_MONTHS)) {
      if (key !== 'default' && normalized.includes(key)) return months;
    }
    return USEFUL_LIFE_MONTHS.default!;
  }

  private assertTicketTransition(from: string, to: string): void {
    const allowed = TICKET_FSM[from] ?? [];
    if (!allowed.includes(to)) {
      throw new ConflictException({
        code: 'TICKET_TRANSITION_INVALID',
        from,
        to,
        allowed,
        message: `transição ${from} → ${to} não é permitida`,
      });
    }
  }

  private async thresholdFor(
    tx: Tx,
    scope: string,
    amountCents: bigint,
  ): Promise<{ required_role_key: string; max_cents: string | null } | null> {
    // `max_cents` é o TETO que o papel pode aprovar; NULL significa sem teto.
    // A alçada exigida é a do MENOR papel cujo teto ainda alcance o valor —
    // exigir o maior seria mandar o sócio aprovar a troca de uma lâmpada, e a
    // alçada que atrapalha todo dia é a alçada que alguém contorna.
    return tx.maybeOne<{ required_role_key: string; max_cents: string | null }>(
      `SELECT required_role_key, max_cents::text
         FROM app.approval_threshold
        WHERE scope = $1 AND (max_cents IS NULL OR max_cents >= $2)
        ORDER BY max_cents ASC NULLS LAST
        LIMIT 1`,
      [scope, amountCents.toString()],
    );
  }

  private async loadTicket(
    tx: Tx,
    ticketId: string,
  ): Promise<{
    id: string; state: string; title: string; liability: string | null;
    approved_cents: string | null; payable_id: string | null;
    property_id: string | null; property_unit_id: string | null; contract_id: string | null;
  }> {
    const row = await tx.maybeOne<{
      id: string; state: string; title: string; liability: string | null;
      approved_cents: string | null; payable_id: string | null;
      property_id: string | null; property_unit_id: string | null; contract_id: string | null;
    }>(
      `SELECT id, state, title, liability, approved_cents::text, payable_id,
              property_id, property_unit_id, contract_id
         FROM app.maintenance_ticket WHERE id = $1`,
      [ticketId],
    );
    if (!row) throw new NotFoundException(`chamado ${ticketId} não encontrado`);
    return row;
  }

  private async loadInspection(
    tx: Tx,
    id: string,
  ): Promise<{
    id: string; kind: string; performed_on: string; property_unit_id: string;
    items: Array<{ room: string; item: string; condition: string; observation: string | null }>;
  }> {
    const row = await tx.maybeOne<{
      id: string; kind: string; performed_on: string; property_unit_id: string;
    }>(
      `SELECT id, kind, to_char(performed_on,'YYYY-MM-DD') AS performed_on, property_unit_id
         FROM app.inspection WHERE id = $1`,
      [id],
    );
    if (!row) throw new NotFoundException(`vistoria ${id} não encontrada`);
    const items = await tx.query<{
      room: string; item: string; condition: string; observation: string | null;
    }>(
      `SELECT room, item, condition, observation FROM app.inspection_item
        WHERE inspection_id = $1 ORDER BY room, item`,
      [id],
    );
    return { ...row, items };
  }
}

@Controller()
export class OperationsController {
  constructor(@Inject(OperationsService) private readonly service: OperationsService) {}

  @Post('inspections')
  createInspection(@Req() req: RequestWithTenant, @Body() body: CreateInspectionDto): Promise<unknown> {
    return this.service.createInspection(req, body);
  }

  @Post('inspections/:id/conclude')
  concludeInspection(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.concludeInspection(req, id);
  }

  @Post('inspections/compare')
  compare(@Req() req: RequestWithTenant, @Body() body: CompareInspectionsDto): Promise<unknown> {
    return this.service.compareInspections(req, body);
  }

  @Post('tickets')
  openTicket(@Req() req: RequestWithTenant, @Body() body: OpenTicketDto): Promise<unknown> {
    return this.service.openTicket(req, body);
  }

  @Get('tickets')
  listTickets(@Req() req: RequestWithTenant, @Query('state') state?: string): Promise<unknown[]> {
    return this.service.listTickets(req, state);
  }

  @Post('tickets/:id/triage')
  triage(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: TriageTicketDto,
  ): Promise<unknown> {
    return this.service.triageTicket(req, id, body);
  }

  @Post('tickets/:id/quotes')
  quote(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: QuoteDto,
  ): Promise<unknown> {
    return this.service.addQuote(req, id, body);
  }

  @Post('tickets/:id/approve')
  approve(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: ApproveTicketDto,
  ): Promise<unknown> {
    return this.service.approveTicket(req, id, body);
  }

  @Post('tickets/:id/advance')
  advance(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: AdvanceTicketDto,
  ): Promise<unknown> {
    return this.service.advanceTicket(req, id, body);
  }

  @Post('tickets/:id/accept')
  accept(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: AcceptTicketDto,
  ): Promise<unknown> {
    return this.service.acceptTicket(req, id, body);
  }

  @Post('legal-cases')
  createCase(@Req() req: RequestWithTenant, @Body() body: LegalCaseDto): Promise<unknown> {
    return this.service.createLegalCase(req, body);
  }

  @Get('legal-cases')
  listCases(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listLegalCases(req);
  }

  @Post('legal-cases/:id/events')
  addEvent(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: LegalEventDto,
  ): Promise<unknown> {
    return this.service.addLegalEvent(req, id, body);
  }

  @Post('crm/opportunities')
  createOpportunity(@Req() req: RequestWithTenant, @Body() body: OpportunityDto): Promise<unknown> {
    return this.service.createOpportunity(req, body);
  }

  @Post('crm/opportunities/:id/stage')
  advanceOpportunity(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: OpportunityStageDto,
  ): Promise<unknown> {
    return this.service.advanceOpportunity(req, id, body);
  }
}
