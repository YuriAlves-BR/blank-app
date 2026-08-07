import { createHash } from 'node:crypto';
import {
  CalculationEngine,
  Money,
  addMonths,
  competenceOf,
  daysInMonthOf,
  diffDays,
  registry,
} from '@imob/core';
import { CalculationRepository, Database, type Tx } from '@imob/db';
import {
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
import { type IPaymentProvider, PORT_TOKENS } from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Ciclo financeiro mensal (§6.4) — Aceite 4.
 *
 *   D-10 prévia de faturamento em rascunho, com reajustes, prorata e encargos,
 *        e relatório de divergência contra a competência anterior
 *   D-7  homologação e emissão dos instrumentos de cobrança
 *   contínuo  liquidação com imputação conforme a regra do contrato
 *   D+n  repasse com cascata auditável e demonstrativo
 *
 * Toda linha monetária aqui nasce de uma `Calculation` persistida. O
 * demonstrativo de repasse é montado A PARTIR delas — nunca recalculado na
 * renderização (§5.4), que é o que garante PDF e tela idênticos.
 */

const ENGINE_CTX = (organizationId: string, userId?: string | null, actor: 'user' | 'system' = 'user') => ({
  computedAt: new Date(),
  organizationId,
  computedBy: userId ?? undefined,
  actorKind: actor,
  engineVersion: CalculationEngine.VERSION,
});

export interface CompetenceResult {
  readonly competence: string;
  readonly generated: number;
  readonly skipped: Array<{ contractCode: string; reason: string }>;
  readonly totalCents: string;
  /** §6.4 D-10: o operador revisa EXCEÇÕES, não a totalidade. */
  readonly divergences: Array<{
    contractCode: string;
    previousCents: string;
    currentCents: string;
    deltaPct: string;
  }>;
}

@Injectable()
export class FinanceService {
  private readonly engine = new CalculationEngine(registry);
  private readonly calculations = new CalculationRepository();

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.payment) private readonly payments: IPaymentProvider,
  ) {}

  /**
   * Prévia de faturamento (§6.4 D-10). Idempotente por competência: rodar duas
   * vezes não duplica cobrança (§3.3.4).
   */
  async generateCompetence(
    req: RequestWithTenant,
    competenceInput: string,
    options: { divergenceThresholdPct?: number } = {},
  ): Promise<CompetenceResult> {
    const tenant = requireTenant(req);
    const competence = competenceOf(competenceInput);
    const threshold = options.divergenceThresholdPct ?? 0.1;

    return this.db.withTenant(tenant, async (tx) => {
      // Lock por competência: dois operadores gerando a mesma competência é o
      // cenário de concorrência que a L-09 da sessão zero identificou.
      const lockKey = BigInt(
        `0x${createHash('sha256').update(`${tenant.organizationId}|${competence}`).digest('hex').slice(0, 15)}`,
      );
      const lock = await tx.one<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1) AS acquired',
        [lockKey.toString()],
      );
      if (!lock.acquired) {
        throw new ConflictException('geração da competência já em curso por outro operador');
      }

      const period = await tx.maybeOne<{ state: string }>(
        `SELECT fp.state FROM app.fiscal_period fp WHERE fp.competence = $1 LIMIT 1`,
        [competence],
      );
      if (period?.state === 'fechado') {
        throw new ConflictException(
          `competência ${competence} está fechada; lançamento exige permissão específica e justificativa (§4.6)`,
        );
      }

      const contracts = await tx.query<{
        id: string; code: string; legal_entity_id: string; property_id: string;
        current_rent_cents: string; due_day: number; rounding_policy: string;
        valid_from: string; valid_to: string; state: string;
        current_rent_calculation_id: string | null;
        variable_rent: boolean; property_unit_id: string;
      }>(
        `SELECT c.id, c.code, c.legal_entity_id, c.property_id, c.property_unit_id, c.state,
                lt.current_rent_cents::text, lt.due_day, lt.rounding_policy,
                lt.current_rent_calculation_id, lt.variable_rent,
                to_char(lower(c.valid_range),'YYYY-MM-DD') AS valid_from,
                to_char(upper(c.valid_range) - 1,'YYYY-MM-DD') AS valid_to
           FROM app.contract c
           JOIN app.lease_terms lt ON lt.contract_id = c.id
          WHERE c.deleted_at IS NULL AND c.kind = 'lease'
            AND c.state IN ('vigente','em_reajuste','em_renovacao','em_rescisao','em_cobranca_judicial')
            AND c.valid_range && daterange($1::date, ($1::date + interval '1 month')::date, '[)')`,
        [competence],
      );

      const skipped: CompetenceResult['skipped'] = [];
      const divergences: CompetenceResult['divergences'] = [];
      let generated = 0;
      let total = Money.ZERO;

      for (const contract of contracts) {
        const payer = await tx.maybeOne<{ party_id: string }>(
          `SELECT party_id FROM app.contract_party
            WHERE contract_id = $1 AND role = 'locatario' AND deleted_at IS NULL LIMIT 1`,
          [contract.id],
        );
        if (!payer) {
          skipped.push({ contractCode: contract.code, reason: 'contrato sem locatário definido' });
          continue;
        }

        const dueDate = this.dueDateFor(competence, contract.due_day);
        const idempotencyKey = `receivable|${contract.id}|${competence}`;

        const existing = await tx.maybeOne<{ id: string }>(
          'SELECT id FROM app.receivable WHERE idempotency_key = $1',
          [idempotencyKey],
        );
        if (existing) {
          skipped.push({ contractCode: contract.code, reason: 'competência já gerada' });
          continue;
        }

        const receivable = await tx.one<{ id: string }>(
          `INSERT INTO app.receivable
             (organization_id, legal_entity_id, contract_id, property_id, payer_party_id,
              competence, due_date, total_cents, state, origin, idempotency_key, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,'rascunho','competencia',$8,$9)
           RETURNING id`,
          [
            tenant.organizationId, contract.legal_entity_id, contract.id, contract.property_id,
            payer.party_id, competence, dueDate, idempotencyKey, tenant.userId ?? null,
          ],
        );

        // --- Aluguel, com prorata quando a vigência não cobre o mês inteiro --
        const monthStart = competence;
        const from = contract.valid_from > monthStart ? contract.valid_from : monthStart;
        const lastDayOfMonth = `${competence.slice(0, 8)}${String(daysInMonthOf(competence)).padStart(2, '0')}`;
        const to = contract.valid_to < lastDayOfMonth ? contract.valid_to : lastDayOfMonth;
        const partial = from !== monthStart || to !== lastDayOfMonth;

        let rentCents = Money.fromCents(contract.current_rent_cents);
        let rentCalculationId: string | null = contract.current_rent_calculation_id;

        if (partial) {
          const draft = this.engine.executeLatest(
            'lease.charge.prorata',
            {
              contractId: contract.id,
              fullAmountCents: contract.current_rent_cents,
              competence,
              fromDate: from,
              toDate: to,
              dayCountBasis: 'dias_do_mes',
              rounding: contract.rounding_policy,
              reason: contract.valid_from > monthStart ? 'início de vigência' : 'término de vigência',
            },
            ENGINE_CTX(tenant.organizationId, tenant.userId, 'system'),
          );
          const persisted = await this.calculations.persist(tx, draft);
          rentCents = draft.output.money!;
          rentCalculationId = persisted.id;
        }

        await this.addChargeItem(tx, tenant.organizationId, receivable.id, {
          kind: 'aluguel',
          description: partial ? `aluguel ${competence} (prorata)` : `aluguel ${competence}`,
          amountCents: rentCents,
          incideIrrf: true,
          repassavel: true,
          calculationId: rentCalculationId,
        });

        // --- Encargos recorrentes de responsabilidade do locatário (P-09) ---
        const charges = await tx.query<{
          id: string; charge_type: string; description: string; amount_cents: string;
          periodicity: string; installments: number | null;
        }>(
          `SELECT id, charge_type, description, amount_cents::text, periodicity, installments
             FROM app.recurring_charge
            WHERE deleted_at IS NULL AND liability = 'locatario'
              AND (property_unit_id = $1 OR (property_unit_id IS NULL AND property_id = $2))
              AND valid_range @> $3::date`,
          [contract.property_unit_id, contract.property_id, competence],
        );
        for (const rc of charges) {
          const monthIndex = Number(competence.slice(5, 7));
          const installments = rc.installments ?? 1;
          const amount =
            rc.periodicity === 'parcelado'
              ? Money.fromCents(rc.amount_cents).allocate(
                  Array.from({ length: installments }, () => 1),
                )[Math.min(monthIndex - 1, installments - 1)]!
              : Money.fromCents(rc.amount_cents);
          await this.addChargeItem(tx, tenant.organizationId, receivable.id, {
            kind: rc.charge_type === 'iptu' ? 'iptu' : rc.charge_type === 'condominio' ? 'condominio' : 'outro',
            description:
              rc.periodicity === 'parcelado'
                ? `${rc.description} parcela ${Math.min(monthIndex, installments)}/${installments}`
                : rc.description,
            amountCents: amount,
            incideIrrf: false,
            repassavel: true,
            installmentN: rc.periodicity === 'parcelado' ? Math.min(monthIndex, installments) : null,
            installmentTotal: rc.periodicity === 'parcelado' ? installments : null,
          });
        }

        const sum = await tx.one<{ total: string }>(
          'SELECT COALESCE(SUM(amount_cents),0)::text AS total FROM app.charge_item WHERE receivable_id = $1',
          [receivable.id],
        );
        await tx.query('UPDATE app.receivable SET total_cents = $2 WHERE id = $1', [
          receivable.id, sum.total,
        ]);
        total = total.plus(Money.fromCents(sum.total));
        generated++;

        // --- Relatório de divergência contra a competência anterior --------
        const previous = await tx.maybeOne<{ total_cents: string }>(
          `SELECT total_cents::text FROM app.receivable
            WHERE contract_id = $1 AND competence = $2 AND deleted_at IS NULL
            ORDER BY created_at DESC LIMIT 1`,
          [contract.id, addMonths(competence, -1)],
        );
        if (previous && previous.total_cents !== '0') {
          const prev = Money.fromCents(previous.total_cents);
          const cur = Money.fromCents(sum.total);
          const delta =
            Number(cur.minus(prev).cents) / Number(prev.cents === 0n ? 1n : prev.cents);
          if (Math.abs(delta) > threshold) {
            divergences.push({
              contractCode: contract.code,
              previousCents: prev.toString(),
              currentCents: cur.toString(),
              deltaPct: (delta * 100).toFixed(2),
            });
          }
        }
      }

      return {
        competence,
        generated,
        skipped,
        totalCents: total.toString(),
        divergences,
      };
    });
  }

  /** §6.4 D-7: homologação e emissão dos instrumentos de cobrança. */
  async issueCharges(
    req: RequestWithTenant,
    competenceInput: string,
    instrument: 'boleto' | 'pix' = 'boleto',
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    const competence = competenceOf(competenceInput);
    const caps = await this.payments.capabilities();

    return this.db.withTenant(tenant, async (tx) => {
      const receivables = await tx.query<{
        id: string; total_cents: string; due_date: string; payer_name: string; payer_tax_id: string;
      }>(
        `SELECT r.id, r.total_cents::text, to_char(r.due_date,'YYYY-MM-DD') AS due_date,
                p.legal_name AS payer_name, p.tax_id AS payer_tax_id
           FROM app.receivable r JOIN app.party p ON p.id = r.payer_party_id
          WHERE r.competence = $1 AND r.state = 'rascunho' AND r.deleted_at IS NULL`,
        [competence],
      );

      let issued = 0;
      let pending = 0;
      for (const r of receivables) {
        await tx.query(`UPDATE app.receivable SET state = 'homologado' WHERE id = $1`, [r.id]);
        const idempotencyKey = `charge|${r.id}|${instrument}`;

        if (!caps.available) {
          // Modo degradado DECLARADO (§11): a cobrança fica pendente de emissão
          // e nada se perde. O provedor fora não invalida a competência.
          await tx.query(
            `INSERT INTO app.charge_instrument
               (organization_id, receivable_id, kind, provider, state, created_by)
             VALUES ($1,$2,$3,$4,'pendente_emissao',$5)`,
            [tenant.organizationId, r.id, instrument, this.payments.name, tenant.userId ?? null],
          );
          pending++;
          continue;
        }

        const result = await this.payments.issue({
          receivableId: r.id,
          amountCents: r.total_cents,
          dueDate: r.due_date,
          payerName: r.payer_name,
          payerTaxId: r.payer_tax_id,
          instrument,
          idempotencyKey,
        });
        await tx.query(
          `INSERT INTO app.charge_instrument
             (organization_id, receivable_id, kind, provider, external_id, our_number,
              digitable_line, qr_payload, state, issued_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), $10)`,
          [
            tenant.organizationId, r.id, instrument, this.payments.name, result.externalId,
            result.ourNumber ?? null, result.digitableLine ?? null, result.qrPayload ?? null,
            result.state, tenant.userId ?? null,
          ],
        );
        await tx.query(`UPDATE app.receivable SET state = 'emitido' WHERE id = $1`, [r.id]);
        issued++;
      }

      return {
        competence,
        issued,
        pendingIssue: pending,
        providerAvailable: caps.available,
        degradedMode: caps.available
          ? null
          : 'cobranças em pendente_emissao; nenhuma competência se perde (§11)',
      };
    });
  }

  /**
   * Liquidação com imputação (§4.6, §5.3). Pagamento parcial distribui na ordem
   * contratada e o locatário recebe a DECOMPOSIÇÃO, não o total.
   */
  async settle(
    req: RequestWithTenant,
    receivableId: string,
    body: { amountCents: string; settledOn: string; instrumentId?: string; applyLateCharges?: boolean },
  ): Promise<unknown> {
    const tenant = requireTenant(req);

    return this.db.withTenant(tenant, async (tx) => {
      const receivable = await tx.maybeOne<{
        id: string; contract_id: string | null; total_cents: string; settled_cents: string;
        due_date: string; state: string;
      }>(
        `SELECT id, contract_id, total_cents::text, settled_cents::text,
                to_char(due_date,'YYYY-MM-DD') AS due_date, state
           FROM app.receivable WHERE id = $1 AND deleted_at IS NULL`,
        [receivableId],
      );
      if (!receivable) throw new NotFoundException(`título ${receivableId} não encontrado`);
      if (['liquidado', 'cancelado'].includes(receivable.state)) {
        throw new ConflictException(`título já está ${receivable.state}`);
      }

      const terms = receivable.contract_id
        ? await tx.maybeOne<{
            imputation_order: string[]; rounding_policy: string; grace_days: number;
            late_penalty_percent: string; late_interest_month_pct: string;
          }>(
            `SELECT imputation_order, rounding_policy, grace_days,
                    late_penalty_percent::text, late_interest_month_pct::text
               FROM app.lease_terms WHERE contract_id = $1`,
            [receivable.contract_id],
          )
        : null;

      const rounding = terms?.rounding_policy ?? 'half_up';
      const daysLate = diffDays(receivable.due_date, body.settledOn);

      // --- Encargos de mora: cada componente com Calculation PRÓPRIA (§5.3) --
      if (body.applyLateCharges !== false && terms && daysLate > terms.grace_days) {
        const principal = Money.fromCents(receivable.total_cents).minus(
          Money.fromCents(receivable.settled_cents),
        );
        for (const [key, formula, inputs] of [
          [
            'multa',
            'lease.late.penalty',
            {
              receivableId, principalCents: principal.toString(),
              penaltyPercent: terms.late_penalty_percent,
              dueDate: receivable.due_date, settlementDate: body.settledOn,
              graceDays: terms.grace_days, rounding,
            },
          ],
          [
            'juros',
            'lease.late.interest',
            {
              receivableId, principalCents: principal.toString(),
              monthlyRatePercent: terms.late_interest_month_pct,
              dueDate: receivable.due_date, settlementDate: body.settledOn,
              graceDays: terms.grace_days, dayCountBasis: 'base_30', rounding,
            },
          ],
        ] as const) {
          const draft = this.engine.executeLatest(
            formula, inputs, ENGINE_CTX(tenant.organizationId, tenant.userId, 'system'),
          );
          if (draft.output.money!.isZero) continue;
          const persisted = await this.calculations.persist(tx, draft);
          await this.addChargeItem(tx, tenant.organizationId, receivableId, {
            kind: key,
            description: key === 'multa' ? 'multa por atraso' : 'juros de mora',
            amountCents: draft.output.money!,
            incideIrrf: false,
            repassavel: false,
            calculationId: persisted.id,
          });
        }
        const newTotal = await tx.one<{ total: string }>(
          'SELECT COALESCE(SUM(amount_cents),0)::text AS total FROM app.charge_item WHERE receivable_id = $1',
          [receivableId],
        );
        await tx.query('UPDATE app.receivable SET total_cents = $2 WHERE id = $1', [
          receivableId, newTotal.total,
        ]);
      }

      // --- Imputação --------------------------------------------------------
      const items = await tx.query<{
        id: string; kind: string; description: string; amount_cents: string; allocated: string;
      }>(
        `SELECT ci.id, ci.kind, ci.description, ci.amount_cents::text,
                COALESCE((SELECT SUM(sa.amount_cents) FROM app.settlement_allocation sa
                           WHERE sa.charge_item_id = ci.id), 0)::text AS allocated
           FROM app.charge_item ci WHERE ci.receivable_id = $1 ORDER BY ci.created_at`,
        [receivableId],
      );

      const draft = this.engine.executeLatest(
        'finance.settlement.imputation',
        {
          receivableId,
          settledOn: body.settledOn,
          paymentCents: body.amountCents,
          order: terms?.imputation_order ?? ['multa', 'juros', 'correcao', 'encargos', 'principal'],
          items: items
            .map((i) => ({
              chargeItemId: i.id,
              kind: i.kind,
              description: i.description,
              openCents: Money.fromCents(i.amount_cents).minus(Money.fromCents(i.allocated)).toString(),
            }))
            .filter((i) => BigInt(i.openCents) > 0n),
          rounding,
        },
        ENGINE_CTX(tenant.organizationId, tenant.userId),
      );
      const persisted = await this.calculations.persist(tx, draft);

      const settlement = await tx.one<{ id: string }>(
        `INSERT INTO app.settlement
           (organization_id, receivable_id, settled_on, amount_cents, instrument_id,
            imputation_order, calculation_id, calculation_computed_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [
          tenant.organizationId, receivableId, body.settledOn, body.amountCents,
          body.instrumentId ?? null,
          terms?.imputation_order ?? ['multa', 'juros', 'correcao', 'encargos', 'principal'],
          persisted.id, persisted.computedAt, tenant.userId ?? null,
        ],
      );

      const allocations = draft.steps.filter((s) => s.key.startsWith('allocation_'));
      for (const step of allocations) {
        const chargeItemId = step.detail?.chargeItemId as string;
        const cents = Money.fromReais(step.exact!.toFixed(2)).toString();
        await tx.query(
          `INSERT INTO app.settlement_allocation
             (organization_id, settlement_id, charge_item_id, amount_cents)
           VALUES ($1,$2,$3,$4)`,
          [tenant.organizationId, settlement.id, chargeItemId, cents],
        );
      }

      const settledTotal = await tx.one<{ total: string; open: string }>(
        `SELECT COALESCE(SUM(s.amount_cents),0)::text AS total,
                (r.total_cents - COALESCE(SUM(s.amount_cents),0))::text AS open
           FROM app.receivable r LEFT JOIN app.settlement s ON s.receivable_id = r.id
          WHERE r.id = $1 GROUP BY r.total_cents`,
        [receivableId],
      );
      const fullySettled = BigInt(settledTotal.open) <= 0n;
      await tx.query(
        `UPDATE app.receivable SET settled_cents = $2, state = $3 WHERE id = $1`,
        [receivableId, settledTotal.total, fullySettled ? 'liquidado' : 'parcial'],
      );

      return {
        settlementId: settlement.id,
        calculationId: persisted.id,
        appliedCents: draft.output.money!.toString(),
        openCents: fullySettled ? '0' : settledTotal.open,
        state: fullySettled ? 'liquidado' : 'parcial',
        allocations: allocations.map((s) => ({
          chargeItemId: s.detail?.chargeItemId,
          description: s.label,
          display: s.display,
        })),
      };
    });
  }

  /**
   * Repasse (§5.4). Cada linha da cascata é uma `Calculation`; o demonstrativo
   * é montado a partir delas, jamais recalculado.
   */
  async payout(req: RequestWithTenant, contractId: string, competenceInput: string): Promise<unknown> {
    const tenant = requireTenant(req);
    const competence = competenceOf(competenceInput);

    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne<{
        id: string; code: string; legal_entity_id: string; rounding_policy: string;
      }>(
        `SELECT c.id, c.code, c.legal_entity_id, lt.rounding_policy
           FROM app.contract c JOIN app.lease_terms lt ON lt.contract_id = c.id
          WHERE c.id = $1 AND c.deleted_at IS NULL`,
        [contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${contractId} não encontrado`);
      const rounding = contract.rounding_policy;

      const settled = await tx.query<{
        kind: string; description: string; amount_cents: string; repassavel: boolean;
        incide_irrf: boolean; allocated: string;
      }>(
        `SELECT ci.kind, ci.description, ci.amount_cents::text, ci.repassavel, ci.incide_irrf,
                COALESCE((SELECT SUM(sa.amount_cents) FROM app.settlement_allocation sa
                           WHERE sa.charge_item_id = ci.id), 0)::text AS allocated
           FROM app.charge_item ci
           JOIN app.receivable r ON r.id = ci.receivable_id
          WHERE r.contract_id = $1 AND r.competence = $2 AND r.deleted_at IS NULL`,
        [contractId, competence],
      );
      if (settled.length === 0) {
        throw new NotFoundException(`nenhuma cobrança na competência ${competence}`);
      }

      // Só se repassa o que foi EFETIVAMENTE recebido.
      const received = (kind: (r: (typeof settled)[number]) => boolean) =>
        Money.sum(settled.filter(kind).map((r) => Money.fromCents(r.allocated)));

      const grossRent = received((r) => r.kind === 'aluguel');
      const passthrough = received((r) => r.repassavel && r.kind !== 'aluguel');
      const advanced = received((r) => !r.repassavel && ['iptu', 'condominio', 'seguro'].includes(r.kind));

      if (grossRent.isZero && passthrough.isZero) {
        throw new ConflictException(
          `competência ${competence} sem recebimento; política de recebimento parcial retém até integralização`,
        );
      }

      const management = await tx.maybeOne<{ fee_percent: string; fee_base: string }>(
        `SELECT (payload ->> 'feePercent') AS fee_percent, (payload ->> 'feeBase') AS fee_base
           FROM app.configuration_set
          WHERE namespace = 'management.fee' AND valid_range @> CURRENT_DATE
          ORDER BY version DESC LIMIT 1`,
      );

      let adminFeeCents = Money.ZERO;
      let adminFeeCalcId: string | undefined;
      if (management) {
        const draft = this.engine.executeLatest(
          'payout.admin_fee',
          {
            contractId,
            grossRentCents: grossRent.toString(),
            passthroughChargesCents: passthrough.toString(),
            feeBase: management.fee_base ?? 'aluguel_bruto',
            feePercent: management.fee_percent ?? '0',
            competence,
            rounding,
          },
          ENGINE_CTX(tenant.organizationId, tenant.userId),
        );
        const persisted = await this.calculations.persist(tx, draft);
        adminFeeCents = draft.output.money!;
        adminFeeCalcId = persisted.id;
      }

      const beneficiaries = await tx.query<{
        id: string; name: string; percent: string | null; receives_residual: boolean;
        tax_regime: string; party_id: string | null;
      }>(
        `SELECT cb.id, COALESCE(p.legal_name, le.legal_name) AS name, cb.percent::text,
                cb.receives_residual, cb.tax_regime, cb.party_id
           FROM app.contract_beneficiary cb
           LEFT JOIN app.party p ON p.id = cb.party_id
           LEFT JOIN app.legal_entity le ON le.id = cb.legal_entity_id
          WHERE cb.contract_id = $1 AND cb.deleted_at IS NULL`,
        [contractId],
      );
      if (beneficiaries.length === 0) {
        throw new ConflictException('contrato sem beneficiários de repasse (P-08)');
      }

      const irrfTable = await tx.maybeOne<{ id: string; version: number; payload: Record<string, unknown> }>(
        `SELECT id, version, payload FROM app.configuration_set
          WHERE namespace = 'tax.irrf.table' AND valid_range @> CURRENT_DATE
          ORDER BY version DESC LIMIT 1`,
      );

      const payouts: unknown[] = [];
      // Base do rateio: cada beneficiário recebe sua fração do bruto e das
      // deduções, e a retenção é calculada sobre a SUA parcela — a alíquota do
      // IRRF é progressiva e por beneficiário, não sobre o total (§5.5).
      const weights = beneficiaries.map((b) => b.percent ?? '1');
      const residualIndex = beneficiaries.findIndex((b) => b.receives_residual);
      const grossShares = grossRent.allocate(weights, residualIndex >= 0 ? residualIndex : undefined);
      const passShares = passthrough.allocate(weights, residualIndex >= 0 ? residualIndex : undefined);
      const feeShares = adminFeeCents.allocate(weights, residualIndex >= 0 ? residualIndex : undefined);
      const advShares = advanced.allocate(weights, residualIndex >= 0 ? residualIndex : undefined);

      for (const [i, beneficiary] of beneficiaries.entries()) {
        const idempotencyKey = `payout|${contractId}|${beneficiary.id}|${competence}`;
        const already = await tx.maybeOne<{ id: string }>(
          'SELECT id FROM app.payout WHERE idempotency_key = $1',
          [idempotencyKey],
        );
        if (already) {
          payouts.push({ beneficiary: beneficiary.name, payoutId: already.id, deduplicated: true });
          continue;
        }

        let irrfCents = Money.ZERO;
        let irrfCalcId: string | undefined;
        let withholdingId: string | undefined;
        if (irrfTable) {
          const draft = this.engine.executeLatest(
            'tax.irrf.withholding',
            {
              payoutSubjectId: contractId,
              beneficiaryTaxRegime: beneficiary.tax_regime,
              payerIsLegalEntity: true,
              grossCents: grossShares[i]!.toString(),
              deductionsCents: '0',
              competence,
              table: {
                configurationSetId: irrfTable.id,
                version: irrfTable.version,
                validFrom: (irrfTable.payload.validFrom as string) ?? '2020-01-01',
                legalBasis: (irrfTable.payload.legalBasis as string) ?? 'tabela versionada',
                brackets: irrfTable.payload.brackets,
              },
              rounding,
            },
            ENGINE_CTX(tenant.organizationId, tenant.userId),
          );
          const persisted = await this.calculations.persist(tx, draft);
          irrfCents = draft.output.money!;
          irrfCalcId = persisted.id;
          if (!irrfCents.isZero && beneficiary.party_id) {
            const withholding = await tx.one<{ id: string }>(
              `INSERT INTO app.tax_withholding
                 (organization_id, legal_entity_id, beneficiary_party_id, kind, competence,
                  cash_date, base_cents, amount_cents, calculation_id, calculation_computed_at, created_by)
               VALUES ($1,$2,$3,'irrf',$4,CURRENT_DATE,$5,$6,$7,$8,$9)
               RETURNING id`,
              [
                tenant.organizationId, contract.legal_entity_id, beneficiary.party_id, competence,
                grossShares[i]!.toString(), irrfCents.toString(), persisted.id, persisted.computedAt,
                tenant.userId ?? null,
              ],
            );
            withholdingId = withholding.id;
          }
        }

        const lines = [
          { kind: 'aluguel_bruto', label: 'aluguel bruto recebido', amountCents: grossShares[i]!.toString() },
          { kind: 'encargo_repassavel', label: 'encargos repassáveis', amountCents: passShares[i]!.toString() },
          { kind: 'taxa_administracao', label: 'taxa de administração', amountCents: feeShares[i]!.toString(), calculationId: adminFeeCalcId },
          { kind: 'encargo_adiantado', label: 'encargos adiantados', amountCents: advShares[i]!.toString() },
          { kind: 'retencao_irrf', label: 'IRRF retido na fonte', amountCents: irrfCents.toString(), calculationId: irrfCalcId },
        ].filter((l) => l.amountCents !== '0' || l.kind === 'aluguel_bruto');

        const cascade = this.engine.executeLatest(
          'payout.cascade',
          { contractId, beneficiaryId: beneficiary.id, competence, lines, rounding },
          ENGINE_CTX(tenant.organizationId, tenant.userId),
        );
        const cascadePersisted = await this.calculations.persist(tx, cascade);

        const payout = await tx.one<{ id: string }>(
          `INSERT INTO app.payout
             (organization_id, legal_entity_id, contract_id, beneficiary_id, competence,
              net_cents, state, calculation_id, calculation_computed_at, idempotency_key, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,'calculado',$7,$8,$9,$10) RETURNING id`,
          [
            tenant.organizationId, contract.legal_entity_id, contractId, beneficiary.id, competence,
            cascade.output.money!.toString(), cascadePersisted.id, cascadePersisted.computedAt,
            idempotencyKey, tenant.userId ?? null,
          ],
        );

        // A retenção nasce ANTES do repasse — o valor precisa existir para a
        // cascata deduzi-lo —, mas é o repasse que a origina. Sem religar as
        // duas pontas aqui, `tax_withholding.payout_id` fica nulo e a DIMOB,
        // que apura o IRRF pelo repasse, declara zero retido enquanto o razão
        // mostra o valor retido: uma declaração fiscal a menor (§6.9).
        if (withholdingId) {
          await tx.query('UPDATE app.tax_withholding SET payout_id = $2 WHERE id = $1', [
            withholdingId,
            payout.id,
          ]);
        }

        let ordinal = 0;
        for (const line of lines) {
          await tx.query(
            `INSERT INTO app.payout_line
               (organization_id, payout_id, ordinal, kind, label, amount_cents,
                calculation_id, calculation_computed_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              tenant.organizationId, payout.id, ordinal++, line.kind, line.label,
              line.amountCents, cascadePersisted.id, cascadePersisted.computedAt,
            ],
          );
        }

        payouts.push({
          beneficiary: beneficiary.name,
          payoutId: payout.id,
          netCents: cascade.output.money!.toString(),
          calculationId: cascadePersisted.id,
          deduplicated: false,
        });
      }

      return { contractCode: contract.code, competence, payouts };
    });
  }

  /**
   * Demonstrativo de repasse (§5.4, §8.5). Lê as `Calculation` — não recalcula.
   * É esta função que o gerador de PDF consome, e é por isso que o PDF e a tela
   * exibem exatamente o mesmo número.
   */
  async payoutStatement(req: RequestWithTenant, payoutId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const payout = await tx.maybeOne(
        `SELECT p.id, p.competence, p.net_cents::text, p.state, p.calculation_id,
                c.code AS contract_code, COALESCE(pt.legal_name, le.legal_name) AS beneficiary_name,
                cb.tax_regime, pr.code AS property_code, pu.code AS unit_code
           FROM app.payout p
           JOIN app.contract c ON c.id = p.contract_id
           JOIN app.contract_beneficiary cb ON cb.id = p.beneficiary_id
           LEFT JOIN app.party pt ON pt.id = cb.party_id
           LEFT JOIN app.legal_entity le ON le.id = cb.legal_entity_id
           LEFT JOIN app.property pr ON pr.id = c.property_id
           LEFT JOIN app.property_unit pu ON pu.id = c.property_unit_id
          WHERE p.id = $1`,
        [payoutId],
      );
      if (!payout) throw new NotFoundException(`repasse ${payoutId} não encontrado`);
      const lines = await tx.query(
        `SELECT ordinal, kind, label, amount_cents::text, calculation_id
           FROM app.payout_line WHERE payout_id = $1 ORDER BY ordinal`,
        [payoutId],
      );
      return { ...payout, lines };
    });
  }

  async listReceivables(
    req: RequestWithTenant, competence?: string, state?: string,
  ): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT r.id, r.competence, to_char(r.due_date,'YYYY-MM-DD') AS due_date,
                r.total_cents::text, r.settled_cents::text, r.state, c.code AS contract_code,
                p.legal_name AS payer_name,
                (SELECT json_agg(json_build_object(
                   'id', ci.id, 'kind', ci.kind, 'description', ci.description,
                   'amountCents', ci.amount_cents::text, 'calculationId', ci.calculation_id))
                   FROM app.charge_item ci WHERE ci.receivable_id = r.id) AS items
           FROM app.receivable r
           LEFT JOIN app.contract c ON c.id = r.contract_id
           JOIN app.party p ON p.id = r.payer_party_id
          WHERE r.deleted_at IS NULL
            AND ($1::date IS NULL OR r.competence = $1::date)
            AND ($2::text IS NULL OR r.state = $2)
          ORDER BY r.due_date, c.code`,
        [competence ? competenceOf(competence) : null, state ?? null],
      ),
    );
  }

  // -- auxiliares ------------------------------------------------------------

  private dueDateFor(competence: string, dueDay: number): string {
    const last = daysInMonthOf(competence);
    return `${competence.slice(0, 8)}${String(Math.min(dueDay, last)).padStart(2, '0')}`;
  }

  private async addChargeItem(
    tx: Tx, organizationId: string, receivableId: string,
    item: {
      kind: string; description: string; amountCents: Money; incideIrrf: boolean;
      repassavel: boolean; calculationId?: string | null; installmentN?: number | null;
      installmentTotal?: number | null;
    },
  ): Promise<void> {
    const computedAt = item.calculationId
      ? (
          await tx.maybeOne<{ computed_at: Date }>(
            'SELECT computed_at FROM app.calculation WHERE id = $1',
            [item.calculationId],
          )
        )?.computed_at ?? null
      : null;
    await tx.query(
      `INSERT INTO app.charge_item
         (organization_id, receivable_id, kind, description, amount_cents, incide_irrf,
          repassavel, installment_n, installment_total, calculation_id, calculation_computed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        organizationId, receivableId, item.kind, item.description, item.amountCents.toString(),
        item.incideIrrf, item.repassavel, item.installmentN ?? null, item.installmentTotal ?? null,
        computedAt ? item.calculationId : null, computedAt,
      ],
    );
  }
}

@Controller('finance')
export class FinanceController {
  constructor(@Inject(FinanceService) private readonly service: FinanceService) {}

  @Post('competence/:competence/generate')
  generate(
    @Req() req: RequestWithTenant,
    @Param('competence') competence: string,
    @Body() body: { divergenceThresholdPct?: number } = {},
  ): Promise<CompetenceResult> {
    return this.service.generateCompetence(req, competence, body);
  }

  @Post('competence/:competence/issue')
  issue(
    @Req() req: RequestWithTenant,
    @Param('competence') competence: string,
    @Body() body: { instrument?: 'boleto' | 'pix' } = {},
  ): Promise<unknown> {
    return this.service.issueCharges(req, competence, body.instrument ?? 'boleto');
  }

  @Get('receivables')
  list(
    @Req() req: RequestWithTenant,
    @Query('competence') competence?: string,
    @Query('state') state?: string,
  ): Promise<unknown[]> {
    return this.service.listReceivables(req, competence, state);
  }

  @Post('receivables/:id/settle')
  settle(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { amountCents: string; settledOn: string; instrumentId?: string; applyLateCharges?: boolean },
  ): Promise<unknown> {
    return this.service.settle(req, id, body);
  }

  @Post('contracts/:id/payout/:competence')
  payout(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Param('competence') competence: string,
  ): Promise<unknown> {
    return this.service.payout(req, id, competence);
  }

  @Get('payouts/:id/statement')
  statement(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.payoutStatement(req, id);
  }
}
