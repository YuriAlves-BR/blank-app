import {
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Req,
} from '@nestjs/common';
import { Database } from '@imob/db';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Leitura de portfólio e de contrato.
 *
 * Todas as métricas vêm da camada semântica (§5.8): "definidas de forma única na
 * camada semântica e consumidas por dashboard, copiloto e exportação — sem
 * reimplementação". Nenhuma agregação é recalculada aqui, e nenhuma no cliente.
 */
@Injectable()
export class PortfolioService {
  constructor(@Inject(Database) private readonly db: Database) {}

  rentRoll(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT property_unit_id, property_code, unit_code, street, city, state, typology,
                leasable_area_m2, unit_status, contract_id, contract_code, contract_state,
                contract_start, contract_end, current_rent_cents::text, index_code, due_day,
                purpose, tenant_name, market_rent_cents::text, mtm_gap,
                vigencia_semaforo, janela_renovatoria_art51
           FROM semantic.vw_rent_roll
          ORDER BY property_code, unit_code`,
      ),
    );
  }

  vacancy(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) => tx.query('SELECT * FROM semantic.vw_vacancia'));
  }

  /**
   * Reajustes previstos. `publicacoes_disponiveis < publicacoes_exigidas` é a
   * condição do monitor "índice ausente" (§7.5) — a detecção é determinística.
   */
  upcomingReadjustments(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT contract_id, contract_code, index_code, readjust_period_months,
                index_lag_months, current_rent_cents::text, proxima_data,
                dias_ate_aniversario, competencia_final,
                publicacoes_disponiveis, publicacoes_exigidas,
                (publicacoes_disponiveis < publicacoes_exigidas) AS bloqueado
           FROM semantic.vw_reajustes_previstos
          ORDER BY dias_ate_aniversario`,
      ),
    );
  }

  dictionary(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT d.view_name, d.column_name, d.description, d.data_type, d.grain,
                (SELECT version FROM semantic.model_version ORDER BY released_at DESC LIMIT 1)
                  AS model_version
           FROM semantic.dictionary d ORDER BY d.view_name, d.column_name`,
      ),
    );
  }

  async contract(req: RequestWithTenant, id: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne(
        `SELECT c.id, c.code, c.kind, c.state, c.origin,
                to_char(lower(c.valid_range),'YYYY-MM-DD') AS valid_from,
                to_char(upper(c.valid_range) - 1,'YYYY-MM-DD') AS valid_to,
                lt.base_rent_cents::text, lt.current_rent_cents::text,
                lt.current_rent_calculation_id, lt.index_code, lt.readjust_period_months,
                lt.index_lag_months, lt.deflation_floor, lt.rounding_policy, lt.due_day,
                lt.late_penalty_percent, lt.late_interest_month_pct, lt.purpose,
                lt.activity_sector, to_char(lt.last_readjusted_on,'YYYY-MM-DD') AS last_readjusted_on,
                pu.code AS unit_code, p.code AS property_code, p.address
           FROM app.contract c
           JOIN app.lease_terms lt ON lt.contract_id = c.id
           LEFT JOIN app.property_unit pu ON pu.id = c.property_unit_id
           LEFT JOIN app.property p ON p.id = c.property_id
          WHERE c.id = $1 AND c.deleted_at IS NULL`,
        [id],
      );
      if (!contract) throw new NotFoundException(`contrato ${id} não encontrado`);

      const parties = await tx.query(
        `SELECT cp.role, p.legal_name, p.kind, p.tax_id
           FROM app.contract_party cp JOIN app.party p ON p.id = cp.party_id
          WHERE cp.contract_id = $1 AND cp.deleted_at IS NULL ORDER BY cp.role`,
        [id],
      );

      // §8.5: "cada campo exibe seu chip de procedência", e os campos extraídos
      // não verificados são agrupados num contador fixo.
      const fields = await tx.query(
        `SELECT fv.field_key, fv.value, fv.source, fv.confidence, fv.criticality,
                fv.overridden, fv.extracted_value, fv.verified_at IS NOT NULL AS verified,
                fv.verification_mode, fv.document_id, fv.page, fv.calculation_id,
                fc.label, fc.data_type
           FROM app.field_value fv
           LEFT JOIN app.field_catalog fc ON fc.entity = fv.entity AND fc.field_key = fv.field_key
          WHERE fv.entity = 'contract' AND fv.entity_id = $1
          ORDER BY CASE fv.criticality WHEN 'blocking' THEN 0 WHEN 'material' THEN 1 ELSE 2 END,
                   fv.field_key`,
        [id],
      );

      const blockingPending = await tx.query(
        'SELECT field_key, criticality, source FROM app.contract_blocking_pending($1)',
        [id],
      );

      const amendments = await tx.query(
        `SELECT id, sequence, kind, state, to_char(effective_from,'YYYY-MM-DD') AS effective_from,
                diff, calculation_id
           FROM app.contract_amendment
          WHERE contract_id = $1 AND deleted_at IS NULL ORDER BY sequence DESC`,
        [id],
      );

      const beneficiaries = await tx.query(
        `SELECT cb.id, COALESCE(p.legal_name, le.legal_name) AS name, cb.distribution_kind,
                cb.percent, cb.fixed_cents::text, cb.receives_residual, cb.tax_regime
           FROM app.contract_beneficiary cb
           LEFT JOIN app.party p ON p.id = cb.party_id
           LEFT JOIN app.legal_entity le ON le.id = cb.legal_entity_id
          WHERE cb.contract_id = $1 AND cb.deleted_at IS NULL`,
        [id],
      );

      const guarantees = await tx.query(
        `SELECT id, kind, amount_cents::text, analysis_state, policy_number,
                to_char(lower(valid_range),'YYYY-MM-DD') AS valid_from,
                to_char(upper(valid_range) - 1,'YYYY-MM-DD') AS valid_to
           FROM app.guarantee WHERE contract_id = $1 AND deleted_at IS NULL`,
        [id],
      );

      return {
        ...contract,
        parties,
        fields,
        blockingPending,
        canBecomeVigente: blockingPending.length === 0,
        amendments,
        beneficiaries,
        guarantees,
      };
    });
  }

  /** Linha do tempo unificada da entidade (§8.4). */
  timeline(req: RequestWithTenant, id: string): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT changed_at, table_name, operation, diff, changed_by, actor_kind, request_id
           FROM audit.audit_log
          WHERE record_id = $1
             OR (table_name = 'app.field_value'
                 AND diff::text LIKE '%' || $1::text || '%')
          ORDER BY changed_at DESC
          LIMIT 200`,
        [id],
      ),
    );
  }
}

@Controller()
export class PortfolioController {
  constructor(@Inject(PortfolioService) private readonly service: PortfolioService) {}

  @Get('semantic/rent-roll')
  rentRoll(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.rentRoll(req);
  }

  @Get('semantic/vacancy')
  vacancy(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.vacancy(req);
  }

  @Get('semantic/upcoming-readjustments')
  upcoming(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.upcomingReadjustments(req);
  }

  @Get('semantic/dictionary')
  dictionary(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.dictionary(req);
  }

  @Get('contracts/:id')
  contract(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.contract(req, id);
  }

  @Get('contracts/:id/timeline')
  timeline(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown[]> {
    return this.service.timeline(req, id);
  }
}
