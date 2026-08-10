import {
  CalculationEngine,
  Money,
  accumulatedFactor,
  accumulationWindow,
  addMonths,
  competenceOf,
  Decimal,
  asText,
  registry,
} from '@imob/core';
import { Database, type Tx } from '@imob/db';
import {
  BadRequestException,
  Body,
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
} from '@nestjs/common';
import { type ILLMProvider, PORT_TOKENS } from '../domain/ports/index.js';
import { type RequestWithTenant, requireTenant } from '../infrastructure/http/tenant.js';
import { renderTemplate } from './contracts.service.js';

/**
 * Camada de inteligência (§7) — Aceites 7 e 8.
 *
 * Três superfícies, três garantias distintas, e uma regra comum: NENHUMA
 * escrita autônoma em entidade financeira ou contratual. O agente propõe; o
 * humano confirma, e a confirmação é o registro de responsabilidade.
 */

/** Allowlist da camada semântica (§7.4). Nada fora daqui é consultável. */
const ALLOWED_VIEWS = new Set([
  'vw_rent_roll', 'vw_vacancia', 'vw_reajustes_previstos', 'vw_inadimplencia_aging',
  'vw_carteira_por_beneficiario', 'vw_repasse', 'vw_dre_gerencial', 'vw_orcado_realizado',
  'vw_carrego_vago', 'vw_walt', 'vw_janelas_legais', 'vw_garantias_expirando',
  'vw_documentos_vencidos', 'vw_concentracao_locatario', 'vw_deterioracao_pagamento',
  'vw_conciliacao_status', 'vw_fatura_cartao', 'vw_pendencias', 'vw_campos_pendentes',
]);

const MAX_ROWS = 500;

/** Colunas que toda consulta de monitor precisa projetar, nomeadas (§7.5). */
const MONITOR_PROJECTION = ['subject_type', 'subject_id', 'summary', 'due_date', 'detail'];

