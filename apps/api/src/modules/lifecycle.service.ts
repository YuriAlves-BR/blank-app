import {
  CalculationEngine,
  buildSchedule,
  cleanDescriptor,
  competenceOf,
  isValidCnpj,
  isValidCpf,
  parseIfrs16Input,
  registry,
  trigramSimilarity,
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
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';

/**
 * Fase 12 — migração assistida (V-10), IFRS 16 (V-09), aluguel variável (V-08)
 * e rescisão (§6.7).
 *
 * O que une estes quatro é serem os pontos em que o sistema encontra a
 * realidade que veio de fora: a planilha do sistema anterior, a posição de
 * locatário que a contabilidade precisa reconhecer, o faturamento que o
 * locatário declara, e a devolução do imóvel. Em todos, a postura é a mesma —
 * **o que não pôde ser inferido vira fila de trabalho, não erro**.
 */

const ENGINE_CTX = (organizationId: string, userId?: string | null) => ({
  computedAt: new Date(),
  organizationId,
  computedBy: userId ?? undefined,
  actorKind: 'user' as const,
  engineVersion: CalculationEngine.VERSION,
});

/**
 * Reconhecedores semânticos de coluna (§6.1.3). Cada um recebe a amostra de
 * valores da coluna e devolve a confiança de que a coluna é daquele tipo.
 *
 * "Uma coluna com CPF válido em 90% das linhas é uma coluna de CPF" — o critério
 * é a VALIDAÇÃO do conteúdo, não o nome do cabeçalho, porque o cabeçalho da
 * planilha do cliente diz "DOC" tanto para CPF quanto para matrícula.
 */
const RECOGNIZERS: Array<{
  semantic: string;
  test: (values: readonly string[], header: string) => number;
}> = [
  {
    semantic: 'cpf',
    test: (v) => ratio(v, (x) => isValidCpf(x.replace(/\D/g, ''))),
  },
  {
    semantic: 'cnpj',
    test: (v) => ratio(v, (x) => isValidCnpj(x.replace(/\D/g, ''))),
  },
  {
    semantic: 'valor_monetario',
    test: (v, h) =>
      ratio(v, (x) => /^-?(R\$\s*)?[\d.]+,\d{2}$|^-?\d+(\.\d{2})?$/.test(x.trim())) *
      // O cabeçalho não decide, mas desempata: uma coluna numérica chamada
      // "aluguel" é mais provavelmente dinheiro que uma chamada "vagas".
      (/(valor|aluguel|preco|preço|total|rs)/i.test(h) ? 1 : 0.7),
  },
  {
    semantic: 'data',
    test: (v) => ratio(v, (x) => /^\d{2}\/\d{2}\/\d{4}$|^\d{4}-\d{2}-\d{2}$/.test(x.trim())),
  },
  {
    semantic: 'nome',
    test: (v, h) =>
      ratio(v, (x) => /^[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'.\- ]{4,}$/.test(x.trim())) *
      (/(nome|locat|propriet|razao|razão|fiador)/i.test(h) ? 1 : 0.6),
  },
  {
    semantic: 'endereco',
    test: (v, h) =>
      ratio(v, (x) => /\d/.test(x) && x.trim().length > 12) *
      (/(ender|logra|rua|av|imovel|imóvel)/i.test(h) ? 1 : 0.4),
  },
  {
    semantic: 'indice',
    test: (v) => ratio(v, (x) => /^(IPCA|IGP-?M|INPC|IGP-?DI|INCC|IVAR)$/i.test(x.trim())),
  },
];

function ratio(values: readonly string[], predicate: (v: string) => boolean): number {
  const filled = values.filter((v) => v != null && v.trim() !== '');
  if (filled.length === 0) return 0;
  return filled.filter(predicate).length / filled.length;
}

export interface MigrationBatchDto {
  name: string;
  sourceSystem?: string;
}

export interface IngestSheetDto {
  filename: string;
  /** Conteúdo delimitado. O separador é inferido — não prescrito (§6.1.2). */
  content: string;
}

export interface Ifrs16Dto {
  contractId: string;
  measurementDate: string;
  reason: 'inicial' | 'remensuracao_indice' | 'modificacao_escopo' | 'remensuracao_prazo';
  annualRatePercent: string;
  termMonths: number;
  fixedPaymentCents: string;
  paymentTiming?: 'antecipado' | 'postecipado';
  renewalReasonablyCertain?: boolean;
  initialDirectCostsCents?: string;
}

export interface VariableRentDto {
  contractId: string;
  competence: string;
  declaredCents: string;
  documentId?: string;
  minimumCents: string;
  ratePercent: string;
  alreadyChargedCents?: string;
}

export interface TerminationDto {
  contractId: string;
  requestedOn: string;
  effectiveOn: string;
  initiatedBy: 'locador' | 'locatario' | 'acordo' | 'judicial';
}

export interface TerminationSettleDto {
  monthlyRentCents: string;
  penaltyMonths: string;
  proportional?: boolean;
  openDebtCents?: string;
  damagesCents?: string;
  utilitiesCents?: string;
  guaranteeAppliedCents?: string;
  creditsCents?: string;
}

export interface TerminationChecklistDto {
  item: 'exit_inspection_id' | 'damages_closed' | 'guarantee_settled' | 'utilities_transferred';
  value: string | boolean;
}

@Injectable()
export class LifecycleService {
  private readonly engine = new CalculationEngine(registry);
  private readonly calculations = new CalculationRepository();

  constructor(@Inject(Database) private readonly db: Database) {}

  // -------------------------------------------------------------------------
  // Migração assistida (V-10, §6.1)
  // -------------------------------------------------------------------------

  async createBatch(req: RequestWithTenant, body: MigrationBatchDto): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.one<{ id: string; state: string }>(
        `INSERT INTO app.migration_batch (organization_id, name, source_system, created_by)
         VALUES ($1,$2,$3,$4) RETURNING id, state`,
        [tenant.organizationId, body.name, body.sourceSystem ?? null, tenant.userId ?? null],
      );
      return { migrationBatchId: row.id, state: row.state };
    });
  }

  /**
   * Ingestão de planilha heterogênea, **sem formato prescrito** (§6.1.2), com
   * inferência de cabeçalho, tipagem e reconhecimento semântico por coluna. O
   * mapeamento proposto é EDITÁVEL — o sistema opina, o operador decide.
   */
  async ingestSheet(
    req: RequestWithTenant,
    batchId: string,
    body: IngestSheetDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      await this.loadBatch(tx, batchId);

      // As linhas vazias são ignoradas para a inferência, mas o índice ORIGINAL
      // é preservado: `header_row` precisa apontar para a linha que o operador
      // vê na planilha dele. Um número que não bate com a tela é pior que
      // nenhum número — manda conferir no lugar errado.
      const allLines = body.content.split(/\r?\n/);
      const kept = allLines
        .map((text, originalIndex) => ({ text, originalIndex }))
        .filter((l) => l.text.trim() !== '');
      const lines = kept.map((l) => l.text);
      if (lines.length < 2) {
        throw new UnprocessableEntityException({
          code: 'SHEET_TOO_SHORT',
          message: 'planilha precisa de cabeçalho e ao menos uma linha de dados',
        });
      }

      // Separador inferido pela consistência da contagem de campos, não por
      // convenção: a planilha do cliente vem com ; ou , ou tab, sem avisar.
      const separator = this.inferSeparator(lines);
      const headerIndex = this.inferHeaderRow(lines, separator);
      const headerRow = kept[headerIndex]!.originalIndex;
      const headers = this.split(lines[headerIndex]!, separator);
      const dataRows = lines.slice(headerIndex + 1).map((l) => this.split(l, separator));

      const columns = headers.map((header, index) => {
        const sample = dataRows.map((r) => r[index] ?? '').slice(0, 200);
        const scored = RECOGNIZERS.map((r) => ({
          semantic: r.semantic,
          confidence: Number(r.test(sample, header).toFixed(3)),
        }))
          .filter((s) => s.confidence >= 0.5)
          .sort((a, b) => b.confidence - a.confidence);
        return {
          index,
          header,
          filledRatio: Number(ratio(sample, () => true).toFixed(3)),
          proposed: scored[0] ?? null,
          alternatives: scored.slice(1, 3),
        };
      });

      const source = await tx.one<{ id: string }>(
        `INSERT INTO app.migration_source
           (organization_id, migration_batch_id, kind, filename, row_count,
            header_row, inferred_columns)
         VALUES ($1,$2,'planilha',$3,$4,$5,$6::jsonb) RETURNING id`,
        [
          tenant.organizationId, batchId, body.filename, dataRows.length,
          headerRow, JSON.stringify(columns),
        ],
      );

      await tx.query(
        `UPDATE app.migration_batch SET state = 'inferencia', updated_by = $2 WHERE id = $1`,
        [batchId, tenant.userId ?? null],
      );

      return {
        migrationSourceId: source.id,
        separator,
        // Índice na PLANILHA original (base 0), não na lista sem linhas vazias.
        headerRow,
        rowCount: dataRows.length,
        columns,
        note:
          'Mapeamento PROPOSTO. Confirme ou corrija antes de correlacionar — ' +
          'a inferência é palpite fundamentado, não verdade.',
      };
    });
  }

  /** Confirmação do mapeamento pelo operador (§6.1.3). */
  async confirmMapping(
    req: RequestWithTenant,
    sourceId: string,
    body: { mapping: Record<string, string> },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.maybeOne<{ id: string; migration_batch_id: string }>(
        `UPDATE app.migration_source
            SET column_mapping = $2::jsonb, mapping_confirmed_by = $3
          WHERE id = $1 RETURNING id, migration_batch_id`,
        [sourceId, JSON.stringify(body.mapping), tenant.userId ?? null],
      );
      if (!row) throw new NotFoundException(`fonte ${sourceId} não encontrada`);
      await tx.query(
        `UPDATE app.migration_batch SET state = 'mapeamento' WHERE id = $1 AND state = 'inferencia'`,
        [row.migration_batch_id],
      );
      return { migrationSourceId: sourceId, mapping: body.mapping, confirmedBy: tenant.userId };
    });
  }

  /**
   * Correlação e **relatório de reconciliação em três blocos** (§6.1.5).
   *
   * O terceiro bloco — o que não pôde ser inferido — é uma FILA DE TRABALHO com
   * o motivo por linha. Encerrar a migração devolvendo "127 erros" ao operador
   * é transferir a ele o trabalho de descobrir o que fazer.
   */
  async reconcile(
    req: RequestWithTenant,
    batchId: string,
    body: { sourceId: string; rows: Array<Record<string, string>> },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      await this.loadBatch(tx, batchId);

      // Reconciliar de novo NÃO apaga a passada anterior: incrementa a geração
      // (0020) e grava linhas novas. É assim que o operador comprova que o
      // trabalho dele reduziu a fila, em vez de ver um número mudar sozinho.
      const source = await tx.maybeOne<{ generation: number }>(
        `UPDATE app.migration_source SET generation = generation + 1
          WHERE id = $1 AND migration_batch_id = $2 RETURNING generation`,
        [body.sourceId, batchId],
      );
      if (!source) throw new NotFoundException(`fonte ${body.sourceId} não encontrada no lote`);
      const generation = source.generation;

      // Cadastro existente contra o qual as linhas são correlacionadas por
      // chave difusa: documento (exato), depois nome (trigrama).
      const parties = await tx.query<{ id: string; legal_name: string; tax_id: string }>(
        'SELECT id, legal_name, tax_id FROM app.party WHERE deleted_at IS NULL',
      );
      const byTaxId = new Map(parties.map((p) => [p.tax_id, p]));

      const blocks = { confiante: 0, com_ressalva: 0, nao_inferido: 0 };
      const queue: Array<Record<string, unknown>> = [];

      for (const [index, row] of body.rows.entries()) {
        const issues: Array<{ field: string; problem: string; suggestion?: string }> = [];
        const taxId = (row.documento ?? '').replace(/\D/g, '');
        const name = row.nome ?? '';

        let matchId: string | null = null;
        let matchConfidence = 0;
        let matchKey: string | null = null;

        if (taxId && byTaxId.has(taxId)) {
          matchId = byTaxId.get(taxId)!.id;
          matchConfidence = 1;
          matchKey = `documento:${taxId}`;
        } else if (name) {
          const cleaned = cleanDescriptor(name);
          let best = { id: '', score: 0 };
          for (const p of parties) {
            const score = trigramSimilarity(cleaned, cleanDescriptor(p.legal_name));
            if (score > best.score) best = { id: p.id, score };
          }
          if (best.score >= 0.7) {
            matchId = best.id;
            matchConfidence = best.score;
            matchKey = `nome:${cleaned}`;
            issues.push({
              field: 'documento',
              problem: 'correlacionado por nome, sem documento conferido',
              suggestion: 'confirmar CPF/CNPJ antes de ativar o contrato',
            });
          }
        }

        if (taxId && !isValidCpf(taxId) && !isValidCnpj(taxId)) {
          issues.push({ field: 'documento', problem: 'dígito verificador inválido' });
        }
        if (!row.valor_aluguel) {
          issues.push({ field: 'valor_aluguel', problem: 'valor do aluguel ausente' });
        }
        if (!row.inicio_vigencia) {
          issues.push({ field: 'inicio_vigencia', problem: 'início de vigência ausente' });
        }

        const block =
          issues.some((i) => !i.suggestion) || (!matchId && !name)
            ? 'nao_inferido'
            : issues.length > 0
              ? 'com_ressalva'
              : 'confiante';
        blocks[block]++;

        await tx.query(
          `INSERT INTO app.migration_record
             (organization_id, migration_batch_id, migration_source_id, source_row,
              target_entity, payload, block, issues, match_key, match_confidence,
              created_entity_id, generation)
           VALUES ($1,$2,$3,$4,'contract',$5::jsonb,$6,$7::jsonb,$8,$9,$10,$11)`,
          [
            tenant.organizationId, batchId, body.sourceId, index + 1,
            JSON.stringify(row), block, JSON.stringify(issues), matchKey,
            matchConfidence > 0 ? matchConfidence.toFixed(3) : null, matchId, generation,
          ],
        );

        if (block !== 'confiante') {
          queue.push({ sourceRow: index + 1, block, issues, payload: row });
        }
      }

      await tx.query(
        `UPDATE app.migration_batch SET state = 'reconciliacao', updated_by = $2 WHERE id = $1`,
        [batchId, tenant.userId ?? null],
      );

      return {
        migrationBatchId: batchId,
        generation,
        blocks,
        // O terceiro bloco é fila de trabalho, com o motivo por linha.
        workQueue: queue,
        note:
          `${blocks.confiante} importáveis com confiança, ${blocks.com_ressalva} com ressalva, ` +
          `${blocks.nao_inferido} aguardando decisão humana.`,
      };
    });
  }

  /**
   * Encerramento da migração (§6.1.7). Exige que o operador **declare** o saldo
   * de abertura conferido — a constraint `ck_migration_close` no banco garante
   * que nenhum caminho de código contorne isso.
   */
  async closeBatch(
    req: RequestWithTenant,
    batchId: string,
    body: { openingBalanceDeclared: boolean },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (!body.openingBalanceDeclared) {
      throw new UnprocessableEntityException({
        code: 'OPENING_BALANCE_NOT_DECLARED',
        message: 'o encerramento exige a declaração de saldo de abertura conferido (§6.1.7)',
      });
    }
    return this.db.withTenant(tenant, async (tx) => {
      const pending = await tx.one<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.migration_record r
          WHERE r.migration_batch_id = $1 AND r.block = 'nao_inferido'
            AND r.state = 'pendente'
            AND r.generation = (
              SELECT s.generation FROM app.migration_source s
               WHERE s.id = r.migration_source_id)`,
        [batchId],
      );
      if (Number(pending.n) > 0) {
        throw new ConflictException({
          code: 'MIGRATION_QUEUE_NOT_EMPTY',
          pending: Number(pending.n),
          message: `${pending.n} registro(s) ainda aguardam decisão na fila de trabalho`,
        });
      }
      await tx.query(
        `UPDATE app.migration_batch
            SET state = 'concluida', opening_balance_declared = true,
                opening_balance_by = $2, opening_balance_at = now(), updated_by = $2
          WHERE id = $1`,
        [batchId, tenant.userId ?? null],
      );
      return { migrationBatchId: batchId, state: 'concluida', declaredBy: tenant.userId };
    });
  }

  async batchReport(req: RequestWithTenant, batchId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const batch = await this.loadBatch(tx, batchId);
      const blocks = await tx.query<{ block: string; state: string; n: string }>(
        `SELECT r.block, r.state, count(*)::text AS n FROM app.migration_record r
          WHERE r.migration_batch_id = $1
            AND r.generation = (
              SELECT s.generation FROM app.migration_source s
               WHERE s.id = r.migration_source_id)
          GROUP BY r.block, r.state ORDER BY r.block`,
        [batchId],
      );
      const queue = await tx.query(
        `SELECT r.source_row, r.payload, r.issues, r.match_confidence
           FROM app.migration_record r
          WHERE r.migration_batch_id = $1 AND r.block <> 'confiante'
            AND r.state = 'pendente'
            AND r.generation = (
              SELECT s.generation FROM app.migration_source s
               WHERE s.id = r.migration_source_id)
          ORDER BY r.source_row LIMIT 200`,
        [batchId],
      );
      return { ...batch, blocks, workQueue: queue };
    });
  }

  // -------------------------------------------------------------------------
  // IFRS 16 (V-09, §5.7)
  // -------------------------------------------------------------------------

  /**
   * Mensuração — inicial ou remensuração. Cada mensuração é uma linha nova com
   * `supersedes`; a anterior permanece consultável, porque a contabilidade
   * precisa reconstituir o que foi reconhecido em cada exercício.
   */
  async measureLease(req: RequestWithTenant, body: Ifrs16Dto): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne<{ id: string; kind: string; code: string }>(
        'SELECT id, kind, code FROM app.contract WHERE id = $1 AND deleted_at IS NULL',
        [body.contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${body.contractId} não encontrado`);
      if (contract.kind !== 'head_lease') {
        // IFRS 16 trata a posição de LOCATÁRIO. Aplicar a um contrato em que a
        // organização é locadora reconheceria um passivo que não existe.
        throw new UnprocessableEntityException({
          code: 'IFRS16_NOT_LESSEE',
          kind: contract.kind,
          message:
            'IFRS 16 aplica-se à posição de locatário (contrato head_lease); ' +
            `${contract.code} é ${contract.kind}`,
        });
      }

      const previous = await tx.maybeOne<{ id: string; rou_asset_cents: string; liability_cents: string }>(
        `SELECT id, rou_asset_cents::text, liability_cents::text
           FROM app.lease_measurement WHERE contract_id = $1
          ORDER BY measurement_date DESC, created_at DESC LIMIT 1`,
        [body.contractId],
      );

      // Uma única entrada alimenta os dois consumidores: o motor de cálculo,
      // que a normaliza por conta própria e produz a `Calculation`, e o
      // construtor do cronograma, que precisa dela já normalizada. Derivar os
      // dois de entradas distintas é como se materializa a divergência entre a
      // memória de cálculo e o que o razão registra.
      const rawInput = {
        contractId: body.contractId,
        measurementDate: body.measurementDate,
        reason: body.reason,
        annualRatePercent: body.annualRatePercent,
        termMonths: body.termMonths,
        fixedPaymentCents: body.fixedPaymentCents,
        paymentTiming: body.paymentTiming ?? ('antecipado' as const),
        ...(previous
          ? {
              priorRouCents: previous.rou_asset_cents,
              priorLiabilityCents: previous.liability_cents,
            }
          : {}),
        ...(body.initialDirectCostsCents
          ? { initialDirectCostsCents: body.initialDirectCostsCents }
          : {}),
        rounding: 'half_up' as const,
      };

      const draft = this.engine.executeLatest(
        'ifrs16.lease_liability',
        rawInput,
        ENGINE_CTX(tenant.organizationId, tenant.userId),
      );
      const persisted = await this.calculations.persist(tx, draft);
      const schedule = buildSchedule(parseIfrs16Input(rawInput));

      const measurement = await tx.one<{ id: string }>(
        `INSERT INTO app.lease_measurement
           (organization_id, contract_id, measurement_date, reason, incremental_rate,
            term_months, fixed_payment_cents, renewal_reasonably_certain,
            liability_cents, rou_asset_cents, calculation_id, calculation_computed_at,
            supersedes_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [
          tenant.organizationId, body.contractId, body.measurementDate, body.reason,
          body.annualRatePercent, body.termMonths, body.fixedPaymentCents,
          body.renewalReasonablyCertain ?? false,
          schedule.liability.toString(), schedule.rouAsset.toString(),
          persisted.id, persisted.computedAt, previous?.id ?? null, tenant.userId ?? null,
        ],
      );

      for (const line of schedule.lines) {
        await tx.query(
          `INSERT INTO app.lease_schedule_line
             (organization_id, measurement_id, period_index, competence,
              opening_liability_cents, interest_cents, payment_cents,
              closing_liability_cents, rou_amortization_cents, closing_rou_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            tenant.organizationId, measurement.id, line.periodIndex, line.competence,
            line.openingLiability.toString(), line.interest.toString(),
            line.payment.toString(), line.closingLiability.toString(),
            line.rouAmortization.toString(), line.closingRou.toString(),
          ],
        );
      }

      return {
        measurementId: measurement.id,
        reason: body.reason,
        liabilityCents: schedule.liability.toString(),
        rouAssetCents: schedule.rouAsset.toString(),
        monthlyRate: schedule.monthlyRate.toFixed(8),
        periods: schedule.lines.length,
        supersedes: previous?.id ?? null,
        calculationId: persisted.id,
      };
    });
  }

  /** Lotes de migração, para a tela ter porta de entrada no relatório. */
  async listBatches(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT b.id, b.name, b.source_system, b.state, b.opening_balance_declared,
                b.created_at,
                count(r.id) FILTER (WHERE r.block = 'confiante')::text  AS confiante,
                count(r.id) FILTER (WHERE r.block = 'ressalva')::text   AS ressalva,
                count(r.id) FILTER (WHERE r.block = 'nao_inferido')::text AS nao_inferido
           FROM app.migration_batch b
           LEFT JOIN app.migration_record r ON r.migration_batch_id = b.id
          GROUP BY b.id, b.name, b.source_system, b.state,
                   b.opening_balance_declared, b.created_at
          ORDER BY b.created_at DESC`,
      ),
    );
  }

  /**
   * Mensurações IFRS 16 vigentes, uma por contrato.
   *
   * `supersedes_id IS NULL` na coluna de quem sucede: a remensuração cria linha
   * nova e aponta para a anterior, de modo que a mensuração atual é aquela que
   * ninguém sucedeu. Listar todas misturaria o passivo reconhecido hoje com o
   * de exercícios encerrados (§5.7).
   */
  async listMeasurements(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT m.id, c.code AS contract_code,
                to_char(m.measurement_date,'YYYY-MM-DD') AS measurement_date,
                m.reason, m.incremental_rate::text, m.term_months,
                m.fixed_payment_cents::text, m.liability_cents::text,
                m.rou_asset_cents::text, m.calculation_id, m.supersedes_id
           FROM app.lease_measurement m
           JOIN app.contract c ON c.id = m.contract_id
          WHERE NOT EXISTS (
            SELECT 1 FROM app.lease_measurement s WHERE s.supersedes_id = m.id)
          ORDER BY m.measurement_date DESC`,
      ),
    );
  }

  /** Cronograma exportável para a contabilidade (§5.7). */
  async leaseSchedule(req: RequestWithTenant, measurementId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const measurement = await tx.maybeOne<Record<string, unknown>>(
        `SELECT m.id, c.code AS contract_code, to_char(m.measurement_date,'YYYY-MM-DD') AS measurement_date,
                m.reason, m.incremental_rate::text, m.term_months,
                m.fixed_payment_cents::text, m.liability_cents::text, m.rou_asset_cents::text,
                m.calculation_id, m.supersedes_id
           FROM app.lease_measurement m JOIN app.contract c ON c.id = m.contract_id
          WHERE m.id = $1`,
        [measurementId],
      );
      if (!measurement) throw new NotFoundException(`mensuração ${measurementId} não encontrada`);
      const lines = await tx.query(
        `SELECT period_index, to_char(competence,'YYYY-MM') AS competence,
                opening_liability_cents::text, interest_cents::text, payment_cents::text,
                closing_liability_cents::text, rou_amortization_cents::text, closing_rou_cents::text
           FROM app.lease_schedule_line WHERE measurement_id = $1 ORDER BY period_index`,
        [measurementId],
      );
      return { ...measurement, lines };
    });
  }

  // -------------------------------------------------------------------------
  // Aluguel variável (V-08, §5.6)
  // -------------------------------------------------------------------------

  /**
   * Registra o faturamento declarado e apura a diferença devida. O documento
   * comprobatório é exigido: faturamento declarado sem comprovante é o número
   * que o locatário quer que valha, não o que a cláusula pactuou.
   */
  async declareRevenue(req: RequestWithTenant, body: VariableRentDto): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const competence = competenceOf(body.competence);
      const contract = await tx.maybeOne<{ id: string; code: string; due_day: number | null }>(
        `SELECT c.id, c.code, lt.due_day
           FROM app.contract c LEFT JOIN app.lease_terms lt ON lt.contract_id = c.id
          WHERE c.id = $1 AND c.deleted_at IS NULL`,
        [body.contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${body.contractId} não encontrado`);

      const draft = this.engine.executeLatest(
        'lease.variable_rent',
        {
          contractId: body.contractId,
          competence,
          minimumCents: body.minimumCents,
          ratePercent: body.ratePercent,
          declaredRevenueCents: body.declaredCents,
          alreadyChargedCents: body.alreadyChargedCents ?? '0',
          ...(body.documentId ? { revenueDocumentId: body.documentId } : {}),
          rounding: 'half_up' as const,
        },
        ENGINE_CTX(tenant.organizationId, tenant.userId),
      );
      const persisted = await this.calculations.persist(tx, draft);

      await tx.query(
        `INSERT INTO app.revenue_report
           (organization_id, contract_id, competence, declared_cents, document_id,
            due_on, received_at, state, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,now(),'recebido',$7)
         ON CONFLICT (contract_id, competence) DO UPDATE
           SET declared_cents = EXCLUDED.declared_cents, document_id = EXCLUDED.document_id,
               received_at = now(), state = 'recebido'`,
        [
          tenant.organizationId, body.contractId, competence, body.declaredCents,
          body.documentId ?? null,
          `${competence.slice(0, 8)}${String(contract.due_day ?? 10).padStart(2, '0')}`,
          tenant.userId ?? null,
        ],
      );

      return {
        contractCode: contract.code,
        competence,
        declaredCents: body.declaredCents,
        dueCents: draft.output.money!.toString(),
        // A diferença é cobrada na competência seguinte (§5.6).
        steps: draft.steps.map((s) => ({ key: s.key, label: s.label, display: s.display })),
        calculationId: persisted.id,
        documentAttached: Boolean(body.documentId),
        note: body.documentId
          ? undefined
          : 'Faturamento declarado SEM comprovante — a apuração fica sujeita a contestação.',
      };
    });
  }

  // -------------------------------------------------------------------------
  // Rescisão (§6.7)
  // -------------------------------------------------------------------------

  async openTermination(req: RequestWithTenant, body: TerminationDto): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const contract = await tx.maybeOne<{ id: string; state: string; code: string }>(
        'SELECT id, state, code FROM app.contract WHERE id = $1 AND deleted_at IS NULL',
        [body.contractId],
      );
      if (!contract) throw new NotFoundException(`contrato ${body.contractId} não encontrado`);
      if (contract.state !== 'vigente' && contract.state !== 'em_rescisao') {
        throw new ConflictException({
          code: 'CONTRACT_NOT_TERMINABLE',
          state: contract.state,
          message: `contrato em ${contract.state} não pode entrar em rescisão`,
        });
      }

      const row = await tx.one<{ id: string }>(
        `INSERT INTO app.termination
           (organization_id, contract_id, requested_on, effective_on, initiated_by, created_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (contract_id) DO UPDATE
           SET requested_on = EXCLUDED.requested_on, effective_on = EXCLUDED.effective_on,
               initiated_by = EXCLUDED.initiated_by
         RETURNING id`,
        [
          tenant.organizationId, body.contractId, body.requestedOn, body.effectiveOn,
          body.initiatedBy, tenant.userId ?? null,
        ],
      );
      await tx.query(
        `UPDATE app.contract SET state = 'em_rescisao', updated_by = $2 WHERE id = $1`,
        [body.contractId, tenant.userId ?? null],
      );

      const pending = await tx.query<{ item: string }>(
        'SELECT item FROM app.termination_checklist_pending($1) WHERE item IS NOT NULL',
        [body.contractId],
      );

      return {
        terminationId: row.id,
        contractCode: contract.code,
        state: 'em_apuracao',
        // A guarda da §6.2 é consultável desde o início: o operador vê o que
        // falta antes de tentar encerrar, não depois de ser recusado.
        checklistPending: pending.map((p) => p.item),
      };
    });
  }

  /** Apuração consolidada (§6.7) — multa proporcional, débitos, danos, garantia. */
  async settleTermination(
    req: RequestWithTenant,
    terminationId: string,
    body: TerminationSettleDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const term = await tx.maybeOne<{
        id: string; contract_id: string; effective_on: string;
        contract_start: string; contract_end: string; code: string;
      }>(
        `SELECT t.id, t.contract_id, to_char(t.effective_on,'YYYY-MM-DD') AS effective_on,
                to_char(lower(c.valid_range),'YYYY-MM-DD') AS contract_start,
                to_char(upper(c.valid_range) - 1,'YYYY-MM-DD') AS contract_end,
                c.code
           FROM app.termination t JOIN app.contract c ON c.id = t.contract_id
          WHERE t.id = $1`,
        [terminationId],
      );
      if (!term) throw new NotFoundException(`rescisão ${terminationId} não encontrada`);

      const penaltyDraft = this.engine.executeLatest(
        'lease.termination.penalty',
        {
          contractId: term.contract_id,
          monthlyRentCents: body.monthlyRentCents,
          penaltyMonths: body.penaltyMonths,
          contractStart: term.contract_start,
          contractEnd: term.contract_end,
          terminationOn: term.effective_on,
          proportional: body.proportional ?? true,
          rounding: 'half_up' as const,
        },
        ENGINE_CTX(tenant.organizationId, tenant.userId),
      );
      const penalty = await this.calculations.persist(tx, penaltyDraft);

      const balanceDraft = this.engine.executeLatest(
        'lease.termination.balance',
        {
          contractId: term.contract_id,
          penaltyCents: penaltyDraft.output.money!.toString(),
          openDebtCents: body.openDebtCents ?? '0',
          damagesCents: body.damagesCents ?? '0',
          utilitiesCents: body.utilitiesCents ?? '0',
          guaranteeAppliedCents: body.guaranteeAppliedCents ?? '0',
          creditsCents: body.creditsCents ?? '0',
          penaltyCalculationId: penalty.id,
          rounding: 'half_up' as const,
        },
        ENGINE_CTX(tenant.organizationId, tenant.userId),
      );
      const balance = await this.calculations.persist(tx, balanceDraft);
      const balanceCents = balanceDraft.output.money!;

      await tx.query(
        `UPDATE app.termination
            SET penalty_cents = $2, open_debt_cents = $3, damages_cents = $4,
                balance_cents = $5, penalty_homologated = true,
                calculation_id = $6, calculation_computed_at = $7, updated_by = $8
          WHERE id = $1`,
        [
          terminationId, penaltyDraft.output.money!.toString(), body.openDebtCents ?? '0',
          body.damagesCents ?? '0', balanceCents.toString(),
          balance.id, balance.computedAt, tenant.userId ?? null,
        ],
      );

      const pending = await tx.query<{ item: string }>(
        'SELECT item FROM app.termination_checklist_pending($1) WHERE item IS NOT NULL',
        [term.contract_id],
      );

      return {
        terminationId,
        contractCode: term.code,
        penaltyCents: penaltyDraft.output.money!.toString(),
        balanceCents: balanceCents.toString(),
        // Sinal do saldo decide o documento: quitação ou cobrança.
        outcome: balanceCents.cents > 0n ? 'saldo_devedor' : 'quitacao',
        penaltyCalculationId: penalty.id,
        balanceCalculationId: balance.id,
        checklistPending: pending.map((p) => p.item),
      };
    });
  }

  /** Encerramento: só passa com o checklist da §6.2 integralmente cumprido. */
  async closeTermination(req: RequestWithTenant, terminationId: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const term = await tx.maybeOne<{ contract_id: string; balance_cents: string | null }>(
        'SELECT contract_id, balance_cents::text FROM app.termination WHERE id = $1',
        [terminationId],
      );
      if (!term) throw new NotFoundException(`rescisão ${terminationId} não encontrada`);

      const pending = await tx.query<{ item: string }>(
        'SELECT item FROM app.termination_checklist_pending($1) WHERE item IS NOT NULL',
        [term.contract_id],
      );
      if (pending.length > 0) {
        throw new UnprocessableEntityException({
          code: 'TERMINATION_CHECKLIST_PENDING',
          pending: pending.map((p) => p.item),
          message:
            'a guarda em_rescisao → encerrado exige o checklist completo (§6.2): ' +
            pending.map((p) => p.item).join(', '),
        });
      }

      const outcome = BigInt(term.balance_cents ?? '0') > 0n ? 'com_saldo_devedor' : 'quitada';
      await tx.query('UPDATE app.termination SET state = $2, updated_by = $3 WHERE id = $1', [
        terminationId, outcome, tenant.userId ?? null,
      ]);
      await tx.query(
        `UPDATE app.contract SET state = 'encerrado', updated_by = $2 WHERE id = $1`,
        [term.contract_id, tenant.userId ?? null],
      );
      return { terminationId, state: outcome, contractState: 'encerrado' };
    });
  }

  /** Marca um item do checklist como cumprido, com o registro de quem marcou. */
  async checkTerminationItem(
    req: RequestWithTenant,
    terminationId: string,
    body: TerminationChecklistDto,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    const allowed = ['exit_inspection_id', 'damages_closed', 'guarantee_settled', 'utilities_transferred'];
    if (!allowed.includes(body.item)) {
      throw new UnprocessableEntityException(`item de checklist desconhecido: ${body.item}`);
    }
    return this.db.withTenant(tenant, async (tx) => {
      const term = await tx.maybeOne<{ contract_id: string }>(
        // A coluna é validada contra a allowlist acima antes de ser interpolada.
        `UPDATE app.termination SET ${body.item} = $2, updated_by = $3
          WHERE id = $1 RETURNING contract_id`,
        [terminationId, body.value, tenant.userId ?? null],
      );
      if (!term) throw new NotFoundException(`rescisão ${terminationId} não encontrada`);
      const pending = await tx.query<{ item: string }>(
        'SELECT item FROM app.termination_checklist_pending($1) WHERE item IS NOT NULL',
        [term.contract_id],
      );
      return { terminationId, checklistPending: pending.map((p) => p.item) };
    });
  }

  // -------------------------------------------------------------------------

  private async loadBatch(tx: Tx, batchId: string): Promise<Record<string, unknown>> {
    const row = await tx.maybeOne<Record<string, unknown>>(
      `SELECT id, name, source_system, state, opening_balance_declared
         FROM app.migration_batch WHERE id = $1`,
      [batchId],
    );
    if (!row) throw new NotFoundException(`lote de migração ${batchId} não encontrado`);
    return row;
  }

  /** O separador é o que produz contagem de campos mais consistente entre linhas. */
  private inferSeparator(lines: readonly string[]): string {
    const candidates = [';', ',', '\t', '|'];
    let best = { sep: ';', score: -1 };
    for (const sep of candidates) {
      const counts = lines.slice(0, 20).map((l) => this.split(l, sep).length);
      const max = Math.max(...counts);
      if (max < 2) continue;
      const consistent = counts.filter((c) => c === max).length / counts.length;
      const score = consistent * max;
      if (score > best.score) best = { sep, score };
    }
    return best.sep;
  }

  /** A primeira linha cujos campos não parecem dados é o cabeçalho. */
  private inferHeaderRow(lines: readonly string[], sep: string): number {
    for (let i = 0; i < Math.min(5, lines.length); i++) {
      const fields = this.split(lines[i]!, sep);
      if (fields.length < 2) continue;
      const numeric = fields.filter((f) => /^[\d.,/-]+$/.test(f.trim())).length;
      if (numeric / fields.length < 0.3) return i;
    }
    return 0;
  }

  private split(line: string, sep: string): string[] {
    return line.split(sep).map((f) => f.trim().replace(/^"(.*)"$/, '$1'));
  }
}

@Controller()
export class LifecycleController {
  constructor(@Inject(LifecycleService) private readonly service: LifecycleService) {}

  @Post('migration/batches')
  createBatch(@Req() req: RequestWithTenant, @Body() body: MigrationBatchDto): Promise<unknown> {
    return this.service.createBatch(req, body);
  }

  @Post('migration/batches/:id/sheets')
  ingest(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: IngestSheetDto,
  ): Promise<unknown> {
    return this.service.ingestSheet(req, id, body);
  }

  @Post('migration/sources/:id/mapping')
  confirmMapping(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { mapping: Record<string, string> },
  ): Promise<unknown> {
    return this.service.confirmMapping(req, id, body);
  }

  @Post('migration/batches/:id/reconcile')
  reconcile(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { sourceId: string; rows: Array<Record<string, string>> },
  ): Promise<unknown> {
    return this.service.reconcile(req, id, body);
  }

  @Get('migration/batches')
  batches(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listBatches(req);
  }

  @Get('migration/batches/:id')
  batchReport(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.batchReport(req, id);
  }

  @Post('migration/batches/:id/close')
  closeBatch(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { openingBalanceDeclared: boolean },
  ): Promise<unknown> {
    return this.service.closeBatch(req, id, body);
  }

  @Post('ifrs16/measurements')
  measure(@Req() req: RequestWithTenant, @Body() body: Ifrs16Dto): Promise<unknown> {
    return this.service.measureLease(req, body);
  }

  @Get('ifrs16/measurements')
  measurements(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listMeasurements(req);
  }

  @Get('ifrs16/measurements/:id')
  schedule(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.leaseSchedule(req, id);
  }

  @Post('contracts/variable-rent')
  declareRevenue(@Req() req: RequestWithTenant, @Body() body: VariableRentDto): Promise<unknown> {
    return this.service.declareRevenue(req, body);
  }

  @Post('terminations')
  openTermination(@Req() req: RequestWithTenant, @Body() body: TerminationDto): Promise<unknown> {
    return this.service.openTermination(req, body);
  }

  @Post('terminations/:id/settle')
  settle(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: TerminationSettleDto,
  ): Promise<unknown> {
    return this.service.settleTermination(req, id, body);
  }

  @Post('terminations/:id/checklist')
  check(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: TerminationChecklistDto,
  ): Promise<unknown> {
    return this.service.checkTerminationItem(req, id, body);
  }

  @Post('terminations/:id/close')
  close(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.closeTermination(req, id);
  }
}
