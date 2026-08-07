import type { Tx } from './pool.js';

/**
 * Catálogos e configurações SINTÉTICOS das fases 2 a 12 (§1.4).
 *
 * Tudo aqui é DADO versionado, não código: schemas de extração, templates de
 * documento, plano de contas, política de repasse, régua de cobrança. §7.2 e
 * §1.5 exigem exatamente isso — adicionar um tipo documental ou trocar uma
 * alíquota não pode exigir alteração de código.
 */

export async function seedCatalog(
  tx: Tx,
  ids: {
    organizationId: string;
    legalEntityId: string;
    userId: string;
    propertyId: string;
    propertyUnitId: string;
    contractId: string;
  },
): Promise<void> {
  const org = ids.organizationId;

  // ---------------------------------------------------------------------
  // Schemas de extração por tipo documental (§7.2) — JSON Schema versionado
  // com `criticality` por campo. Global: valem para qualquer organização.
  // ---------------------------------------------------------------------
  const contratoFieldMap = {
    base_rent: { entity: 'contract', criticality: 'blocking', data_type: 'money' },
    index_code: { entity: 'contract', criticality: 'blocking', data_type: 'enum' },
    late_penalty_percent: { entity: 'contract', criticality: 'blocking', data_type: 'percent' },
    due_day: { entity: 'contract', criticality: 'material', data_type: 'integer' },
    index_lag_months: { entity: 'contract', criticality: 'material', data_type: 'integer' },
    readjust_period_months: { entity: 'contract', criticality: 'material', data_type: 'integer' },
    purpose: { entity: 'contract', criticality: 'material', data_type: 'enum' },
    activity_sector: { entity: 'contract', criticality: 'low', data_type: 'text' },
  };
  const matriculaFieldMap = {
    registry_number: { entity: 'property', criticality: 'blocking', data_type: 'text' },
    municipal_reg: { entity: 'property', criticality: 'material', data_type: 'text' },
    typology: { entity: 'property', criticality: 'low', data_type: 'enum' },
  };

  for (const [documentType, fieldMap] of [
    ['contrato_locacao', contratoFieldMap],
    ['matricula', matriculaFieldMap],
  ] as const) {
    await tx.query(
      // Schema da ORGANIZAÇÃO, não global: o seed roda como `app_rw`, que —
      // corretamente — não pode criar catálogo global. Schemas globais entram
      // por migration, executada pelo migrator.
      `INSERT INTO app.document_schema
         (organization_id, document_type, version, json_schema, field_map, valid_range)
       VALUES ($4,$1,1,$2::jsonb,$3::jsonb, daterange('2020-01-01', NULL, '[)'))
       ON CONFLICT (organization_id, document_type, version) DO NOTHING`,
      [
        documentType,
        JSON.stringify({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          title: documentType,
          type: 'object',
          properties: Object.fromEntries(
            Object.entries(fieldMap).map(([k, v]) => [k, { type: 'string', 'x-criticality': v.criticality }]),
          ),
        }),
        JSON.stringify(fieldMap),
        org,
      ],
    );
  }

  // ---------------------------------------------------------------------
  // Templates de cláusula (§7.2): a base contra a qual a atipicidade é medida.
  // ---------------------------------------------------------------------
  for (const [clauseType, text] of [
    ['reajuste', 'O aluguel será reajustado anualmente pela variação acumulada do IPCA, observada a defasagem de dois meses, vedada a redução do valor.'],
    ['garantia', 'A locação é garantida por seguro-fiança contratado junto a seguradora idônea, vedada a cumulação de modalidades de garantia.'],
    ['multa', 'O atraso no pagamento sujeita o locatário a multa de dez por cento sobre o valor em atraso, juros de mora de um por cento ao mês e correção monetária.'],
    ['rescisao', 'A devolução antecipada do imóvel sujeita o locatário a multa proporcional ao período remanescente, na forma do artigo quarto da Lei 8.245 de 1991.'],
    ['destinacao', 'O imóvel destina-se exclusivamente ao uso não residencial declarado, sendo vedada alteração sem anuência escrita do locador.'],
  ] as const) {
    await tx.query(
      `INSERT INTO app.clause_template (organization_id, contract_kind, clause_type, reference_text)
       VALUES ($1,'lease',$2,$3)
       ON CONFLICT (organization_id, contract_kind, clause_type) DO NOTHING`,
      [org, clauseType, text],
    );
  }

  // ---------------------------------------------------------------------
  // Templates de documento (§7.7). Placeholders `{{caminho}}` são preenchidos
  // com dados do SISTEMA — o LLM refina a redação, nunca os números.
  // ---------------------------------------------------------------------
  const templates: Array<[string, string, string, string]> = [
    [
      'contrato_locacao_padrao', 'Contrato de locação não residencial', 'contrato',
      `CONTRATO DE LOCAÇÃO NÃO RESIDENCIAL — {{contrato.code}}

LOCADOR: {{partes.locador.nome}}, inscrito sob o nº {{partes.locador.documento}}.
LOCATÁRIO: {{partes.locatario.nome}}, inscrito sob o nº {{partes.locatario.documento}}.

CLÁUSULA 1ª — OBJETO. O imóvel situado em {{contrato.endereco}}, unidade {{contrato.unidade}},
em {{contrato.municipio}}, destinado a uso {{contrato.purpose}}.

CLÁUSULA 2ª — PRAZO. De {{contrato.inicio}} a {{contrato.termino}}.

CLÁUSULA 3ª — ALUGUEL. {{contrato.aluguel}}, com vencimento no dia {{contrato.due_day}}
de cada mês.

CLÁUSULA 4ª — REAJUSTE. Reajuste a cada {{contrato.readjust_period_months}} meses pela
variação acumulada do {{contrato.index_code}}, vedada a redução.

CLÁUSULA 5ª — MORA. Multa de {{contrato.multa_atraso}} sobre o valor em atraso,
juros de mora e correção monetária.`,
    ],
    [
      'notificacao_renovatoria', 'Notificação — janela do art. 51', 'notificacao',
      `NOTIFICAÇÃO EXTRAJUDICIAL

Ao(À) {{contrato.locatario}}
Ref.: contrato {{contrato.code}} — imóvel {{contrato.endereco}}, unidade {{contrato.unidade}}

Prezado(a) Senhor(a),

O contrato de locação não residencial em referência tem término previsto para
{{contrato.termino}}. Nos termos do artigo 51, §5º, da Lei 8.245/91, a ação renovatória
deve ser proposta no intervalo de doze a seis meses anteriores ao término do prazo, sob
pena de DECADÊNCIA do direito à renovação.

O aluguel vigente é de {{contrato.aluguel}}.

Colocamo-nos à disposição para tratar da renovação em caráter amigável.

{{hoje}}`,
    ],
    [
      'proposta_revisao', 'Proposta de revisão do aluguel (art. 19)', 'proposta',
      `PROPOSTA DE REVISÃO DO VALOR LOCATÍCIO

Ref.: contrato {{contrato.code}} — {{contrato.endereco}}, unidade {{contrato.unidade}}
Locatário: {{contrato.locatario}}

Decorridos mais de três anos da vigência do contrato ou do último acordo, e verificada
defasagem entre o aluguel contratado e o valor de mercado, propomos revisão amigável do
valor locatício, na forma do artigo 19 da Lei 8.245/91.

Aluguel vigente: {{contrato.aluguel}}

Permanecemos abertos à negociação antes de qualquer medida judicial.

{{hoje}}`,
    ],
    [
      'carta_cobranca', 'Carta de cobrança', 'cobranca',
      `COBRANÇA AMIGÁVEL

Ao(À) {{contrato.locatario}}
Ref.: contrato {{contrato.code}}

Identificamos pendência financeira relativa ao imóvel {{contrato.endereco}}, unidade
{{contrato.unidade}}. A memória de cálculo completa, com multa, juros e correção
discriminados, acompanha esta comunicação e está disponível no portal.

Solicitamos a regularização. Havendo divergência, responda a esta comunicação com a
indicação do item contestado.

{{hoje}}`,
    ],
    [
      'comunicado_reajuste', 'Comunicado de reajuste', 'comunicado',
      `COMUNICADO DE REAJUSTE

Ao(À) {{contrato.locatario}}
Ref.: contrato {{contrato.code}}

Comunicamos o reajuste do aluguel do imóvel {{contrato.endereco}}, unidade
{{contrato.unidade}}, conforme cláusula contratual de correção pelo {{contrato.index_code}}.

A memória de cálculo acompanha este comunicado e discrimina cada publicação do índice
utilizada, com fonte e data de coleta.

{{hoje}}`,
    ],
    [
      'solicitacao_garantia', 'Solicitação de renovação de garantia', 'notificacao',
      `SOLICITAÇÃO DE RENOVAÇÃO DE GARANTIA

Ao(À) {{contrato.locatario}}
Ref.: contrato {{contrato.code}}

A garantia locatícia vinculada ao contrato em referência aproxima-se do termo final.
Solicitamos a apresentação da renovação, ou de garantia substitutiva de modalidade única,
observada a vedação à cumulação do artigo 37, parágrafo único, da Lei 8.245/91.

{{hoje}}`,
    ],
    [
      'contato_preventivo', 'Contato preventivo — padrão de pagamento', 'comunicado',
      `CONTATO PREVENTIVO

Ao(À) {{contrato.locatario}}
Ref.: contrato {{contrato.code}}

Observamos alteração no padrão de pagamento dos últimos meses, ainda sem configurar
inadimplência. Entramos em contato para entender eventual dificuldade e avaliar
alternativas antes que a situação evolua.

{{hoje}}`,
    ],
  ];
  for (const [key, title, kind, body] of templates) {
    await tx.query(
      `INSERT INTO app.document_template (organization_id, key, title, kind, body, version, created_by)
       VALUES ($1,$2,$3,$4,$5,1,$6)
       ON CONFLICT (organization_id, key, version) DO UPDATE SET body = EXCLUDED.body`,
      [org, key, title, kind, body, ids.userId],
    );
  }

  // ---------------------------------------------------------------------
  // Plano de contas (§4.6), hierárquico e com natureza declarada.
  // ---------------------------------------------------------------------
  const accounts: Array<[string, string, string, string | null]> = [
    ['3', 'Receitas', 'receita', 'operacional'],
    ['3.1.01', 'Receita de aluguel', 'receita', 'locacao'],
    ['3.1.02', 'Receita de taxa de administração', 'receita', 'administracao'],
    ['3.1.03', 'Encargos repassados', 'receita', 'locacao'],
    ['4', 'Despesas', 'despesa', 'operacional'],
    ['4.1.01', 'IPTU', 'despesa', 'imovel'],
    ['4.1.02', 'Condomínio', 'despesa', 'imovel'],
    ['4.1.03', 'Manutenção e reparos', 'despesa', 'imovel'],
    ['4.1.04', 'Seguro', 'despesa', 'imovel'],
    ['4.2.01', 'Serviços de terceiros', 'despesa', 'administrativo'],
    ['4.2.02', 'Software e assinaturas', 'despesa', 'administrativo'],
    ['4.2.03', 'Viagens e deslocamento', 'despesa', 'administrativo'],
    ['4.2.04', 'Despesas bancárias', 'despesa', 'financeiro'],
    ['1.1.01', 'Caixa e equivalentes', 'ativo', 'circulante'],
    ['2.1.01', 'Repasses a pagar', 'passivo', 'circulante'],
    ['2.1.02', 'Tributos retidos a recolher', 'passivo', 'circulante'],
  ];
  for (const [code, name, nature, group] of accounts) {
    await tx.query(
      `INSERT INTO app.chart_of_account (organization_id, code, name, nature, managerial_group, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (organization_id, code) DO NOTHING`,
      [org, code, name, nature, group, ids.userId],
    );
  }
  await tx.query(
    `INSERT INTO app.cost_center (organization_id, code, name, created_by)
     VALUES ($1,'ADM','Administrativo',$2), ($1,'IMO','Imóveis',$2)
     ON CONFLICT (organization_id, code) DO NOTHING`,
    [org, ids.userId],
  );

  // ---------------------------------------------------------------------
  // Política de repasse e taxa de administração (§1.5: parâmetro versionado).
  // ---------------------------------------------------------------------
  await tx.query(
    `INSERT INTO app.configuration_set
       (organization_id, namespace, version, payload, valid_range, is_synthetic,
        requires_confirmation, legal_basis)
     VALUES ($1,'management.fee',1,$2::jsonb, daterange('2020-01-01', NULL, '[)'), true, true,
             'Taxa contratada no contrato de administração — SINTÉTICA, confirmar antes do uso produtivo.')
     ON CONFLICT (organization_id, namespace, version) DO NOTHING`,
    [org, JSON.stringify({ feePercent: '8', feeBase: 'aluguel_bruto', payoutDelayDays: 2 })],
  );
  await tx.query(
    `INSERT INTO app.configuration_set
       (organization_id, namespace, version, payload, valid_range, is_synthetic,
        requires_confirmation, legal_basis)
     VALUES ($1,'lease.defaults',1,$2::jsonb, daterange('2020-01-01', NULL, '[)'), true, true,
             'Parâmetros contratuais padrão — decisão 8 da sessão zero. Confirmar antes do primeiro contrato vigente.')
     ON CONFLICT (organization_id, namespace, version) DO NOTHING`,
    [
      org,
      JSON.stringify({
        indexCode: 'IPCA', indexLagMonths: 2, deflationFloor: true,
        latePenaltyPercent: '10', lateInterestMonthPct: '1',
        terminationProportional: true, payoutPolicy: 'D+2',
        partialReceiptPolicy: 'reter_ate_integralizacao',
      }),
    ],
  );

  // ---------------------------------------------------------------------
  // Layout da DIMOB (§6.9). "Layouts e tabelas são artefatos versionados com
  // vigência, JAMAIS constantes de código."
  //
  // Este layout é SINTÉTICO e está marcado como tal: a especificação oficial da
  // DIMOB muda por exercício e não pode ser inferida. `requires_confirmation`
  // impede que ele seja usado em produção sem alguém conferir contra o leiaute
  // publicado pela Receita Federal para o ano-calendário.
  // ---------------------------------------------------------------------
  await tx.query(
    `INSERT INTO app.configuration_set
       (organization_id, namespace, version, payload, valid_range, is_synthetic,
        requires_confirmation, legal_basis)
     VALUES ($1,'tax.dimob.layout',1,$2::jsonb, daterange('2020-01-01', NULL, '[)'), true, true,
             'Leiaute DIMOB — SINTÉTICO. Conferir contra o ato declaratório vigente do exercício antes de transmitir.')
     ON CONFLICT (organization_id, namespace, version) DO NOTHING`,
    [
      org,
      JSON.stringify({
        version: '2024-sintetico',
        recordTypes: ['DIMOB', 'R01', 'R02', 'T9'],
        fields: {
          R01: ['cpf_cnpj_locador', 'cpf_cnpj_locatario', 'valores_mensais', 'comissao', 'imposto'],
        },
        encoding: 'ISO-8859-1',
        note: 'Sintético — não transmitir sem conferência do leiaute oficial.',
      }),
    ],
  );

  // ---------------------------------------------------------------------
  // Régua de cobrança (§6.6), configurável por segmento.
  // ---------------------------------------------------------------------
  const dunning: Array<[number, number, string, string, boolean, string]> = [
    [1, -3, 'email', 'lembrete_pre_vencimento', false, 'notificar'],
    [2, 1, 'email', 'carta_cobranca', false, 'notificar'],
    [3, 5, 'whatsapp', 'carta_cobranca', false, 'notificar'],
    [4, 15, 'email', 'carta_cobranca', false, 'notificar'],
    [5, 30, 'carta', 'notificacao_extrajudicial', true, 'notificacao_extrajudicial'],
    [6, 45, 'cartorio', 'notificacao_extrajudicial', true, 'protesto'],
    [7, 60, 'carta', 'notificacao_extrajudicial', true, 'acao_despejo'],
  ];
  for (const [order, offset, channel, template, auth, action] of dunning) {
    await tx.query(
      `INSERT INTO app.dunning_rule
         (organization_id, segment, step_order, offset_days, channel, template_key,
          requires_authorization, action)
       VALUES ($1,'padrao',$2,$3,$4,$5,$6,$7)
       ON CONFLICT (organization_id, segment, step_order) DO NOTHING`,
      [org, order, offset, channel, template, auth, action],
    );
  }

  // ---------------------------------------------------------------------
  // Papéis (§10, segregação de funções). As alçadas abaixo referenciam estes
  // papéis por chave; sem eles, `approval_threshold` apontaria para o nada e a
  // verificação de alçada passaria a barrar todo mundo indistintamente.
  // ---------------------------------------------------------------------
  for (const [key, name, permissions] of [
    ['socio', 'Sócio', ['*']],
    ['gerente', 'Gerente', ['contract:*', 'finance:*', 'maintenance:approve', 'payout:approve']],
    ['operador', 'Operador', ['contract:read', 'finance:read', 'finance:write', 'maintenance:*']],
    ['corretor', 'Corretor', ['portfolio:read', 'crm:*']],
    ['auditor', 'Auditor', ['*:read']],
  ] as const) {
    await tx.query(
      `INSERT INTO app.role (organization_id, key, name, permissions, is_system, created_by)
       VALUES ($1,$2,$3,$4,true,$5)
       ON CONFLICT (organization_id, key) DO UPDATE
         SET name = EXCLUDED.name, permissions = EXCLUDED.permissions`,
      [org, key, name, permissions, ids.userId],
    );
  }

  // ---------------------------------------------------------------------
  // Alçadas de aprovação (§6.8, §10: segregação de funções).
  //
  // `max_cents` é o TETO que o papel pode aprovar; NULL é "sem teto". Aprovar
  // R$ 500 exige o menor papel cujo teto alcance o valor, não o maior.
  // ---------------------------------------------------------------------
  for (const [scope, max, role] of [
    ['manutencao', '100000', 'operador'],
    ['manutencao', '500000', 'gerente'],
    ['manutencao', null, 'socio'],
    ['pagamento', '1000000', 'gerente'],
    ['pagamento', null, 'socio'],
    ['repasse', null, 'gerente'],
  ] as const) {
    await tx.query(
      `INSERT INTO app.approval_threshold (organization_id, scope, max_cents, required_role_key)
       VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id, scope, required_role_key) DO NOTHING`,
      [org, scope, max, role],
    );
  }

  // ---------------------------------------------------------------------
  // Encargos recorrentes do imóvel (P-02, P-09) e concessionárias (P-03).
  // ---------------------------------------------------------------------
  await tx.query(
    `INSERT INTO app.recurring_charge
       (organization_id, property_id, property_unit_id, charge_type, description,
        amount_cents, periodicity, installments, due_day, liability, valid_range, created_by)
     SELECT $1,$2,$3,'condominio','condomínio',48000,'mensal',NULL,10,'locatario',
            daterange('2023-06-01', NULL, '[)'),$4
      WHERE NOT EXISTS (
        SELECT 1 FROM app.recurring_charge
         WHERE property_unit_id = $3 AND charge_type = 'condominio')`,
    [org, ids.propertyId, ids.propertyUnitId, ids.userId],
  );
  await tx.query(
    `INSERT INTO app.recurring_charge
       (organization_id, property_id, charge_type, description, amount_cents,
        periodicity, installments, due_day, liability, valid_range, created_by)
     SELECT $1,$2,'iptu','IPTU 2026',2066700,'parcelado',10,10,'locatario',
            daterange('2026-01-01','2027-01-01','[)'),$3
      WHERE NOT EXISTS (
        SELECT 1 FROM app.recurring_charge WHERE property_id = $2 AND charge_type = 'iptu')`,
    [org, ids.propertyId, ids.userId],
  );
  await tx.query(
    `INSERT INTO app.utility
       (organization_id, property_id, property_unit_id, utility_type, provider_name,
        installation_code, customer_code, payment_liability, created_by)
     SELECT $1,$2,$3,'energia','Concessionária Sintética S.A.','UC-99887766','CLI-4455',
            'locatario',$4
      WHERE NOT EXISTS (SELECT 1 FROM app.utility WHERE property_unit_id = $3)`,
    [org, ids.propertyId, ids.propertyUnitId, ids.userId],
  );

  // ---------------------------------------------------------------------
  // Documentação obrigatória por imóvel (P-15) — matriz tipo × status × prazo.
  // ---------------------------------------------------------------------
  for (const [docType, validUntil] of [
    ['matricula', null],
    ['habite_se', null],
    ['certidao_negativa_iptu', '2026-06-30'],
    ['apolice_incendio', '2026-09-30'],
  ] as const) {
    await tx.query(
      `INSERT INTO app.document_requirement
         (organization_id, entity, entity_id, document_type, required, responsible_user_id,
          due_date, valid_until, created_by)
       VALUES ($1,'property',$2,$3,true,$4,$5,$5,$4)
       ON CONFLICT (entity, entity_id, document_type) DO NOTHING`,
      [org, ids.propertyId, docType, ids.userId, validUntil],
    );
  }

  // ---------------------------------------------------------------------
  // Cartão de crédito e conta bancária (V-06).
  // ---------------------------------------------------------------------
  await tx.query(
    `INSERT INTO app.bank_account
       (organization_id, legal_entity_id, bank_code, branch, number, kind, created_by)
     VALUES ($1,$2,'001','0001','123456-7','corrente',$3)
     ON CONFLICT (legal_entity_id, bank_code, branch, number) DO NOTHING`,
    [org, ids.legalEntityId, ids.userId],
  );
  await tx.query(
    `INSERT INTO app.credit_card
       (organization_id, legal_entity_id, issuer, brand, last4, holder_name,
        closing_day, due_day, created_by)
     SELECT $1,$2,'Banco Sintético','VISA','4321','HOLDING DEMONSTRACAO',20,28,$3
      WHERE NOT EXISTS (SELECT 1 FROM app.credit_card WHERE legal_entity_id = $2)`,
    [org, ids.legalEntityId, ids.userId],
  );

  // ---------------------------------------------------------------------
  // Regras de classificação iniciais (§6.5) — determinísticas, do usuário.
  // ---------------------------------------------------------------------
  for (const [pattern, accountCode] of [
    ['CONDOMINIO', '4.1.02'],
    ['IPTU', '4.1.01'],
    ['SEGURO', '4.1.04'],
    ['TARIFA', '4.2.04'],
  ] as const) {
    await tx.query(
      `INSERT INTO app.classification_rule
         (organization_id, precedence, matcher, pattern, chart_account_id, origin, created_by)
       SELECT $1, 10, 'contains', $2, coa.id, 'usuario', $4
         FROM app.chart_of_account coa
        WHERE coa.organization_id = $1 AND coa.code = $3
       ON CONFLICT (organization_id, matcher, pattern) DO NOTHING`,
      [org, pattern, accountCode, ids.userId],
    );
  }

  // ---------------------------------------------------------------------
  // Competência fiscal aberta para a organização.
  // ---------------------------------------------------------------------
  await tx.query(
    `INSERT INTO app.fiscal_period (organization_id, legal_entity_id, competence, state, created_by)
     SELECT $1,$2, date_trunc('month', CURRENT_DATE)::date, 'aberto', $3
      WHERE NOT EXISTS (
        SELECT 1 FROM app.fiscal_period
         WHERE legal_entity_id = $2 AND competence = date_trunc('month', CURRENT_DATE)::date)`,
    [org, ids.legalEntityId, ids.userId],
  );
}

