import {
  CalculationBlockedError,
  CalculationEngine,
  type CalculationDraft,
  accumulationWindow,
  registry,
} from '@imob/core';
import { CalculationRepository, Database } from '@imob/db';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { PORT_TOKENS, type IIndexProvider } from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Caso de uso: reajuste contratual (§5.2, Aceite 6).
 *
 * Dois modos, UM caminho de cálculo:
 *   · `dry-run` — executa e devolve, sem persistir. É a base do simulador (§7.6).
 *   · `apply`   — executa, persiste a Calculation, atualiza o valor vigente e
 *                 gera o aditivo em estado de PROPOSTA (§5.2 passo 7). O
 *                 sistema propõe; o humano homologa.
 *
 * Publicação faltante devolve 409 com a lista exata das competências ausentes.
 * Nunca 200 com um número estimado.
 */

export interface ReadjustmentPreview {
  readonly contractId: string;
  readonly contractCode: string;
  readonly indexCode: string;
  readonly anniversaryOn: string;
  readonly window: string[];
  readonly currentRentCents: string;
  readonly newRentCents: string;
  readonly factor: string;
  readonly steps: CalculationDraft['steps'];
  readonly references: CalculationDraft['references'];
  readonly calculationId?: string;
  readonly amendmentId?: string;
  readonly persisted: boolean;
  /** Verdadeiro quando o aniversário já havia sido aplicado (§3.3.4). */
  readonly deduplicated?: boolean;
}