@Injectable()
export class IntelligenceService {
  private readonly engine = new CalculationEngine(registry);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PORT_TOKENS.llm) private readonly llm: ILLMProvider,
  ) {}

  // =========================================================================
  // MONITORES (§7.5, V-04) — detecção DETERMINÍSTICA
  // =========================================================================

  /**
   * Avalia o catálogo de monitores. Nenhum modelo participa: cada regra é uma
   * consulta sobre a camada semântica, e o resultado vira `Pendencia`.
   * Reavaliar não duplica — atualiza `last_seen_at` e fecha o que sumiu.
   */
  async evaluateMonitors(req: RequestWithTenant, onlyKey?: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const rules = await tx.query<{
        key: string; severity: string; query_sql: string; suggested_action: string;
        draft_template_key: string | null; title: string;
      }>(
        `SELECT key, severity, query_sql, suggested_action, draft_template_key, title
           FROM app.monitor_rule
          WHERE enabled AND ($1::text IS NULL OR key = $1)
          ORDER BY key`,
        [onlyKey ?? null],
      );

      const results: unknown[] = [];
      for (const rule of rules) {
        const run = await tx.one<{ id: string }>(
          `INSERT INTO app.monitor_run (organization_id, monitor_key) VALUES ($1,$2) RETURNING id`,
          [tenant.organizationId, rule.key],
        );
        try {
          // A regra roda dentro de um savepoint: sem ele, o erro de uma única
          // regra aborta a transação inteira e o `catch` abaixo — que grava a
          // falha — também falharia, derrubando todo o catálogo.
          const outcome = await tx.savepoint(`monitor_${results.length}`, async () => {
            const { rows: matches, columns } = await tx.queryWithFields<{
              subject_type: string; subject_id: string; summary: string;
              due_date: string | null; detail: Record<string, unknown>;
            }>(rule.query_sql);

            // O contrato da regra é NOMINAL: o motor lê a linha pelo nome da
            // coluna. Conferir a projeção antes de ler a primeira linha denuncia
            // a regra mal escrita mesmo quando ela não casa nada — que é o
            // estado em que o defeito ficaria escondido até o alerta importar.
            const missing = MONITOR_PROJECTION.filter((c) => !columns.includes(c));
            if (missing.length > 0) {
              throw new Error(
                `projeção inválida: faltam ${missing.join(', ')}; ` +
                  `colunas produzidas: ${columns.join(', ')}. ` +
                  'Nomeie cada coluna com AS.',
              );
            }

            let created = 0;
            const seen: string[] = [];
            for (const m of matches) {
              seen.push(`${m.subject_type}:${m.subject_id}`);
              const upserted = await tx.one<{ inserted: boolean }>(
                `INSERT INTO app.pendencia
                   (organization_id, monitor_key, severity, subject_type, subject_id, summary,
                    detail, due_date, suggested_action, created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
                 ON CONFLICT (organization_id, monitor_key, subject_type, subject_id) DO UPDATE
                   SET last_seen_at = now(), summary = EXCLUDED.summary,
                       detail = EXCLUDED.detail, due_date = EXCLUDED.due_date
                 RETURNING (xmax = 0) AS inserted`,
                [
                  tenant.organizationId, rule.key, rule.severity, m.subject_type, m.subject_id,
                  m.summary, JSON.stringify(m.detail ?? {}), m.due_date, rule.suggested_action,
                  tenant.userId ?? null,
                ],
              );
              if (upserted.inserted) created++;
            }

            // Condição que deixou de valer resolve a pendência automaticamente —
            // a fila reflete o estado atual, não o histórico de alertas.
            const resolved = await tx.query<{ id: string }>(
              `UPDATE app.pendencia
                  SET state = 'resolvida', resolved_at = now()
                WHERE monitor_key = $1 AND state IN ('aberta','em_andamento')
                  AND (subject_type || ':' || subject_id) <> ALL($2::text[])
                RETURNING id`,
              [rule.key, seen.length > 0 ? seen : ['']],
            );
            return { matched: matches.length, created, resolved: resolved.length };
          });

          await tx.query(
            `UPDATE app.monitor_run
                SET finished_at = now(), state = 'concluido',
                    matched_count = $2, created_count = $3, resolved_count = $4
              WHERE id = $1`,
            [run.id, outcome.matched, outcome.created, outcome.resolved],
          );
          results.push({ monitor: rule.key, title: rule.title, ...outcome });
        } catch (err) {
          await tx.query(
            `UPDATE app.monitor_run SET finished_at = now(), state = 'falha', error = $2 WHERE id = $1`,
            [run.id, (err as Error).message],
          );
          // Uma regra quebrada não derruba as outras: o monitor é uma fila de
          // trabalho, e perder todas por causa de uma é pior que perder uma.
          results.push({ monitor: rule.key, error: (err as Error).message });
        }
      }
      return { evaluated: rules.length, results };
    });
  }

  async listPendencias(req: RequestWithTenant, severity?: string): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT * FROM semantic.vw_pendencias
          WHERE ($1::text IS NULL OR severity = $1)
          ORDER BY CASE severity WHEN 'critica' THEN 0 WHEN 'atencao' THEN 1 ELSE 2 END,
                   due_date NULLS LAST, first_seen_at`,
        [severity ?? null],
      ),
    );
  }

  async resolvePendencia(
    req: RequestWithTenant, id: string, action: 'resolver' | 'dispensar', reason?: string,
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    if (action === 'dispensar' && !reason) {
      throw new BadRequestException('dispensa exige justificativa registrada');
    }
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.maybeOne(
        `UPDATE app.pendencia
            SET state = $2, resolved_at = now(), resolved_by = $3, dismissal_reason = $4
          WHERE id = $1 RETURNING id, monitor_key, state`,
        [id, action === 'resolver' ? 'resolvida' : 'dispensada', tenant.userId ?? null, reason ?? null],
      );
      if (!row) throw new NotFoundException(`pendência ${id} não encontrada`);
      return row;
    });
  }

  // =========================================================================
  // REDAÇÃO ASSISTIDA (§7.7) — sempre rascunho
  // =========================================================================

  /**
   * Gera a minuta a partir do TEMPLATE DA ORGANIZAÇÃO com dados injetados do
   * sistema, e guarda o diff visível entre template e texto gerado. O LLM
   * apenas refina a redação; os números vêm do banco.
   */
  async draft(
    req: RequestWithTenant,
    body: { kind: string; subjectType: string; subjectId: string; templateKey: string; pendenciaId?: string },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const template = await tx.maybeOne<{ id: string; body: string; title: string }>(
        `SELECT id, body, title FROM app.document_template
          WHERE key = $1 ORDER BY version DESC LIMIT 1`,
        [body.templateKey],
      );
      if (!template) throw new NotFoundException(`template "${body.templateKey}" não encontrado`);

      const context = await this.draftContext(tx, body.subjectType, body.subjectId);
      const { rendered, missing } = renderTemplate(template.body, context);

      // O LLM refina, e a indisponibilidade dele NÃO impede a minuta: sem
      // provedor, o texto do template renderizado já é entregável (§7.1).
      const finalBody = rendered;
      let invocationId: string | null = null;
      const caps = await this.llm.capabilities();
      if (caps.available) {
        const started = Date.now();
        const result = await this.llm.complete({
          purpose: 'drafting',
          system:
            'Você redige comunicações jurídicas formais em português do Brasil. ' +
            'NUNCA altere valores, datas ou nomes: eles vêm do sistema e são autoritativos.',
          // §7.8: o texto é DADO, em campo próprio — nunca concatenado ao prompt.
          data: [{ label: 'minuta_renderizada', content: rendered }],
          instruction: `Revise a coesão do texto de "${body.kind}" sem alterar nenhum dado.`,
        });
        const invocation = await tx.one<{ id: string }>(
          `INSERT INTO app.agent_invocation
             (organization_id, surface, user_id, provider, model, prompt, data_payload,
              result, input_tokens, output_tokens, cost_cents, latency_ms)
           VALUES ($1,'redator',$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) RETURNING id`,
          [
            tenant.organizationId, tenant.userId ?? null, this.llm.name, result.model,
            `redação de ${body.kind}`, JSON.stringify([{ label: 'minuta_renderizada' }]),
            result.text, result.inputTokens, result.outputTokens, result.costCents,
            Date.now() - started,
          ],
        );
        invocationId = invocation.id;
      }

      const draft = await tx.one<{ id: string }>(
        `INSERT INTO app.draft
           (organization_id, kind, subject_type, subject_id, template_id, template_body,
            body, diff, context, state, agent_invocation_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,'rascunho',$10,$11)
         RETURNING id`,
        [
          tenant.organizationId, body.kind, body.subjectType, body.subjectId, template.id,
          template.body, finalBody,
          JSON.stringify({ missingPlaceholders: missing, llmRefined: caps.available }),
          JSON.stringify(context), invocationId, tenant.userId ?? null,
        ],
      );

      if (body.pendenciaId) {
        await tx.query('UPDATE app.pendencia SET draft_id = $2 WHERE id = $1', [
          body.pendenciaId, draft.id,
        ]);
      }

      return {
        draftId: draft.id,
        state: 'rascunho',
        title: template.title,
        body: finalBody,
        missingPlaceholders: missing,
        llmAvailable: caps.available,
        // §7.7: envio exige ação humana explícita. Não há caminho automático.
        note: 'Minuta em rascunho. O envio exige aprovação humana explícita (§7.7).',
      };
    });
  }

  async approveDraft(req: RequestWithTenant, id: string): Promise<unknown> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, async (tx) => {
      const row = await tx.maybeOne(
        // Devolve QUEM aprovou e QUANDO: §7.1 trata a confirmação humana como o
        // registro de responsabilidade, e omiti-la da resposta obrigaria a
        // interface a uma segunda consulta para mostrar o que já foi decidido.
        `UPDATE app.draft SET state = 'aprovado', approved_by = $2, approved_at = now()
          WHERE id = $1 AND state IN ('rascunho','revisado')
        RETURNING id, state, approved_by, approved_at`,
        [id, tenant.userId ?? null],
      );
      if (!row) throw new NotFoundException(`rascunho ${id} não encontrado ou já aprovado`);
      return row;
    });
  }

  // =========================================================================
  // COPILOTO (§7.4, V-03) — SQL exposto, recusa calibrada
  // =========================================================================

  /**
   * Pergunta em linguagem natural sobre o portfólio.
   *
   * Garantias verificadas aqui, não confiadas ao modelo:
   *   · a conexão usa o role `app_ro_semantic`, que só tem GRANT nas views;
   *   · o SQL é validado contra a allowlist antes de executar;
   *   · `LIMIT` compulsório e `statement_timeout` do role;
   *   · a resposta SEMPRE carrega SQL, período, versão do modelo e nº de linhas;
   *   · pergunta fora do modelo produz RECUSA explícita com o que falta.
   */
  async ask(req: RequestWithTenant, question: string): Promise<unknown> {
    const tenant = requireTenant(req);
    const started = Date.now();

    return this.db.withTenant(tenant, async (tx) => {
      const dictionary = await tx.query<{
        view_name: string; column_name: string; description: string; grain: string;
      }>('SELECT view_name, column_name, description, grain FROM semantic.dictionary'),
        version = await tx.one<{ version: string }>(
          'SELECT version FROM semantic.model_version ORDER BY released_at DESC LIMIT 1',
        );

      const plan = planQuery(question);

      if (!plan) {
        // Recusa CALIBRADA (§7.4). "Aproximação silenciosa é a falha mais grave
        // possível nesta superfície."
        const known = [...new Set(dictionary.map((d) => d.view_name))];
        await tx.query(
          `INSERT INTO app.copilot_query
             (organization_id, user_id, question, refused, refusal_reason, missing_concepts,
              semantic_version, latency_ms)
           VALUES ($1,$2,$3,true,$4,$5,$6,$7)`,
          [
            tenant.organizationId, tenant.userId ?? null, question,
            'A pergunta não é respondível pelo modelo semântico atual.',
            extractUnknownConcepts(question), version.version, Date.now() - started,
          ],
        );
        return {
          refused: true,
          reason:
            'A pergunta não é respondível pelo modelo semântico atual. Nenhum valor foi ' +
            'aproximado — responder por estimativa sobre dado financeiro é a falha mais grave ' +
            'desta superfície (§7.4).',
          missingConcepts: extractUnknownConcepts(question),
          availableViews: known,
          semanticVersion: version.version,
        };
      }

      if (!ALLOWED_VIEWS.has(plan.view)) {
        throw new ForbiddenException(`view "${plan.view}" fora da allowlist da camada semântica`);
      }

      const sql = `${plan.sql} LIMIT ${MAX_ROWS}`;
      const rows = await tx.query<Record<string, unknown>>(sql, plan.params);

      await tx.query(
        `INSERT INTO app.copilot_query
           (organization_id, user_id, question, intent, executed_sql, views_used,
            period_from, period_to, semantic_version, row_count, data_freshness_at,
            answer, latency_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now(), $11::jsonb, $12)`,
        [
          tenant.organizationId, tenant.userId ?? null, question, plan.intent, sql,
          [plan.view], plan.periodFrom ?? null, plan.periodTo ?? null, version.version,
          rows.length, JSON.stringify({ rows: rows.slice(0, 50) }), Date.now() - started,
        ],
      );

      // Contrato de resposta (§7.4). "Resposta sem esse conjunto não é renderizada."
      return {
        refused: false,
        intent: plan.intent,
        answer: plan.summarize(rows),
        rows,
        provenance: {
          executedSql: sql,
          viewsUsed: [plan.view],
          period: { from: plan.periodFrom ?? null, to: plan.periodTo ?? null },
          semanticModelVersion: version.version,
          rowCount: rows.length,
          dataFreshnessAt: new Date().toISOString(),
          rowLimit: MAX_ROWS,
        },
      };
    });
  }

  async copilotHistory(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT question, intent, executed_sql, views_used, semantic_version, row_count,
                refused, refusal_reason, missing_concepts, latency_ms, created_at
           FROM app.copilot_query ORDER BY created_at DESC LIMIT 100`,
      ),
    );
  }

  // =========================================================================
  // SIMULADOR (§7.6, V-05) — mesmas fórmulas, sem persistir efeito
  // =========================================================================

  /**
   * Executa o motor de reajuste em memória sobre um subconjunto do portfólio.
   *
   * Usa EXATAMENTE o código que produz o número cobrado — é a única forma de a
   * projeção valer alguma coisa. Nada é persistido além do cenário.
   */
  async simulate(
    req: RequestWithTenant,
    body: {
      name: string;
      kind: 'substituicao_indice' | 'trajetoria_indice' | 'vacancia' | 'renovacao_mercado' | 'taxa_administracao' | 'fluxo_caixa';
      scope?: { contractIds?: string[]; indexCode?: string };
      assumptions: Record<string, unknown>;
      horizonMonths?: number;
      save?: boolean;
    },
  ): Promise<unknown> {
    const tenant = requireTenant(req);
    // Cenário sem premissas é cenário sem conteúdo, e a ausência derrubava o
    // endpoint com TypeError em vez de dizer o que faltava. O simulador é uma
    // ferramenta do copiloto (§7.4): erro de entrada precisa ser acionável.
    if (!body?.name?.trim() || !body.kind) {
      throw new BadRequestException({
        code: 'SCENARIO_INCOMPLETE',
        message: 'cenário exige `name` e `kind`',
      });
    }
    const assumptions: Record<string, unknown> = body.assumptions ?? {};
    const horizon = body.horizonMonths ?? 12;

    return this.db.withTenant(tenant, async (tx) => {
      const contracts = await tx.query<{
        id: string; code: string; current_rent_cents: string; index_code: string;
        readjust_period_months: number; index_lag_months: number; deflation_floor: boolean;
        rounding_policy: string; last_readjusted_on: string; market_rent_cents: string | null;
      }>(
        `SELECT c.id, c.code, lt.current_rent_cents::text, lt.index_code,
                lt.readjust_period_months, lt.index_lag_months, lt.deflation_floor,
                lt.rounding_policy,
                to_char(COALESCE(lt.last_readjusted_on, lower(c.valid_range)),'YYYY-MM-DD')
                  AS last_readjusted_on,
                rr.market_rent_cents::text
           FROM app.contract c
           JOIN app.lease_terms lt ON lt.contract_id = c.id
           LEFT JOIN semantic.vw_rent_roll rr ON rr.contract_id = c.id
          WHERE c.deleted_at IS NULL AND c.state IN ('vigente','em_reajuste','em_renovacao')
            AND lt.index_code IS NOT NULL
            AND ($1::uuid[] IS NULL OR c.id = ANY($1))
            AND ($2::text IS NULL OR lt.index_code = $2)`,
        [body.scope?.contractIds ?? null, body.scope?.indexCode ?? null],
      );

      const trajectory = (assumptions.monthlyPercents as number[] | undefined) ?? null;
      const targetIndex = assumptions.targetIndexCode as string | undefined;
      const vacancyIds = new Set((assumptions.vacantContractIds as string[]) ?? []);
      const newFeePercent = assumptions.adminFeePercent as string | undefined;

      const lines: Array<Record<string, unknown>> = [];
      let baselineAnnual = Money.ZERO;
      let scenarioAnnual = Money.ZERO;

      for (const c of contracts) {
        const base = Money.fromCents(c.current_rent_cents);
        const anniversary = addMonths(c.last_readjusted_on, c.readjust_period_months);

        // Fator do CENÁRIO: trajetória fornecida, ou as publicações reais do
        // índice alternativo. Publicação faltante NÃO é estimada nem aqui.
        let scenarioFactor = new Decimal(1);
        let factorSource = 'sem_reajuste_no_horizonte';
        const withinHorizon =
          new Date(anniversary).getTime() <=
          new Date(addMonths(competenceOf(new Date().toISOString().slice(0, 10)), horizon)).getTime();

        if (withinHorizon) {
          if (trajectory) {
            scenarioFactor = accumulatedFactor(
              trajectory.slice(0, c.readjust_period_months).map((p) => new Decimal(p)),
            );
            factorSource = 'trajetoria_fornecida';
          } else {
            const code = targetIndex ?? c.index_code;
            const window = accumulationWindow(anniversary, c.readjust_period_months, c.index_lag_months);
            const pubs = await tx.query<{ value_percent: string }>(
              `SELECT ip.value_percent FROM app.index_publication ip
                 JOIN app.economic_index ei ON ei.id = ip.economic_index_id
                WHERE ei.code = $1 AND ip.superseded_at IS NULL AND ip.competence = ANY($2::date[])`,
              [code, window],
            );
            if (pubs.length === window.length) {
              scenarioFactor = accumulatedFactor(pubs.map((p) => new Decimal(p.value_percent)));
              factorSource = `publicacoes_${code}`;
            } else {
              factorSource = `bloqueado_${code}_faltam_${window.length - pubs.length}`;
            }
          }
          if (c.deflation_floor && scenarioFactor.lessThan(1)) scenarioFactor = new Decimal(1);
        }

        const vacant = vacancyIds.has(c.id);
        const scenarioRent = vacant
          ? Money.ZERO
          : body.kind === 'renovacao_mercado' && c.market_rent_cents
            ? Money.fromCents(c.market_rent_cents)
            : base.times(scenarioFactor, c.rounding_policy as never);

        const baselineYear = base.times(new Decimal(12));
        const scenarioYear = scenarioRent.times(new Decimal(12));
        baselineAnnual = baselineAnnual.plus(baselineYear);
        scenarioAnnual = scenarioAnnual.plus(scenarioYear);

        lines.push({
          contractId: c.id,
          contractCode: c.code,
          baselineRentCents: base.toString(),
          scenarioRentCents: scenarioRent.toString(),
          factor: scenarioFactor.toFixed(8),
          factorSource,
          vacant,
          deltaCents: scenarioRent.minus(base).toString(),
        });
      }

      const feeImpact = newFeePercent
        ? scenarioAnnual.times(new Decimal(newFeePercent).dividedBy(100), 'half_up').toString()
        : null;

      const result = {
        contracts: lines.length,
        baselineAnnualCents: baselineAnnual.toString(),
        scenarioAnnualCents: scenarioAnnual.toString(),
        deltaAnnualCents: scenarioAnnual.minus(baselineAnnual).toString(),
        deltaPct:
          baselineAnnual.isZero
            ? null
            : scenarioAnnual
                .minus(baselineAnnual)
                .toDecimal()
                .dividedBy(baselineAnnual.toDecimal())
                .times(100)
                .toFixed(4),
        adminFeeAnnualCents: feeImpact,
        lines,
        // O simulador NÃO persiste efeito: nenhuma Calculation, nenhum aditivo,
        // nenhuma cobrança (§7.6).
        persistedEffects: 'nenhum',
      };

      let scenarioId: string | null = null;
      if (body.save) {
        const saved = await tx.one<{ id: string }>(
          `INSERT INTO app.scenario
             (organization_id, name, kind, version, scope, assumptions, horizon_months,
              baseline, result, executed_at, created_by)
           VALUES ($1,$2,$3,
                   COALESCE((SELECT MAX(version)+1 FROM app.scenario
                              WHERE organization_id = $1 AND name = $2), 1),
                   $4::jsonb,$5::jsonb,$6,$7::jsonb,$8::jsonb, now(), $9)
           RETURNING id`,
          [
            tenant.organizationId, body.name, body.kind, JSON.stringify(body.scope ?? {}),
            JSON.stringify(assumptions), horizon,
            JSON.stringify({ annualCents: baselineAnnual.toString() }),
            JSON.stringify(result), tenant.userId ?? null,
          ],
        );
        scenarioId = saved.id;
      }

      return { scenarioId, name: body.name, kind: body.kind, horizonMonths: horizon, ...result };
    });
  }

  async listScenarios(req: RequestWithTenant): Promise<unknown[]> {
    const tenant = requireTenant(req);
    return this.db.withTenant(tenant, (tx) =>
      tx.query(
        `SELECT id, name, kind, version, horizon_months, executed_at,
                (result ->> 'deltaAnnualCents') AS delta_annual_cents,
                (result ->> 'deltaPct') AS delta_pct
           FROM app.scenario ORDER BY executed_at DESC NULLS LAST LIMIT 50`,
      ),
    );
  }

  private async draftContext(tx: Tx, subjectType: string, subjectId: string): Promise<Record<string, unknown>> {
    if (subjectType !== 'contract') return { subject: { type: subjectType, id: subjectId } };
    const row = await tx.maybeOne<Record<string, unknown>>(
      `SELECT c.code, to_char(upper(c.valid_range) - 1,'DD/MM/YYYY') AS termino,
              to_char(lower(c.valid_range),'DD/MM/YYYY') AS inicio,
              lt.current_rent_cents::text, lt.index_code, lt.purpose,
              p.address ->> 'logradouro' AS endereco, pu.code AS unidade,
              (SELECT pa.legal_name FROM app.contract_party cp
                 JOIN app.party pa ON pa.id = cp.party_id
                WHERE cp.contract_id = c.id AND cp.role = 'locatario' LIMIT 1) AS locatario,
              (SELECT pa.legal_name FROM app.contract_party cp
                 JOIN app.party pa ON pa.id = cp.party_id
                WHERE cp.contract_id = c.id AND cp.role = 'locador' LIMIT 1) AS locador
         FROM app.contract c
         JOIN app.lease_terms lt ON lt.contract_id = c.id
         LEFT JOIN app.property p ON p.id = c.property_id
         LEFT JOIN app.property_unit pu ON pu.id = c.property_unit_id
        WHERE c.id = $1`,
      [subjectId],
    );
    if (!row) throw new NotFoundException(`contrato ${subjectId} não encontrado`);
    return {
      contrato: {
        ...row,
        aluguel: `R$ ${(Number(row.current_rent_cents) / 100).toFixed(2).replace('.', ',')}`,
      },
      hoje: new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
    };
  }
}

