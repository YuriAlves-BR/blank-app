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
import { Database, type Tx } from '@imob/db';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Cadastro — pessoas, imóveis, unidades, titularidade e contratos (§4.2 a §4.4).
 *
 * Esta é a porta de ENTRADA do sistema. Até aqui o portfólio só podia nascer do
 * seed ou da migração assistida, o que deixava o produto sem o gesto mais
 * básico: registrar um contrato novo.
 *
 * Princípio que organiza o módulo: **as invariantes continuam no banco**, não
 * aqui. O DV do CPF, a periodicidade de reajuste ≥ 12 meses (Lei 10.192/2001),
 * a soma das frações ideais, a vedação do art. 37 — tudo isso é constraint e
 * trigger, e vale mesmo para quem chama a API por fora da tela. O que este
 * módulo acrescenta é TRADUÇÃO: transformar a violação em erro que diz o que
 * fazer, em vez de deixar vazar um 500 com texto de PostgreSQL (§8.6).
 */

// ---------------------------------------------------------------------------

interface PgError {
  code?: string;
  constraint?: string;
  message?: string;
  detail?: string;
}

/**
 * Violação de invariante do banco → erro acionável.
 *
 * A mensagem das nossas triggers já é escrita para humano ("soma de fracao
 * ideal = 0.600000 ... exigido exatamente 1"), então ela é repassada. O que se
 * acrescenta é o `code` estável, que a tela usa para destacar o campo certo.
 */
function traduzir(err: unknown): never {
  const pg = err as PgError;
  const constraint = pg.constraint ?? '';
  const mensagem = pg.message ?? 'violação de invariante';

  const porConstraint: Record<string, { code: string; texto: string }> = {
    ck_party_document: {
      code: 'DOCUMENTO_INVALIDO',
      texto: 'CPF ou CNPJ com dígito verificador inválido',
    },
    uq_party_tax: {
      code: 'DOCUMENTO_DUPLICADO',
      texto: 'já existe uma pessoa com este documento nesta organização',
    },
    uq_property_code: { code: 'CODIGO_DUPLICADO', texto: 'já existe um imóvel com este código' },
    uq_property_unit_code: {
      code: 'CODIGO_DUPLICADO',
      texto: 'já existe uma unidade com este código neste imóvel',
    },
    uq_contract_code: { code: 'CODIGO_DUPLICADO', texto: 'já existe um contrato com este código' },
    ck_lease_readjust_legal: {
      code: 'PERIODICIDADE_VEDADA',
      texto:
        'periodicidade de reajuste inferior a doze meses é vedada pela Lei 10.192/2001, art. 28',
    },
    ex_guarantee_art37: {
      code: 'GARANTIA_CUMULADA',
      texto: 'o art. 37 da Lei 8.245/91 veda mais de uma modalidade de garantia no mesmo período',
    },
    ex_ownership_overlap: {
      code: 'TITULARIDADE_SOBREPOSTA',
      texto: 'já existe titularidade da mesma natureza vigente no período informado',
    },
    ck_contract_target: {
      code: 'UNIDADE_OBRIGATORIA',
      texto: 'contrato de locação exige unidade: o vínculo é com a unidade locável, não com o imóvel',
    },
  };

  const conhecido = porConstraint[constraint];
  if (conhecido) {
    throw new UnprocessableEntityException({ code: conhecido.code, message: conhecido.texto });
  }
  // Triggers de invariante — fração ideal, soma de beneficiários, partida
  // dobrada — levantam `check_violation` (23514) SEM nome de constraint, porque
  // a regra é agregada e não cabe num CHECK de linha. É por isso que o teste
  // deste caminho existe: a diferença entre 23514-com-constraint e
  // 23514-sem-constraint é o que separa "campo errado" de "conjunto errado", e
  // errar isso devolve 500 numa recusa que o banco soube explicar em português.
  if (pg.code === 'P0001' || (pg.code === '23514' && !constraint)) {
    throw new UnprocessableEntityException({ code: 'INVARIANTE_VIOLADA', message: mensagem });
  }
  if (pg.code === '23503') {
    throw new UnprocessableEntityException({
      code: 'REFERENCIA_INEXISTENTE',
      message: 'um dos registros referenciados não existe',
      detail: pg.detail,
    });
  }
  if (pg.code === '23505') {
    throw new ConflictException({ code: 'DUPLICADO', message: mensagem });
  }
  throw err as Error;
}