/**
 * Documento SINTÉTICO no formato do parser fake: páginas delimitadas, campos
 * com citação (`campo:: valor :: confiança`) e cláusulas (`# título`).
 *
 * O campo `activity_sector` chega marcado `sem_citacao` DE PROPÓSITO: é o que
 * exercita a rejeição do §7.2 no caminho feliz do seed.
 */
export const SYNTHETIC_LEASE_DOCUMENT = `# CLÁUSULA 1ª — OBJETO
O imóvel situado na Av. Paulista, 1000, conjunto 904, São Paulo/SP, destina-se a uso não residencial.
purpose:: nao_residencial :: 0.98
---PAGE---
# CLÁUSULA 2ª — PRAZO E VIGÊNCIA
A locação vigora por sessenta meses.
readjust_period_months:: 12 :: 0.99
due_day:: 10 :: 0.985
---PAGE---
# CLÁUSULA 3ª — ALUGUEL E REAJUSTE
O aluguel mensal é reajustado anualmente pela variação acumulada do IPCA, observada defasagem de dois meses, vedada a redução do valor locatício.
base_rent:: 1120000 :: 0.987
index_code:: IPCA :: 0.994
index_lag_months:: 2 :: 0.94
---PAGE---
# CLÁUSULA 4ª — MORA
O atraso sujeita o locatário a multa de dez por cento, juros de mora de um por cento ao mês e correção monetária.
late_penalty_percent:: 10 :: 0.972
---PAGE---
# CLÁUSULA 5ª — RAMO DE ATIVIDADE
O locatário exerce atividade de tecnologia.
activity_sector:: sem_citacao Servicos de tecnologia :: 0.91
---PAGE---
# CLÁUSULA 6ª — CESSÃO E SUBLOCAÇÃO
Fica facultada ao locatário a cessão integral do contrato a qualquer terceiro, independentemente de anuência do locador, bem como a sublocação parcial ou total do imóvel sem comunicação prévia, renunciando o locador a qualquer oposição.
`;