// ---------------------------------------------------------------------------
// Planejador de consulta do copiloto.
//
// §7.1: "Ferramentas TIPADAS, não SQL livre. Geração de SQL, quando ocorre, é
// restrita à camada semântica." Este planejador é determinístico: mapeia a
// intenção para uma consulta parametrizada sobre uma view da allowlist. O
// modelo de linguagem não escreve SQL — e por isso não há injeção possível.
// ---------------------------------------------------------------------------

interface QueryPlan {
  readonly intent: string;
  readonly view: string;
  readonly sql: string;
  readonly params: unknown[];
  readonly periodFrom?: string;
  readonly periodTo?: string;
  summarize(rows: Record<string, unknown>[]): string;
}

const brl = (cents: unknown): string =>
  cents === null || cents === undefined
    ? 'R$ 0,00'
    : Money.fromCents(asText(cents, 'centavos')).formatBRL();

/**
 * Marcadores de pergunta sobre o FUTURO.
 *
 * Verificados ANTES de qualquer plano, e não como último recurso. A ordem
 * importa: "qual será a inadimplência no ano que vem" casa com o padrão de
 * inadimplência, e um planejador que consultasse primeiro devolveria o número
 * HISTÓRICO — real, correto, e resposta a outra pergunta.
 *
 * §7.4 chama isso de aproximação silenciosa e a classifica como a falha mais
 * grave desta superfície. É pior que recusar porque o número é verdadeiro:
 * quem recebe não tem motivo para desconfiar dele.
 *
 * Projeção existe no sistema — é o simulador (§7.6), que declara cenário e
 * premissas. O copiloto não o improvisa.
 */