async function traduzindo<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return traduzir(err);
  }
}

/** Centavos chegam como string — `number` em dinheiro é defeito crítico (§3.3.1). */
function cents(value: unknown, campo: string): string {
  // Sem o `typeof`, um objeto vindo do corpo JSON viraria "[object Object]" e
  // cairia no regex como valor inválido — certo por acidente. Explícito, a
  // recusa continua certa quando o regex mudar.
  const texto =
    typeof value === 'number' || typeof value === 'bigint'
      ? value.toString()
      : typeof value === 'string'
        ? value.trim()
        : '';
  if (!/^-?\d+$/.test(texto)) {
    throw new BadRequestException({
      code: 'VALOR_INVALIDO',
      message: `${campo} deve ser um inteiro em centavos (ex.: 112000 para R$ 1.120,00)`,
    });
  }
  return texto;
}

function exigir<T>(value: T | undefined | null, campo: string): T {
  if (value === undefined || value === null || value === '') {
    throw new BadRequestException({ code: 'CAMPO_OBRIGATORIO', message: `${campo} é obrigatório` });
  }
  return value;
}

// ---------------------------------------------------------------------------

export interface PartyInput {
  kind: 'pf' | 'pj';
  taxId: string;
  legalName: string;
  tradeName?: string;
  taxRegime?: 'pf' | 'simples' | 'presumido' | 'real' | 'isento';
  address?: Record<string, unknown>;
  contacts?: unknown[];
  bankAccounts?: unknown[];
  qualification?: Record<string, unknown>;
}

export interface PropertyInput {
  code: string;
  typology: string;
  regimeTitularidade: string;
  registryNumber?: string;
  registryOffice?: string;
  jurisdiction?: string;
  municipalReg?: string;
  address?: Record<string, unknown>;
  /** Conveniência: um imóvel sem unidade não recebe contrato (§4.3). */
  unit?: { code: string; label?: string; floor?: string; leasableAreaM2?: string };
}

export interface ContractInput {
  code: string;
  legalEntityId: string;
  propertyUnitId: string;
  validFrom: string;
  validTo: string;
  terms: {
    baseRentCents: string | number;
    purpose: 'residencial' | 'nao_residencial';
    dueDay: number;
    indexCode?: string;
    readjustPeriodMonths?: number;
    indexLagMonths?: number;
    deflationFloor?: boolean;
    roundingPolicy?: string;
    latePenaltyPercent?: string;
    lateInterestMonthPct?: string;
    graceDays?: number;
    activitySector?: string;
    autoRenew?: boolean;
  };
  parties?: Array<{ partyId: string; role: string }>;
  beneficiaries?: Array<{
    partyId?: string;
    legalEntityId?: string;
    distributionKind: 'fracao_ideal' | 'percentual' | 'valor_fixo';
    percent?: string;
    fixedCents?: string;
    receivesResidual?: boolean;
    taxRegime: string;
  }>;
}

@Injectable()
export class RegistryService {
  constructor(@Inject(Database) private readonly db: Database) {}

  // -- Entidades titulares (§4.1) -------------------------------------------

