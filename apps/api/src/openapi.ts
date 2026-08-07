import type { DocumentBuilder, OpenAPIObject } from '@nestjs/swagger';

/**
 * Contrato público da API (§1.4, §11).
 *
 * A descrição não repete a lista de rotas — isso o gerador já faz. Ela declara
 * as três invariantes que um cliente precisa conhecer ANTES de integrar, e que
 * nenhum schema de rota comunicaria:
 *
 *   1. Todo endpoint mutador aceita `Idempotency-Key`.
 *   2. Todo valor derivado carrega `calculationId` — e nunca aparece sem ele.
 *   3. Erro de negócio traz `code` estável, e é por ele que o cliente decide,
 *      nunca pelo texto da mensagem.
 */
export function buildOpenApiConfig(builder: DocumentBuilder): Omit<OpenAPIObject, 'paths'> {
  return builder
    .setTitle('Plataforma de Gestão Imobiliária e Patrimonial')
    .setDescription(
      [
        'Núcleo único para administração de terceiros e patrimônio próprio.',
        '',
        '### Autenticação',
        '',
        'Sessão **opaca** emitida pelo servidor, enviada em `Authorization: Bearer <token>`.',
        'O token não carrega claims: revogar a sessão tem efeito imediato, o que um JWT',
        'auto-contido não permite.',
        '',
        '### Idempotência',
        '',
        'Todo endpoint mutador aceita `Idempotency-Key`. Reprocessar uma requisição com a',
        'mesma chave devolve o resultado original em vez de duplicar o efeito — geração de',
        'competência, emissão de cobrança e repasse dependem disso.',
        '',
        '### Valores derivados',
        '',
        'Nenhum número calculado pelo sistema é devolvido sem `calculationId`. O objeto',
        '`Calculation` correspondente traz a fórmula versionada, os inputs, os passos',
        'intermediários e as referências até o documento fonte (`GET /calculations/{id}`).',
        'Um cliente que exiba valor derivado sem oferecer o caminho até a memória de',
        'cálculo está reintroduzindo a caixa-preta que esta API existe para eliminar.',
        '',
        '### Erros',
        '',
        'Respostas de erro carregam `code` estável além de `message`. Integre pelo `code`:',
        'a mensagem é redigida para pessoas e muda sem aviso.',
        '',
        '| Código HTTP | Significado nesta API |',
        '|---|---|',
        '| 401 | Sessão ausente, expirada ou revogada. |',
        '| 403 | Autenticado, mas sem a alçada exigida pelo valor da operação. |',
        '| 404 | Recurso inexistente **ou** fora da organização do chamador (RLS). |',
        '| 409 | Conflito de estado: transição inválida na FSM, ou provedor indisponível. |',
        '| 422 | Estado alcançável, mas uma guarda de negócio o impede. O corpo diz qual. |',
        '',
        'A distinção entre 409 e 422 é deliberada: 409 significa "esta transição não',
        'existe", 422 significa "existe, e falta isto". Só a segunda dá ao cliente uma',
        'fila de trabalho.',
        '',
        '### Dados sintéticos',
        '',
        'Publicações de índice, tabelas de IRRF e leiautes fiscais do ambiente de',
        'desenvolvimento são **sintéticos** e estão marcados como tal em',
        '`configuration_set.is_synthetic`. Nenhum deles é parâmetro normativo real.',
      ].join('\n'),
    )
    .setVersion('0.1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description: 'Token opaco de sessão. Em desenvolvimento: POST /api/auth/dev-session.',
      },
      'sessao',
    )
    .addGlobalParameters({
      name: 'Idempotency-Key',
      in: 'header',
      required: false,
      description:
        'Chave de idempotência para endpoints mutadores (§3.3.4). Reprocessar com a mesma ' +
        'chave devolve o resultado original em vez de duplicar o efeito.',
      schema: { type: 'string' },
    })
    .addTag('calculations', 'Memória de cálculo — a fita de derivação (§5.1, V-01)')
    .addTag('contracts', 'Ciclo de vida do contrato, aditivos e assinatura (§6.2)')
    .addTag('documents', 'Ingestão, extração com citação e fila de revisão (§6.3, V-02)')
    .addTag('finance', 'Competência, cobrança, liquidação e repasse (§6.4)')
    .addTag('reconciliation', 'Importação, classificação e conciliação (§6.5, V-06)')
    .addTag('intelligence', 'Monitores, copiloto, minutas e simulador (§7)')
    .addTag('operations', 'Vistorias, chamados, jurídico e CRM (§6.8, §6.10)')
    .addTag('tax', 'IRRF, NFS-e, DIMOB e informes (§6.9, V-07)')
    .addTag('lifecycle', 'Migração assistida, IFRS 16 e rescisão (§6.1, §6.7, V-09, V-10)')
    .addTag('semantic', 'Camada semântica curada consumida pelo copiloto (§7.4)')
    .build();
}