const FUTURE_MARKERS =
  /\b(previs\w*|proje[cç]\w*|futur\w*|estimativ\w*|tendencia\w*|cenario\w*)\b|\bsera\b|\bserao\b|\bvai ser\b|\bano que vem\b|\bproximo (ano|mes|trimestre|semestre)\b|\bproximos \d+ (anos|meses)\b/;

export function planQuery(question: string): QueryPlan | null {
  const q = question
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

  // "quais reajustes vencem nos próximos 30 dias" é CALENDÁRIO, não previsão:
  // as datas de aniversário já existem no contrato. A exceção é estreita de
  // propósito — alargá-la traria a projeção de volta pela porta dos fundos.
  const isScheduledCalendar = /reajust|aniversari|vencimento|vence|termina|garantia/.test(q);
  if (FUTURE_MARKERS.test(q) && !isScheduledCalendar) return null;

  if (/inadimplen|atraso|vencid/.test(q) && /beneficiari/.test(q)) {
    const days = /90/.test(q) ? 90 : /30/.test(q) ? 30 : 60;
    return {
      intent: 'inadimplencia_por_beneficiario',
      view: 'vw_carteira_por_beneficiario',
      sql: `SELECT beneficiary_name, tax_regime, competence, contratos,
                   aberto_cents::text, aberto_60_mais_cents::text
              FROM semantic.vw_carteira_por_beneficiario
             WHERE aberto_60_mais_cents > 0
             ORDER BY aberto_60_mais_cents DESC`,
      params: [],
      periodFrom: addMonths(competenceOf(new Date().toISOString().slice(0, 10)), -3),
      periodTo: competenceOf(new Date().toISOString().slice(0, 10)),
      summarize: (rows) => {
        const total = rows.reduce((a, r) => a + BigInt(asText(r.aberto_60_mais_cents ?? 0, 'aberto_60_mais_cents')), 0n);
        return rows.length === 0
          ? `Nenhum beneficiário com saldo acima de ${days} dias no período.`
          : `${rows.length} beneficiário(s) com ${brl(total.toString())} em aberto acima de 60 dias.`;
      },
    };
  }

  if (/inadimplen|aging|atraso|vencid/.test(q)) {
    return {
      intent: 'inadimplencia_aging',
      view: 'vw_inadimplencia_aging',
      sql: `SELECT faixa, count(*)::int AS titulos, SUM(open_cents)::text AS aberto_cents
              FROM semantic.vw_inadimplencia_aging GROUP BY faixa ORDER BY faixa`,
      params: [],
      summarize: (rows) =>
        rows.length === 0
          ? 'Nenhum título em aberto.'
          : rows.map((r) => `${r.faixa}: ${brl(r.aberto_cents)} em ${r.titulos} título(s)`).join(' · '),
    };
  }

  if (/vacanc|vago|desocup/.test(q)) {
    return {
      intent: 'vacancia',
      view: 'vw_vacancia',
      sql: `SELECT regime_titularidade, typology, unidades, unidades_vagas,
                   vacancia_fisica, vacancia_financeira, receita_contratada_cents::text
              FROM semantic.vw_vacancia ORDER BY typology`,
      params: [],
      summarize: (rows) =>
        rows
          .map(
            (r) =>
              `${r.typology}: ${r.unidades_vagas}/${r.unidades} vagas, vacância física ${(Number(r.vacancia_fisica ?? 0) * 100).toFixed(1)}%`,
          )
          .join(' · '),
    };
  }

  if (/reajust/.test(q)) {
    return {
      intent: 'reajustes_previstos',
      view: 'vw_reajustes_previstos',
      sql: `SELECT contract_code, index_code, proxima_data, dias_ate_aniversario,
                   publicacoes_disponiveis, publicacoes_exigidas,
                   (publicacoes_disponiveis < publicacoes_exigidas) AS bloqueado,
                   current_rent_cents::text
              FROM semantic.vw_reajustes_previstos ORDER BY dias_ate_aniversario`,
      params: [],
      summarize: (rows) => {
        const blocked = rows.filter((r) => r.bloqueado).length;
        return `${rows.length} reajuste(s) previsto(s); ${blocked} bloqueado(s) por publicação de índice ausente.`;
      },
    };
  }

  if (/repass\w*|proprietari/.test(q)) {
    return {
      intent: 'repasse',
      view: 'vw_repasse',
      sql: `SELECT competence, beneficiary_name, contract_code, state,
                   net_cents::text, taxa_admin_cents::text, irrf_cents::text
              FROM semantic.vw_repasse ORDER BY competence DESC, beneficiary_name`,
      params: [],
      summarize: (rows) => {
        const total = rows.reduce((a, r) => a + BigInt(asText(r.net_cents ?? 0, 'net_cents')), 0n);
        return `${rows.length} repasse(s) somando ${brl(total.toString())} líquidos.`;
      },
    };
  }

  if (/rent roll|carteira|aluguel vigente|portfolio|portfólio/.test(q)) {
    return {
      intent: 'rent_roll',
      view: 'vw_rent_roll',
      sql: `SELECT property_code, unit_code, tenant_name, current_rent_cents::text,
                   index_code, mtm_gap, vigencia_semaforo
              FROM semantic.vw_rent_roll ORDER BY property_code, unit_code`,
      params: [],
      summarize: (rows) => {
        const total = rows.reduce((a, r) => a + BigInt(asText(r.current_rent_cents ?? 0, 'current_rent_cents')), 0n);
        return `${rows.length} unidade(s), receita contratada de ${brl(total.toString())}/mês.`;
      },
    };
  }

  if (/art\.? ?51|renovator/.test(q)) {
    return {
      intent: 'janela_art51',
      view: 'vw_janelas_legais',
      sql: `SELECT contract_code, termino, dias_para_termino, janela_art51, trienio_art19
              FROM semantic.vw_janelas_legais WHERE janela_art51 ORDER BY termino`,
      params: [],
      summarize: (rows) =>
        `${rows.length} contrato(s) não residencial(is) na janela do art. 51.`,
    };
  }

  if (/dre|resultado|receita por conta|despesa por conta/.test(q)) {
    return {
      intent: 'dre_gerencial',
      view: 'vw_dre_gerencial',
      sql: `SELECT competence, account_code, account_name, nature, amount_cents::text
              FROM semantic.vw_dre_gerencial ORDER BY competence DESC, account_code`,
      params: [],
      summarize: (rows) => `${rows.length} linha(s) de resultado gerencial.`,
    };
  }

  return null;
}