@Injectable()
export class ReadjustmentService {
  private readonly engine = new CalculationEngine(registry);
  private readonly calculations = new CalculationRepository();

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.index) private readonly indexProvider: IIndexProvider,
  ) {}

  async run(
    req: RequestWithTenant,
    contractId: string,
    options: { apply: boolean; anniversaryOn?: string },
  ): Promise<ReadjustmentPreview> {
    const tenant = requireTenant(req);

    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne<{
        id: string;
        code: string;
        state: string;
        index_code: string | null;
        readjust_period_months: number | null;
        index_lag_months: number;
        deflation_floor: boolean;
        rounding_policy: string;
        current_rent_cents: string;
        base_rent_cents: string;
        readjust_base: string;
        last_readjusted_on: string | null;
        valid_from: string;
      }>(
        `SELECT c.id, c.code, c.state, lt.index_code, lt.readjust_period_months,
                lt.index_lag_months, lt.deflation_floor, lt.rounding_policy,
                lt.current_rent_cents::text, lt.base_rent_cents::text, lt.readjust_base,
                to_char(lt.last_readjusted_on, 'YYYY-MM-DD') AS last_readjusted_on,
                to_char(lower(c.valid_range), 'YYYY-MM-DD')  AS valid_from
           FROM app.contract c
           JOIN app.lease_terms lt ON lt.contract_id = c.id
          WHERE c.id = $1 AND c.deleted_at IS NULL`,
        [contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${contractId} não encontrado`);
      if (!contract.index_code || !contract.readjust_period_months) {
        throw new BadRequestException(`contrato ${contract.code} não tem cláusula de reajuste`);
      }

      const baseDate = contract.last_readjusted_on ?? contract.valid_from;
      const anniversaryOn =
        options.anniversaryOn ?? addMonthsIso(baseDate, contract.readjust_period_months);

      const window = accumulationWindow(
        anniversaryOn,
        contract.readjust_period_months,
        contract.index_lag_months,
      );

      const publications = await tx.query<{
        id: string;
        competence: string;
        value_percent: string;
        source: string;
        collected_at: Date;
        published_at: Date;
      }>(
        `SELECT ip.id, to_char(ip.competence,'YYYY-MM-DD') AS competence, ip.value_percent,
                ip.source, ip.collected_at, ip.published_at
           FROM app.index_publication ip
           JOIN app.economic_index ei ON ei.id = ip.economic_index_id
          WHERE ei.code = $1 AND ip.superseded_at IS NULL AND ip.competence = ANY($2::date[])
          ORDER BY ip.competence`,
        [contract.index_code, window],
      );

      const base =
        contract.readjust_base === 'valor_original'
          ? contract.base_rent_cents
          : contract.current_rent_cents;

      let draft: CalculationDraft;
      try {
        draft = this.engine.executeLatest(
          'lease.readjustment.accumulated_index',
          {
            contractId: contract.id,
            baseCents: base,
            indexCode: contract.index_code,
            periodMonths: contract.readjust_period_months,
            lagMonths: contract.index_lag_months,
            deflationFloor: contract.deflation_floor,
            anniversaryOn,
            rounding: contract.rounding_policy,
            publications: publications.map((p) => ({
              id: p.id,
              competence: p.competence,
              valuePercent: p.value_percent,
              source: p.source,
              collectedAt: p.collected_at.toISOString(),
              publishedAt: p.published_at.toISOString(),
            })),
          },
          {
            computedAt: new Date(),
            organizationId: tenant.organizationId,
            computedBy: tenant.userId ?? undefined,
            actorKind: options.apply ? 'user' : 'system',
            engineVersion: CalculationEngine.VERSION,
          },
        );
      } catch (err) {
        if (err instanceof CalculationBlockedError) {
          // 409, não 200 com estimativa. A resposta carrega o que falta para
          // que a interface abra a pendência acionável (§7.5, §8.5).
          throw new ConflictException({
            code: 'READJUSTMENT_BLOCKED',
            message: err.message,
            ...err.detail,
          });
        }
        throw err;
      }

      const preview: ReadjustmentPreview = {
        contractId: contract.id,
        contractCode: contract.code,
        indexCode: contract.index_code,
        anniversaryOn,
        window,
        currentRentCents: contract.current_rent_cents,
        newRentCents: draft.output.money!.toString(),
        factor:
          draft.steps.find((s) => s.key === 'accumulated_factor')?.display ?? '1.00000000',
        steps: draft.steps,
        references: draft.references,
        persisted: false,
      };

      if (!options.apply) return preview;

      // IDEMPOTÊNCIA DO ANIVERSÁRIO (§3.3.4).
      //
      // A base do reajuste é o último valor reajustado, e aplicar move
      // `last_readjusted_on`. Sem esta guarda, aplicar DUAS vezes o mesmo
      // aniversário reajustaria o valor já reajustado — o aumento COMPÕE, e o
      // resultado é um aluguel que ninguém consegue explicar a partir do
      // contrato. Um clique duplo na tela bastaria.
      const already = await tx.maybeOne<{
        id: string;
        calculation_id: string;
        calculation_computed_at: Date;
      }>(
        `SELECT id, calculation_id, calculation_computed_at
           FROM app.contract_amendment
          WHERE contract_id = $1 AND kind = 'reajuste' AND effective_from = $2::date
            AND state <> 'cancelado'
          ORDER BY sequence DESC LIMIT 1`,
        [contract.id, anniversaryOn],
      );
      if (already) {
        return {
          ...preview,
          calculationId: already.calculation_id,
          amendmentId: already.id,
          persisted: true,
          deduplicated: true,
        };
      }

      // §5.2 passos 6 e 7: materializa a Calculation e gera o aditivo em
      // PROPOSTA. O sistema não homologa sozinho.
      const persisted = await this.calculations.persist(tx, draft);
      await tx.query(
        `UPDATE app.lease_terms
            SET current_rent_cents = $1, current_rent_calculation_id = $2, last_readjusted_on = $3
          WHERE contract_id = $4`,
        [draft.output.money!.toString(), persisted.id, anniversaryOn, contract.id],
      );
      const amendment = await tx.one<{ id: string }>(
        `INSERT INTO app.contract_amendment
           (organization_id, contract_id, sequence, kind, state, effective_from, diff,
            calculation_id, calculation_computed_at)
         SELECT $1, $2,
                COALESCE(MAX(sequence), 0) + 1, 'reajuste', 'proposta', $3::date, $4::jsonb, $5, $6
           FROM app.contract_amendment WHERE contract_id = $2
         RETURNING id`,
        [
          tenant.organizationId,
          contract.id,
          anniversaryOn,
          JSON.stringify({
            current_rent_cents: {
              from: contract.current_rent_cents,
              to: draft.output.money!.toString(),
            },
          }),
          persisted.id,
          persisted.computedAt,
        ],
      );

      return {
        ...preview,
        calculationId: persisted.id,
        amendmentId: amendment.id,
        persisted: true,
      };
    });
  }

  /**
   * Coleta de publicações pela porta `IIndexProvider` (§4.7). Degradação: se o
   * provedor está fora, a coleta falha explicitamente e o reajuste bloqueia —
   * jamais se preenche a lacuna.
   */
  async collect(req: RequestWithTenant, indexCode: string, from: string, to: string): Promise<number> {
    requireTenant(req);
    const caps = await this.indexProvider.capabilities();
    if (!caps.available) {
      throw new ConflictException({
        code: 'INDEX_PROVIDER_UNAVAILABLE',
        message: `coleta indisponível: ${caps.reason ?? 'provedor fora'}. Nenhuma publicação é estimada.`,
      });
    }
    const publications = await this.indexProvider.fetch(indexCode, from, to);
    return this.db.unsafeAdmin(async (tx) => {
      let inserted = 0;
      for (const p of publications) {
        const rows = await tx.query(
          `INSERT INTO app.index_publication
             (economic_index_id, competence, value_percent, published_at, collected_at,
              source, source_payload, is_synthetic)
           SELECT ei.id, $2::date, $3, $4::timestamptz, now(), $5, $6::jsonb, true
             FROM app.economic_index ei
            WHERE ei.code = $1
              AND NOT EXISTS (
                SELECT 1 FROM app.index_publication x
                 WHERE x.economic_index_id = ei.id AND x.competence = $2::date
                   AND x.superseded_at IS NULL)
           RETURNING id`,
          [
            p.indexCode,
            p.competence,
            p.valuePercent,
            p.publishedAt,
            p.source,
            JSON.stringify(p.rawPayload),
          ],
        );
        inserted += rows.length;
      }
      return inserted;
    });
  }
}

function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

@Controller('contracts')
export class ReadjustmentController {
  constructor(@Inject(ReadjustmentService) private readonly service: ReadjustmentService) {}

  /** Projeção sem efeito — o `dry-run` da §5.2 e a base do simulador (§7.6). */
  @Post(':id/readjustment/dry-run')
  dryRun(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { anniversaryOn?: string } = {},
  ): Promise<ReadjustmentPreview> {
    return this.service.run(req, id, { apply: false, anniversaryOn: body.anniversaryOn });
  }

  /**
   * Coleta de publicações de índice (§4.7).
   *
   * O método existia sem rota — a coleta automatizada que a §4.7 exige só era
   * alcançável pelo seed. Um agendador não consegue chamar o que não está
   * exposto, e o reajuste dependeria de alguém lembrar de popular a tabela.
   */
  @Post('/indices/:code/collect')
  collect(
    @Req() req: RequestWithTenant,
    @Param('code') code: string,
    @Body() body: { from: string; to: string },
  ): Promise<{ indexCode: string; inserted: number; from: string; to: string }> {
    return this.service
      .collect(req, code, body.from, body.to)
      .then((inserted) => ({ indexCode: code, inserted, from: body.from, to: body.to }));
  }

  @Post(':id/readjustment/apply')
  apply(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { anniversaryOn?: string } = {},
  ): Promise<ReadjustmentPreview> {
    return this.service.run(req, id, { apply: true, anniversaryOn: body.anniversaryOn });
  }
}