/** Extrato bancário sintético no formato do parser fake: data;descritor;centavos. */
export const SYNTHETIC_STATEMENT = [
  '2026-07-10;PIX RECEBIDO LOCATARIA COMERCIAL LTDA;1279462',
  '2026-07-12;TARIFA MANUTENCAO CONTA;-3500',
  '2026-07-15;PAGTO CONDOMINIO EDIF PAULISTA;-48000',
  'linha corrompida sem separador',
  // Reenvio dois dias depois, mesmo valor e mesmo pagador: o caso clássico de
  // pagamento em duplicidade. Vai para `duplicado_suspeito`, nunca decidido
  // automaticamente — cobrança legítima repetida também existe (§6.5).
  '2026-07-12;PIX RECEBIDO LOCATARIA COMERCIAL LTDA;1279462',
  '2026-07-22;;;valor invalido',
].join('\n');

/** Fatura de cartão sintética. */
export const SYNTHETIC_CARD_INVOICE = [
  '2026-07-03;SOFTWARE ASSINATURA MENSAL;-29900',
  '2026-07-08;POSTO COMBUSTIVEL VIAGEM;-18500',
  '2026-07-11;CONDOMINIO EDIF PAULISTA TAXA EXTRA;-12000',
  '2026-07-19;MATERIAL MANUTENCAO PREDIAL;-45600',
  '2026-07-25;ESTORNO SOFTWARE ASSINATURA;29900',
].join('\n');