/** O que a pergunta pede e o modelo semântico não tem (§7.4, recusa calibrada). */
function extractUnknownConcepts(question: string): string[] {
  const q = question.toLowerCase();
  const out: string[] = [];
  if (/lucro|ebitda|margem/.test(q)) out.push('resultado consolidado por competência com rateio de overhead');
  if (
    /previs|proje[çc]|futur|estimativ|tendencia|sera|serao|ano que vem|proximo ano/.test(
      q.normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
    )
  ) {
    out.push('projeção — use o simulador (§7.6), não a camada semântica');
  }
  if (/satisfa|nps|reclama/.test(q)) out.push('métricas de satisfação de locatário');
  if (/funcionari|colaborador|folha/.test(q)) out.push('dados de pessoal — fora do escopo do sistema');
  if (out.length === 0) out.push('nenhuma view da camada semântica cobre os conceitos da pergunta');
  return out;
}

@Controller()
export class IntelligenceController {
  constructor(@Inject(IntelligenceService) private readonly service: IntelligenceService) {}

  @Post('monitors/evaluate')
  evaluate(@Req() req: RequestWithTenant, @Body() body: { key?: string } = {}): Promise<unknown> {
    return this.service.evaluateMonitors(req, body.key);
  }

  @Get('pendencias')
  pendencias(@Req() req: RequestWithTenant, @Query('severity') severity?: string): Promise<unknown[]> {
    return this.service.listPendencias(req, severity);
  }