  listLegalEntities(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT id, legal_name, tax_id, kind FROM app.legal_entity
          WHERE deleted_at IS NULL ORDER BY legal_name`,
      ),
    );
  }

  /** Índices disponíveis — a tela de contrato precisa oferecer só o que existe. */
  listIndices(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT i.code, i.name, i.source,
                (SELECT count(*) FROM app.index_publication p WHERE p.economic_index_id = i.id)::text
                  AS publicacoes
           FROM app.economic_index i ORDER BY i.code`,
      ),
    );
  }

  // -- Pessoas (§4.2, P-01) -------------------------------------------------

  listParties(req: RequestWithTenant, q?: string): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT p.id, p.kind, p.tax_id, p.legal_name, p.trade_name, p.tax_regime,
                p.address, p.is_synthetic, p.created_at,
                COALESCE(
                  (SELECT array_agg(DISTINCT cp.role ORDER BY cp.role)
                     FROM app.contract_party cp
                    WHERE cp.party_id = p.id AND cp.deleted_at IS NULL),
                  ARRAY[]::text[]) AS papeis
           FROM app.party p
          WHERE p.deleted_at IS NULL
            AND ($1::text IS NULL
                 OR p.legal_name ILIKE '%' || $1 || '%'
                 OR p.tax_id ILIKE '%' || $1 || '%')
          ORDER BY p.legal_name
          LIMIT 200`,
        [q?.trim() || null],
      ),
    );
  }

  createParty(req: RequestWithTenant, body: PartyInput): Promise<unknown> {
    const tenant = requireTenant(req);
    const kind = exigir(body?.kind, 'kind');
    if (kind !== 'pf' && kind !== 'pj') {
      throw new BadRequestException({ code: 'TIPO_INVALIDO', message: 'kind deve ser pf ou pj' });
    }
    // Só dígitos: a máscara é da tela, o documento é do domínio. Guardar
    // "529.982.247-25" e "52998224725" como registros distintos é o caminho
    // para o duplicado que a P-01 existe para eliminar.
    const taxId = String(exigir(body.taxId, 'taxId')).replace(/\D/g, '');
    const legalName = String(exigir(body.legalName, 'legalName')).trim();

    return traduzindo(() =>
      this.db.withTenant(tenant, (tx) =>
        tx.one(
          `INSERT INTO app.party
             (organization_id, kind, tax_id, legal_name, trade_name, tax_regime,
              address, contacts, bank_accounts, qualification, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11)
           RETURNING id, kind, tax_id, legal_name`,
          [
            tenant.organizationId, kind, taxId, legalName, body.tradeName ?? null,
            body.taxRegime ?? (kind === 'pf' ? 'pf' : null),
            JSON.stringify(body.address ?? {}), JSON.stringify(body.contacts ?? []),
            JSON.stringify(body.bankAccounts ?? []), JSON.stringify(body.qualification ?? {}),
            tenant.userId ?? null,
          ],
        ),
      ),
    );
  }

  // -- Imóveis e unidades (§4.3, P-02) --------------------------------------

  listProperties(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT p.id, p.code, p.typology, p.regime_titularidade, p.operational_status,
                p.registry_number, p.address,
                count(u.id)::text AS unidades,
                count(u.id) FILTER (WHERE u.status = 'vago')::text AS vagas
           FROM app.property p
           LEFT JOIN app.property_unit u ON u.property_id = p.id AND u.deleted_at IS NULL
          WHERE p.deleted_at IS NULL
          GROUP BY p.id
          ORDER BY p.code`,
      ),
    );
  }

  /** Unidades locáveis — é a elas que o contrato se vincula, não ao imóvel. */
  listUnits(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT u.id, u.code AS unit_code, u.label, u.status, u.leasable_area_m2::text,
                p.id AS property_id, p.code AS property_code, p.typology
           FROM app.property_unit u
           JOIN app.property p ON p.id = u.property_id
          WHERE u.deleted_at IS NULL AND p.deleted_at IS NULL
          ORDER BY p.code, u.code`,
      ),
    );
  }

  createProperty(req: RequestWithTenant, body: PropertyInput): Promise<unknown> {
    const tenant = requireTenant(req);
    const code = String(exigir(body?.code, 'code')).trim();
    exigir(body.typology, 'typology');
    exigir(body.regimeTitularidade, 'regimeTitularidade');

    return traduzindo(() =>
      this.db.withTenant(tenant, async (tx) => {
        const property = await tx.one<{ id: string; code: string }>(
          `INSERT INTO app.property
             (organization_id, code, registry_number, registry_office, jurisdiction,
              municipal_reg, address, typology, regime_titularidade, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
           RETURNING id, code`,
          [
            tenant.organizationId, code, body.registryNumber ?? null, body.registryOffice ?? null,
            body.jurisdiction ?? null, body.municipalReg ?? null,
            JSON.stringify(body.address ?? {}), body.typology, body.regimeTitularidade,
            tenant.userId ?? null,
          ],
        );

        // P-02: o imóvel tem vida própria e pode existir vago. Mas contrato
        // vincula-se a UNIDADE (§4.3), então um imóvel sem nenhuma unidade é
        // um imóvel que nunca recebe contrato. Criar a primeira aqui evita que
        // o cadastro pareça completo e não seja.
        const unit = await tx.one<{ id: string; code: string }>(
          `INSERT INTO app.property_unit
             (organization_id, property_id, code, label, floor, leasable_area_m2, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING id, code`,
          [
            tenant.organizationId, property.id, body.unit?.code?.trim() || 'única',
            body.unit?.label ?? null, body.unit?.floor ?? null,
            body.unit?.leasableAreaM2 ?? null, tenant.userId ?? null,
          ],
        );
        return { propertyId: property.id, code: property.code, unitId: unit.id, unitCode: unit.code };
      }),
    );
  }

  createUnit(
    req: RequestWithTenant,
    propertyId: string,
    body: { code: string; label?: string; floor?: string; leasableAreaM2?: string },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    const code = String(exigir(body?.code, 'code')).trim();
    return traduzindo(() =>
      this.db.withTenant(tenant, async (tx) => {
        await this.exigirImovel(tx, propertyId);
        return tx.one(
          `INSERT INTO app.property_unit
             (organization_id, property_id, code, label, floor, leasable_area_m2, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING id, code, status`,
          [
            tenant.organizationId, propertyId, code, body.label ?? null, body.floor ?? null,
            body.leasableAreaM2 ?? null, tenant.userId ?? null,
          ],
        );
      }),
    );
  }

  /**
   * Titularidade com fração ideal (§4.3, C-05).
   *
   * A soma = 1 é verificada pela trigger no COMMIT, e vale POR NATUREZA — é o
   * que permite cadastrar nu-proprietário e usufrutuário sobre o mesmo imóvel
   * sem que a soma estoure.
   */
  createOwnership(
    req: RequestWithTenant,
    propertyId: string,
    body: {
      titulares: Array<{
        partyId?: string;
        legalEntityId?: string;
        idealFraction: string;
        nature?: string;
      }>;
      validFrom: string;
      validTo?: string;
    },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    const titulares = body?.titulares ?? [];
    if (titulares.length === 0) {
      throw new BadRequestException({
        code: 'CAMPO_OBRIGATORIO',
        message: 'informe ao menos um titular',
      });
    }
    const validFrom = String(exigir(body.validFrom, 'validFrom'));

    return traduzindo(() =>
      this.db.withTenant(tenant, async (tx) => {
        await this.exigirImovel(tx, propertyId);
        const criados: unknown[] = [];
        for (const t of titulares) {
          criados.push(
            await tx.one(
              `INSERT INTO app.ownership
                 (organization_id, property_id, party_id, legal_entity_id, nature,
                  ideal_fraction, valid_range, created_by)
               VALUES ($1,$2,$3,$4,$5,$6, daterange($7::date, $8::date, '[)'), $9)
               RETURNING id, ideal_fraction::text, nature`,
              [
                tenant.organizationId, propertyId, t.partyId ?? null, t.legalEntityId ?? null,
                t.nature ?? 'plena', t.idealFraction, validFrom, body.validTo ?? null,
                tenant.userId ?? null,
              ],
            ),
          );
        }
        return { propertyId, titulares: criados };
      }),
    );
  }

  // -- Contratos (§4.4) -----------------------------------------------------

  listContracts(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT c.id, c.code, c.kind, c.state,
                to_char(lower(c.valid_range),'YYYY-MM-DD') AS valid_from,
                to_char(upper(c.valid_range),'YYYY-MM-DD') AS valid_to,
                lt.current_rent_cents::text, lt.index_code, lt.due_day, lt.purpose,
                pu.code AS unit_code, pr.code AS property_code,
                (SELECT p.legal_name FROM app.contract_party cp
                   JOIN app.party p ON p.id = cp.party_id
                  WHERE cp.contract_id = c.id AND cp.role = 'locatario'
                    AND cp.deleted_at IS NULL LIMIT 1) AS tenant_name,
                (SELECT count(*) FROM app.field_value fv
                  WHERE fv.entity = 'contract' AND fv.entity_id = c.id
                    AND fv.criticality = 'blocking' AND fv.verified_at IS NULL)::text
                  AS blocking_pendentes
           FROM app.contract c
           LEFT JOIN app.lease_terms lt ON lt.contract_id = c.id
           LEFT JOIN app.property_unit pu ON pu.id = c.property_unit_id
           LEFT JOIN app.property pr ON pr.id = c.property_id
          WHERE c.deleted_at IS NULL
          ORDER BY c.code`,
      ),
    );
  }

  /**
   * Cria o contrato em `rascunho` — sempre, sem exceção.
   *
   * A FSM da §6.2 é quem leva daqui a `vigente`, e ela exige análise cadastral,
   * garantia aprovada, campos `blocking` verificados e documento assinado.
   * Permitir que o cadastro já nasça vigente contornaria todas essas guardas
   * pela porta dos fundos — que é exatamente o que o Aceite 3 existe para
   * impedir.
   */
  createContract(req: RequestWithTenant, body: ContractInput): Promise<unknown> {
    const tenant = requireTenant(req);
    const code = String(exigir(body?.code, 'code')).trim();
    const legalEntityId = String(exigir(body.legalEntityId, 'legalEntityId'));
    const unitId = String(exigir(body.propertyUnitId, 'propertyUnitId'));
    const validFrom = String(exigir(body.validFrom, 'validFrom'));
    const validTo = String(exigir(body.validTo, 'validTo'));
    const terms = exigir(body.terms, 'terms');
    const baseRent = cents(exigir(terms.baseRentCents, 'terms.baseRentCents'), 'terms.baseRentCents');
    const purpose = exigir(terms.purpose, 'terms.purpose');
    const dueDay = Number(exigir(terms.dueDay, 'terms.dueDay'));

    if (terms.indexCode && !terms.readjustPeriodMonths) {
      // Melhor recusar aqui do que deixar o banco recusar por NULL: a mensagem
      // fica sobre a cláusula que falta, não sobre a coluna.
      throw new BadRequestException({
        code: 'PERIODICIDADE_AUSENTE',
        message: 'contrato com índice de reajuste exige a periodicidade em meses (mínimo 12)',
      });
    }

    return traduzindo(() =>
      this.db.withTenant(tenant, async (tx) => {
        const unit = await tx.maybeOne<{ id: string; property_id: string }>(
          `SELECT id, property_id FROM app.property_unit
            WHERE id = $1 AND deleted_at IS NULL`,
          [unitId],
        );
        if (!unit) throw new NotFoundException(`unidade ${unitId} não encontrada`);

        const contract = await tx.one<{ id: string; code: string; state: string }>(
          `INSERT INTO app.contract
             (organization_id, legal_entity_id, code, kind, property_unit_id, property_id,
              state, valid_range, created_by)
           VALUES ($1,$2,$3,'lease',$4,$5,'rascunho', daterange($6::date,$7::date,'[)'), $8)
           RETURNING id, code, state`,
          [
            tenant.organizationId, legalEntityId, code, unit.id, unit.property_id,
            validFrom, validTo, tenant.userId ?? null,
          ],
        );

        await tx.query(
          `INSERT INTO app.lease_terms
             (organization_id, contract_id, base_rent_cents, current_rent_cents, index_code,
              readjust_period_months, index_lag_months, deflation_floor, rounding_policy,
              due_day, grace_days, late_penalty_percent, late_interest_month_pct,
              purpose, activity_sector, auto_renew)
           VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            tenant.organizationId, contract.id, baseRent, terms.indexCode ?? null,
            terms.readjustPeriodMonths ?? null, terms.indexLagMonths ?? 2,
            terms.deflationFloor ?? true, terms.roundingPolicy ?? 'half_up',
            dueDay, terms.graceDays ?? 0, terms.latePenaltyPercent ?? '10',
            terms.lateInterestMonthPct ?? '1', purpose, terms.activitySector ?? null,
            terms.autoRenew ?? false,
          ],
        );

        for (const p of body.parties ?? []) {
          await tx.query(
            `INSERT INTO app.contract_party (organization_id, contract_id, party_id, role, created_by)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
            [tenant.organizationId, contract.id, p.partyId, p.role, tenant.userId ?? null],
          );
        }

        for (const b of body.beneficiaries ?? []) {
          await tx.query(
            `INSERT INTO app.contract_beneficiary
               (organization_id, contract_id, party_id, legal_entity_id, distribution_kind,
                percent, fixed_cents, receives_residual, tax_regime, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              tenant.organizationId, contract.id, b.partyId ?? null, b.legalEntityId ?? null,
              b.distributionKind, b.percent ?? null, b.fixedCents ?? null,
              b.receivesResidual ?? false, b.taxRegime, tenant.userId ?? null,
            ],
          );
        }

        // A unidade passa a locada só quando o contrato fica vigente — aqui ele
        // é rascunho, e marcar agora produziria vacância subdeclarada (P-14).
        return {
          contractId: contract.id,
          code: contract.code,
          state: contract.state,
          proximoPasso:
            'o contrato nasce em rascunho; a transição para vigente exige as guardas da §6.2 ' +
            '(análise, garantia, campos blocking verificados e documento assinado)',
        };
      }),
    );
  }

  private async exigirImovel(tx: Tx, propertyId: string): Promise<void> {
    const row = await tx.maybeOne<{ id: string }>(
      'SELECT id FROM app.property WHERE id = $1 AND deleted_at IS NULL',
      [propertyId],
    );
    if (!row) throw new NotFoundException(`imóvel ${propertyId} não encontrado`);
  }
}

// ---------------------------------------------------------------------------

@Controller()
export class RegistryController {
  constructor(@Inject(RegistryService) private readonly service: RegistryService) {}

  @Get('legal-entities')
  legalEntities(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listLegalEntities(req);
  }

  @Get('indices')
  indices(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listIndices(req);
  }

  @Get('parties')
  parties(@Req() req: RequestWithTenant, @Query('q') q?: string): Promise<unknown[]> {
    return this.service.listParties(req, q);
  }

  @Post('parties')
  createParty(@Req() req: RequestWithTenant, @Body() body: PartyInput): Promise<unknown> {
    return this.service.createParty(req, body);
  }

  @Get('properties')
  properties(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listProperties(req);
  }

  @Post('properties')
  createProperty(@Req() req: RequestWithTenant, @Body() body: PropertyInput): Promise<unknown> {
    return this.service.createProperty(req, body);
  }

  @Get('property-units')
  units(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listUnits(req);
  }

  @Post('properties/:id/units')
  createUnit(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { code: string; label?: string; floor?: string; leasableAreaM2?: string },
  ): Promise<unknown> {
    return this.service.createUnit(req, id, body);
  }

  @Post('properties/:id/ownership')
  createOwnership(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body()
    body: {
      titulares: Array<{
        partyId?: string;
        legalEntityId?: string;
        idealFraction: string;
        nature?: string;
      }>;
      validFrom: string;
      validTo?: string;
    },
  ): Promise<unknown> {
    return this.service.createOwnership(req, id, body);
  }

  @Get('contracts')
  contracts(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listContracts(req);
  }

  @Post('contracts')
  createContract(@Req() req: RequestWithTenant, @Body() body: ContractInput): Promise<unknown> {
    return this.service.createContract(req, body);
  }
}
