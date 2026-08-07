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
  UnprocessableEntityException,
} from '@nestjs/common';
import { Money, asTextOr } from '@imob/core';
import { Database } from '@imob/db';
import { type IFiscalProvider, PORT_TOKENS } from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Fiscal — Fase 11 (§6.9, V-07).
 *
 * Três invariantes governam este módulo, e todas as três decorrem da §1.5
 * ("não invente parâmetro normativo"):
 *
 * 1. **A retenção não é recomputada aqui.** O IRRF nasce na cascata de repasse,
 *    onde o fato gerador ocorre, e é gravado em `tax_withholding` com a
 *    `Calculation` que o produziu. O informe de rendimentos e a DIMOB LEEM
 *    essas retenções (§5.5: "gerado a partir das retenções efetivas, não de
 *    recomputação"). Recomputar no fechamento produziria um informe que não
 *    bate com o que foi efetivamente retido.
 *
 * 2. **O layout da DIMOB é `configuration_set` com vigência.** A ausência do
 *    layout BLOQUEIA a geração; não existe layout default embutido.
 *
 * 3. **A validação da DIMOB é POR REGISTRO** (§6.9). Um contrato com
 *    inconsistência não impede os outros de serem gerados — ele vira uma linha
 *    do relatório com o motivo, e a `dimob_run` fica em `com_inconsistencias`
 *    até que alguém resolva.
 */

export interface NfseDto {
  legalEntityId: string;
  takerPartyId?: string;
  municipality: string;
  serviceCode: string;
  competence: string;
  amountCents: string;
  originKind: 'taxa_admin' | 'intermediacao' | 'comissao' | 'outro';
  originId?: string;
  idempotencyKey?: string;
}

export interface DimobDto {
  legalEntityId: string;
  fiscalYear: number;
}

export interface IncomeReportDto {
  legalEntityId: string;
  fiscalYear: number;
}

const DESCRIPTION_BY_ORIGIN: Record<string, string> = {
  taxa_admin: 'Taxa de administração de locação',
  intermediacao: 'Intermediação imobiliária',
  comissao: 'Comissão de corretagem',
  outro: 'Serviço imobiliário',
};

@Injectable()
export class TaxService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.fiscal) private readonly fiscal: IFiscalProvider,
  ) {}

  /**
   * NFS-e sobre taxa de administração, intermediação e comissão (§6.9).
   * O padrão varia por município, então o provedor é abstraído (§1.6) e a
   * rejeição do município é preservada — não descartada em favor de um erro
   * genérico, porque é a rejeição que diz o que corrigir.
   */
  async issueNfse(req: RequestWithTenant, body: NfseDto): Promise<unknown> {
    const tenant = requireTenant(req);
    const caps = await this.fiscal.capabilities();
    if (!caps.available) {
      throw new ConflictException({
        code: 'FISCAL_PROVIDER_UNAVAILABLE',
        message: `emissão de NFS-e indisponível: ${caps.reason ?? 'provedor fora'}`,
      });
    }

    return this.db.withTenant(tenant, async (tx) => {
      const key = body.idempotencyKey ?? `${body.legalEntityId}:${body.originKind}:${body.originId ?? body.competence}`;
      const existing = await tx.maybeOne<{ id: string; state: string; number: string | null }>(
        'SELECT id, state, number FROM app.nfse WHERE organization_id = $1 AND idempotency_key = $2',
        [tenant.organizationId, key],
      );
      if (existing && existing.state === 'emitida') {
        return { nfseId: existing.id, state: existing.state, number: existing.number, deduplicated: true };
      }

      const entity = await tx.maybeOne<{ tax_id: string; legal_name: string }>(
        'SELECT tax_id, legal_name FROM app.legal_entity WHERE id = $1',
        [body.legalEntityId],
      );
      if (!entity) throw new NotFoundException(`entidade ${body.legalEntityId} não encontrada`);
      const taker = body.takerPartyId
        ? await tx.maybeOne<{ legal_name: string; tax_id: string }>(
            'SELECT legal_name, tax_id FROM app.party WHERE id = $1',
            [body.takerPartyId],
          )
        : null;

      const row =
        existing ??
        (await tx.one<{ id: string }>(
          `INSERT INTO app.nfse
             (organization_id, legal_entity_id, taker_party_id, municipality, service_code,
              competence, amount_cents, origin_kind, origin_id, provider,
              idempotency_key, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [
            tenant.organizationId, body.legalEntityId, body.takerPartyId ?? null,
            body.municipality, body.serviceCode, body.competence, body.amountCents,
            body.originKind, body.originId ?? null, this.fiscal.name, key, tenant.userId ?? null,
          ],
        ));

      const result = await this.fiscal.issueNfse({
        legalEntityTaxId: entity.tax_id,
        municipality: body.municipality,
        serviceCode: body.serviceCode,
        amountCents: body.amountCents,
        takerName: taker?.legal_name ?? 'Tomador não identificado',
        takerTaxId: taker?.tax_id ?? '',
        description: `${DESCRIPTION_BY_ORIGIN[body.originKind]} — competência ${body.competence}`,
      });

      if (result.state === 'emitida') {
        await tx.query(
          `UPDATE app.nfse
              SET state = 'emitida', number = $2, verification_code = $3, xml = $4, updated_by = $5
            WHERE id = $1`,
          [row.id, result.number, result.verificationCode, result.xml, tenant.userId ?? null],
        );
        return {
          nfseId: row.id, state: 'emitida', number: result.number,
          verificationCode: result.verificationCode,
        };
      }

      await tx.query(
        `UPDATE app.nfse SET state = 'rejeitada', rejections = $2::jsonb, updated_by = $3 WHERE id = $1`,
        [row.id, JSON.stringify(result.rejections ?? []), tenant.userId ?? null],
      );
      throw new UnprocessableEntityException({
        code: 'NFSE_REJECTED',
        nfseId: row.id,
        // A rejeição do município é a informação acionável; engoli-la em favor
        // de "erro ao emitir" transfere ao operador o trabalho de adivinhar.
        rejections: result.rejections ?? [],
        message: 'a prefeitura rejeitou a NFS-e',
      });
    });
  }

  /**
   * DIMOB anual (§6.9): extração, validação prévia POR REGISTRO com relatório
   * de inconsistências, e só então geração do arquivo no layout vigente.
   */
  async prepareDimob(req: RequestWithTenant, body: DimobDto): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const layout = await tx.maybeOne<{ id: string; payload: Record<string, unknown>; version: number }>(
        `SELECT id, payload, version FROM app.configuration_set
          WHERE namespace = 'tax.dimob.layout'
            AND valid_range @> make_date($1, 12, 31)
          ORDER BY organization_id NULLS LAST LIMIT 1`,
        [body.fiscalYear],
      );
      if (!layout) {
        // §6.9: "layouts e tabelas são artefatos versionados com vigência,
        // jamais constantes de código". Sem layout vigente não há o que gerar,
        // e inventar um seria produzir declaração fiscal com formato inventado.
        throw new ConflictException({
          code: 'DIMOB_LAYOUT_MISSING',
          fiscalYear: body.fiscalYear,
          message:
            `nenhum layout DIMOB vigente para ${body.fiscalYear}; ` +
            'cadastre o layout em configuration_set antes de gerar',
        });
      }

      const run = await tx.one<{ id: string; generation: number }>(
        `INSERT INTO app.dimob_run
           (organization_id, legal_entity_id, fiscal_year, layout_version,
            configuration_set_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (legal_entity_id, fiscal_year) DO UPDATE
           SET state = 'validando', layout_version = EXCLUDED.layout_version,
               configuration_set_id = EXCLUDED.configuration_set_id,
               generation = app.dimob_run.generation + 1
         RETURNING id, generation`,
        [
          tenant.organizationId, body.legalEntityId, body.fiscalYear,
          asTextOr(layout.payload.version, String(layout.version), 'tax.dimob.layout.version'), layout.id, tenant.userId ?? null,
        ],
      );
      // Reexecutar a validação NÃO apaga a anterior: grava uma geração nova
      // (0020). O relatório de 12/03 continua consultável depois do de 15/03.

      // Um registro por contrato de locação com movimento no exercício, com o
      // aluguel MÊS A MÊS — a DIMOB é declarada por mês, não por total anual.
      const rows = await tx.query<{
        contract_id: string; contract_code: string; property_id: string | null;
        owner_party_id: string | null; owner_name: string | null; owner_tax_id: string | null;
        tenant_party_id: string | null; tenant_name: string | null; tenant_tax_id: string | null;
        monthly: Record<string, string>; commission_cents: string; tax_cents: string;
      }>(
        `WITH movimento AS (
           SELECT r.contract_id,
                  to_char(r.competence, 'MM') AS mes,
                  SUM(s.amount_cents) AS pago
             FROM app.receivable r
             JOIN app.settlement s ON s.receivable_id = r.id
            WHERE extract(year FROM s.settled_on) = $2
              AND r.deleted_at IS NULL
            GROUP BY r.contract_id, to_char(r.competence, 'MM')
         ),
         comissao AS (
           -- payout_line guarda MAGNITUDE; é a cascata que sabe o que soma e
           -- o que subtrai (§5.4). Negar aqui declarava comissão negativa à
           -- Receita — e a DIMOB declara o valor da comissão, não o efeito dela
           -- sobre o líquido do proprietário.
           SELECT p.contract_id,
                  SUM(abs(pl.amount_cents)) FILTER (WHERE pl.kind = 'taxa_administracao') AS comissao
             FROM app.payout_line pl
             JOIN app.payout p ON p.id = pl.payout_id
            WHERE extract(year FROM p.competence) = $2
            GROUP BY p.contract_id
         ),
         retencao AS (
           SELECT p.contract_id, SUM(w.amount_cents) AS retido
             FROM app.tax_withholding w
             JOIN app.payout p ON p.id = w.payout_id
            WHERE w.kind = 'irrf' AND extract(year FROM w.cash_date) = $2
            GROUP BY p.contract_id
         )
         SELECT c.id AS contract_id, c.code AS contract_code, c.property_id,
                loc.party_id AS owner_party_id, lp.legal_name AS owner_name, lp.tax_id AS owner_tax_id,
                ini.party_id AS tenant_party_id, tp.legal_name AS tenant_name, tp.tax_id AS tenant_tax_id,
                COALESCE(jsonb_object_agg(m.mes, m.pago::text)
                         FILTER (WHERE m.mes IS NOT NULL), '{}'::jsonb) AS monthly,
                COALESCE(MAX(cm.comissao), 0)::text AS commission_cents,
                COALESCE(MAX(rt.retido), 0)::text AS tax_cents
           FROM app.contract c
           LEFT JOIN movimento m ON m.contract_id = c.id
           LEFT JOIN comissao  cm ON cm.contract_id = c.id
           LEFT JOIN retencao  rt ON rt.contract_id = c.id
           LEFT JOIN LATERAL (
             SELECT cp.party_id FROM app.contract_party cp
              WHERE cp.contract_id = c.id AND cp.role = 'locador' AND cp.deleted_at IS NULL
              LIMIT 1) loc ON true
           LEFT JOIN LATERAL (
             SELECT cp.party_id FROM app.contract_party cp
              WHERE cp.contract_id = c.id AND cp.role = 'locatario' AND cp.deleted_at IS NULL
              LIMIT 1) ini ON true
           LEFT JOIN app.party lp ON lp.id = loc.party_id
           LEFT JOIN app.party tp ON tp.id = ini.party_id
          WHERE c.legal_entity_id = $1 AND c.kind = 'lease' AND c.deleted_at IS NULL
            AND (m.contract_id IS NOT NULL OR cm.contract_id IS NOT NULL)
          GROUP BY c.id, c.code, c.property_id, loc.party_id, lp.legal_name, lp.tax_id,
                   ini.party_id, tp.legal_name, tp.tax_id`,
        [body.legalEntityId, body.fiscalYear],
      );

      let inconsistent = 0;
      const report: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        const issues: Array<{ field: string; problem: string }> = [];
        if (!row.owner_tax_id) issues.push({ field: 'locador.cpf_cnpj', problem: 'locador sem documento' });
        if (!row.tenant_tax_id) issues.push({ field: 'locatario.cpf_cnpj', problem: 'locatário sem documento' });
        if (!row.property_id) issues.push({ field: 'imovel', problem: 'contrato sem imóvel vinculado' });
        const months = Object.keys(row.monthly ?? {});
        if (months.length === 0) {
          issues.push({ field: 'valores', problem: 'nenhum recebimento no exercício' });
        }
        if (issues.length > 0) inconsistent++;

        await tx.query(
          `INSERT INTO app.dimob_record
             (organization_id, dimob_run_id, contract_id, owner_party_id, tenant_party_id,
              property_id, monthly_rent, commission_cents, tax_cents, inconsistencies,
              generation)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb,$11)`,
          [
            tenant.organizationId, run.id, row.contract_id, row.owner_party_id,
            row.tenant_party_id, row.property_id, JSON.stringify(row.monthly ?? {}),
            row.commission_cents, row.tax_cents, JSON.stringify(issues), run.generation,
          ],
        );
        report.push({
          contractCode: row.contract_code,
          owner: row.owner_name,
          tenant: row.tenant_name,
          months: months.length,
          commissionCents: row.commission_cents,
          taxCents: row.tax_cents,
          issues,
        });
      }

      const state = inconsistent > 0 ? 'com_inconsistencias' : 'gerado';
      await tx.query(
        `UPDATE app.dimob_run
            SET state = $2, record_count = $3, inconsistency_count = $4, updated_by = $5
          WHERE id = $1`,
        [run.id, state, rows.length, inconsistent, tenant.userId ?? null],
      );

      return {
        dimobRunId: run.id,
        generation: run.generation,
        fiscalYear: body.fiscalYear,
        layoutVersion: asTextOr(layout.payload.version, String(layout.version), 'tax.dimob.layout.version'),
        state,
        recordCount: rows.length,
        inconsistencyCount: inconsistent,
        records: report,
        note:
          inconsistent > 0
            ? 'Registros com inconsistência não impedem os demais — resolva as pendências e reprocesse.'
            : 'Todos os registros passaram na validação prévia.',
      };
    });
  }

  /**
   * Informe de rendimentos anual (§6.9, §5.5). Construído a partir das
   * retenções EFETIVAS e dos repasses efetivamente pagos — nunca recomputando
   * a tabela de IRRF, que pode ter mudado desde a retenção.
   */
  async incomeReports(req: RequestWithTenant, body: IncomeReportDto): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const rows = await tx.query<{
        beneficiary_party_id: string; legal_name: string; tax_id: string;
        gross_cents: string; withheld_cents: string; net_cents: string;
        payout_count: string;
      }>(
        `SELECT cb.party_id AS beneficiary_party_id, p.legal_name, p.tax_id,
                COALESCE(SUM(pl.gross), 0)::text    AS gross_cents,
                COALESCE(SUM(pl.withheld), 0)::text AS withheld_cents,
                SUM(po.net_cents)::text             AS net_cents,
                count(*)::text                      AS payout_count
           FROM app.payout po
           JOIN app.contract_beneficiary cb ON cb.id = po.beneficiary_id
           JOIN app.party p ON p.id = cb.party_id
           LEFT JOIN LATERAL (
             SELECT SUM(l.amount_cents) FILTER (WHERE l.kind = 'aluguel_bruto')  AS gross,
                    -SUM(l.amount_cents) FILTER (WHERE l.kind = 'retencao_irrf') AS withheld
               FROM app.payout_line l WHERE l.payout_id = po.id
           ) pl ON true
          WHERE po.legal_entity_id = $1
            AND po.state = 'pago'
            AND extract(year FROM po.paid_at) = $2
            AND cb.party_id IS NOT NULL
          GROUP BY cb.party_id, p.legal_name, p.tax_id
          ORDER BY p.legal_name`,
        [body.legalEntityId, body.fiscalYear],
      );

      const produced: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        // As retenções que compõem o informe, uma a uma, com a `Calculation`
        // que produziu cada uma — é isso que o proprietário leva ao contador.
        const withholdings = await tx.query<{
          cash_date: string; base_cents: string; amount_cents: string; calculation_id: string;
        }>(
          `SELECT to_char(w.cash_date,'YYYY-MM-DD') AS cash_date, w.base_cents::text,
                  w.amount_cents::text, w.calculation_id
             FROM app.tax_withholding w
            WHERE w.legal_entity_id = $1 AND w.beneficiary_party_id = $2
              AND w.kind = 'irrf' AND extract(year FROM w.cash_date) = $3
            ORDER BY w.cash_date`,
          [body.legalEntityId, row.beneficiary_party_id, body.fiscalYear],
        );

        const detail = {
          payoutCount: Number(row.payout_count),
          withholdings: withholdings.map((w) => ({
            cashDate: w.cash_date,
            baseCents: w.base_cents,
            amountCents: w.amount_cents,
            calculationId: w.calculation_id,
          })),
        };

        const report = await tx.one<{ id: string }>(
          `INSERT INTO app.income_report
             (organization_id, legal_entity_id, beneficiary_party_id, fiscal_year,
              gross_cents, withheld_cents, net_cents, detail, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
           ON CONFLICT (legal_entity_id, beneficiary_party_id, fiscal_year) DO UPDATE
             SET gross_cents = EXCLUDED.gross_cents, withheld_cents = EXCLUDED.withheld_cents,
                 net_cents = EXCLUDED.net_cents, detail = EXCLUDED.detail
           RETURNING id`,
          [
            tenant.organizationId, body.legalEntityId, row.beneficiary_party_id,
            body.fiscalYear, row.gross_cents, row.withheld_cents, row.net_cents,
            JSON.stringify(detail), tenant.userId ?? null,
          ],
        );

        produced.push({
          incomeReportId: report.id,
          beneficiary: row.legal_name,
          taxId: row.tax_id,
          grossCents: row.gross_cents,
          withheldCents: row.withheld_cents,
          netCents: row.net_cents,
          withholdingCount: withholdings.length,
        });
      }

      return {
        fiscalYear: body.fiscalYear,
        beneficiaries: produced.length,
        reports: produced,
        note:
          'Construído a partir das retenções efetivas registradas nos repasses (§5.5) — ' +
          'a tabela de IRRF não é reaplicada retroativamente.',
      };
    });
  }

  async listWithholdings(
    req: RequestWithTenant,
    fiscalYear?: string,
  ): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT w.id, w.kind, to_char(w.competence,'YYYY-MM') AS competence,
                to_char(w.cash_date,'YYYY-MM-DD') AS cash_date,
                w.base_cents::text, w.amount_cents::text, w.calculation_id,
                p.legal_name AS beneficiary
           FROM app.tax_withholding w
           LEFT JOIN app.party p ON p.id = w.beneficiary_party_id
          WHERE ($1::int IS NULL OR extract(year FROM w.cash_date) = $1)
          ORDER BY w.cash_date DESC`,
        [fiscalYear ? Number(fiscalYear) : null],
      ),
    );
  }

  async dimobReport(req: RequestWithTenant, runId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const run = await tx.maybeOne<Record<string, unknown>>(
        `SELECT id, fiscal_year, layout_version, state, record_count,
                inconsistency_count, generation
           FROM app.dimob_run WHERE id = $1`,
        [runId],
      );
      if (!run) throw new NotFoundException(`geração DIMOB ${runId} não encontrada`);
      const records = await tx.query(
        `SELECT r.id, c.code AS contract_code, r.monthly_rent, r.commission_cents::text,
                r.tax_cents::text, r.inconsistencies
           FROM app.dimob_record r LEFT JOIN app.contract c ON c.id = r.contract_id
          WHERE r.dimob_run_id = $1 AND r.generation = $2
          ORDER BY jsonb_array_length(r.inconsistencies) DESC, c.code`,
        [runId, run.generation],
      );
      return { ...run, records };
    });
  }

  /**
   * Gerações DIMOB do exercício, mais recente primeiro.
   *
   * A tela precisa de uma porta de entrada: sem listagem, o relatório de
   * validação só é alcançável por quem guardou o `dimobRunId` da chamada que o
   * produziu — e o valor da reexecução por geração (C-10) é justamente poder
   * voltar ao relatório anterior.
   */
  async listDimobRuns(req: RequestWithTenant, fiscalYear?: string): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT d.id, d.fiscal_year, d.layout_version, d.state, d.generation,
                d.record_count, d.inconsistency_count, d.created_at,
                le.legal_name AS legal_entity
           FROM app.dimob_run d
           LEFT JOIN app.legal_entity le ON le.id = d.legal_entity_id
          WHERE ($1::int IS NULL OR d.fiscal_year = $1)
          ORDER BY d.fiscal_year DESC, d.created_at DESC`,
        [fiscalYear ? Number(fiscalYear) : null],
      ),
    );
  }

  /** Total retido por competência — confere o razão contra o que foi declarado. */
  async withholdingSummary(req: RequestWithTenant, fiscalYear: number): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const rows = await tx.query<{ competence: string; kind: string; total: string; n: string }>(
        `SELECT to_char(competence,'YYYY-MM') AS competence, kind,
                SUM(amount_cents)::text AS total, count(*)::text AS n
           FROM app.tax_withholding
          WHERE extract(year FROM cash_date) = $1
          GROUP BY 1, 2 ORDER BY 1, 2`,
        [fiscalYear],
      );
      const total = rows.reduce((acc, r) => acc.plus(Money.fromCents(r.total)), Money.ZERO);
      return { fiscalYear, byCompetence: rows, totalCents: total.toString() };
    });
  }
}

@Controller()
export class TaxController {
  constructor(@Inject(TaxService) private readonly service: TaxService) {}

  @Post('tax/nfse')
  issueNfse(@Req() req: RequestWithTenant, @Body() body: NfseDto): Promise<unknown> {
    return this.service.issueNfse(req, body);
  }

  @Post('tax/dimob')
  prepareDimob(@Req() req: RequestWithTenant, @Body() body: DimobDto): Promise<unknown> {
    return this.service.prepareDimob(req, body);
  }

  @Get('tax/dimob')
  dimobRuns(@Req() req: RequestWithTenant, @Query('year') year?: string): Promise<unknown[]> {
    return this.service.listDimobRuns(req, year);
  }

  @Get('tax/dimob/:id')
  dimobReport(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.dimobReport(req, id);
  }

  @Post('tax/income-reports')
  incomeReports(@Req() req: RequestWithTenant, @Body() body: IncomeReportDto): Promise<unknown> {
    return this.service.incomeReports(req, body);
  }

  @Get('tax/withholdings')
  withholdings(@Req() req: RequestWithTenant, @Query('year') year?: string): Promise<unknown[]> {
    return this.service.listWithholdings(req, year);
  }

  @Get('tax/withholdings/summary')
  summary(@Req() req: RequestWithTenant, @Query('year') year: string): Promise<unknown> {
    return this.service.withholdingSummary(req, Number(year));
  }
}