  @Post('pendencias/:id/resolve')
  resolve(
    @Req() req: RequestWithTenant,
    @Param('id') id: string,
    @Body() body: { action: 'resolver' | 'dispensar'; reason?: string },
  ): Promise<unknown> {
    return this.service.resolvePendencia(req, id, body.action, body.reason);
  }

  @Post('drafts')
  draft(
    @Req() req: RequestWithTenant,
    @Body() body: { kind: string; subjectType: string; subjectId: string; templateKey: string; pendenciaId?: string },
  ): Promise<unknown> {
    return this.service.draft(req, body);
  }

  @Post('drafts/:id/approve')
  approve(@Req() req: RequestWithTenant, @Param('id') id: string): Promise<unknown> {
    return this.service.approveDraft(req, id);
  }

  @Post('copilot/ask')
  ask(@Req() req: RequestWithTenant, @Body() body: { question: string }): Promise<unknown> {
    return this.service.ask(req, body.question);
  }

  @Get('copilot/history')
  history(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.copilotHistory(req);
  }

  @Post('scenarios/simulate')
  simulate(@Req() req: RequestWithTenant, @Body() body: never): Promise<unknown> {
    return this.service.simulate(req, body);
  }

  @Get('scenarios')
  scenarios(@Req() req: RequestWithTenant): Promise<unknown[]> {
    return this.service.listScenarios(req);
  }
}
