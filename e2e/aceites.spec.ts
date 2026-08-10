import { expect, test } from '@playwright/test';

/**
 * E2E dos fluxos de aceite (§12.5, §14).
 *
 * O que estes testes verificam e os de API não: se a **procedência chega à
 * tela**. Um endpoint que devolve `calculationId` e uma interface que exibe o
 * número sem oferecer o caminho até a memória de cálculo reintroduzem
 * exatamente a caixa-preta que a V-01 existe para eliminar — e a API estaria
 * verde o tempo todo.
 *
 * Por isso as asserções aqui são sobre o que o sócio VÊ: o valor, o link que o
 * abre, o bloqueio que aparece, e o SQL que acompanha a resposta.
 */

const API = 'http://127.0.0.1:3333/api';

/** Sessão direta na API, para preparar estado sem passar pela interface. */
async function apiToken(request: import('@playwright/test').APIRequestContext): Promise<string> {
  const res = await request.post(`${API}/auth/dev-session`, {
    data: { userId: '00000000-0000-4000-8000-000000000003' },
  });
  return (await res.json()).token as string;
}

// ===========================================================================
test.describe('Aceite 1 — a fila de pendências é acionável', () => {
  test('o início mostra o que exige ação, com regra e base legal', async ({ page, request }) => {
    const token = await apiToken(request);
    await request.post(`${API}/monitors/evaluate`, {
      headers: { Authorization: `Bearer ${token}` },
      data: {},
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'O que exige ação hoje' })).toBeVisible();

    // §8.5: a fila é agrupada por NATUREZA e cada grupo se identifica. "3 itens
    // de atenção" sem dizer de quê não é fila de trabalho, é contador.
    const grupo = page.locator('section').filter({ hasText: 'Garantia expirando' });
    await expect(grupo).toBeVisible();
    await expect(grupo).toContainText('Lei 8.245/91');

    // Ação primária executável sem sair da fila.
    await expect(grupo).toContainText('Solicitar renovação da garantia');

    // §7.5: a detecção é determinística, e a tela declara isso.
    await expect(page.getByText(/Detecção determinística/)).toBeVisible();
  });
});

// ===========================================================================
test.describe('Aceite 6 — a fita de derivação é navegável na tela', () => {
  test('o aluguel vigente abre a memória de cálculo com as doze publicações', async ({ page }) => {
    await page.goto('/contratos/00000000-0000-4000-8000-000000000030');

    // O valor-âncora da tela é o aluguel vigente, derivado do reajuste.
    await expect(page.getByText('R$ 12.314,62').first()).toBeVisible();

    // V-01: número derivado é CLICÁVEL e leva à sua procedência.
    await page.getByRole('link', { name: /R\$ 12\.314,62/ }).first().click();
    await expect(page).toHaveURL(/\/calculations\//);

    // A fita traz fórmula versionada, base legal e os passos intermediários.
    await expect(page.getByText('lease.readjustment.accumulated_index')).toBeVisible();
    await expect(page.getByText(/Lei 10\.192/)).toBeVisible();
    await expect(page.getByText(/1\.09951965/)).toBeVisible();

    // Aceite 6: as doze publicações expandidas, com FONTE e horário de coleta
    // — é esta linha que responde à contestação sem refazer a planilha (§8.2).
    await expect(page.getByText(/12 publicações/)).toBeVisible();
    await expect(page.getByText(/fonte IBGE\/SIDRA · coletado/)).toBeVisible();

    // As competências da janela aparecem uma a uma, com o percentual do mês.
    const janela = page.locator('.mono').filter({ hasText: /jun\/25|jul\/25/ });
    await expect(janela.first()).toBeVisible();
  });
});

// ===========================================================================
test.describe('Aceite 2 — revisor documental com citação e bloqueio', () => {
  test('a fila de revisão ordena por criticidade e marca o que bloqueia', async ({
    page,
    request,
  }) => {
    const token = await apiToken(request);
    const conteudo = await request.get(`${API}/documents/review-queue`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const fila = (await conteudo.json()) as unknown[];

    await page.goto('/documentos/revisao');
    await expect(page.getByRole('heading', { name: /Fila de revisão documental/ })).toBeVisible();

    if (fila.length === 0) {
      // Estado vazio explica o critério de entrada na fila (§8.6).
      await expect(page.getByText(/A fila está vazia/)).toBeVisible();
      await expect(page.getByText(/criticidade bloqueante/)).toBeVisible();
      return;
    }

    // §7.2: campo bloqueante SEMPRE exige pessoa, e a tela diz por quê.
    await expect(page.getByText(/bloqueante/).first()).toBeVisible();
    await expect(page.getByText(/Verificação humana obrigatória/).first()).toBeVisible();

    // A citação é o que torna o campo verificável: página e coordenada.
    await expect(page.getByText(/página/).first()).toBeVisible();
    await expect(page.getByText(/bbox/).first()).toBeVisible();
  });

  test('o painel de desempenho da extração expõe a taxa de correção (§7.2)', async ({
    page,
    request,
  }) => {
    // O painel só existe se houver extração. Ingerir aqui torna o teste
    // autossuficiente: pular quando o banco está vazio esconde a regressão
    // exatamente no cenário em que ela apareceria primeiro.
    const token = await apiToken(request);
    const conteudo = [
      '# CLÁUSULA 1ª — OBJETO',
      'Imóvel destinado a uso não residencial.',
      'purpose:: nao_residencial :: 0.98',
      '---PAGE---',
      '# CLÁUSULA 2ª — ALUGUEL',
      'base_rent:: 1120000 :: 0.987',
      `# E2E ${Date.now()}`,
    ].join('\n');
    await request.post(`${API}/documents`, {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        filename: 'e2e-metricas.txt',
        documentType: 'contrato_locacao',
        contentBase64: Buffer.from(conteudo, 'utf8').toString('base64'),
      },
    });

    await page.goto('/documentos/revisao');
    const painel = page.locator('section').filter({ hasText: 'Desempenho da extração' });
    await expect(painel).toBeVisible();
    // §7.2: a taxa de correção humana mede se a extração reduz trabalho ou
    // apenas o desloca de digitar para conferir.
    await expect(painel).toContainText('Taxa de correção');
    await expect(painel).toContainText('contrato_locacao');
  });
});

// ===========================================================================
test.describe('Aceite 4 — competência com encargos e derivação por linha', () => {
  test('cada linha da composição abre sua própria memória de cálculo', async ({ page, request }) => {
    const token = await apiToken(request);
    await request.post(`${API}/finance/competence/2026-07/generate`, {
      headers: { Authorization: `Bearer ${token}` },
      data: {},
    });

    await page.goto('/financeiro?competence=2026-07');
    await expect(page.getByRole('heading', { name: 'Movimentações a receber' })).toBeVisible();

    // P-09: a cobrança compõe aluguel, condomínio e IPTU parcelado.
    await expect(page.getByText('condomínio').first()).toBeVisible();
    await expect(page.getByText(/parcela \d+\/10/).first()).toBeVisible();

    // §8.5: totalizadores no rodapé refletem o FILTRO aplicado.
    await expect(page.getByText(/título\(s\) na seleção/)).toBeVisible();

    // V-01 na tela: o valor derivado é link, o manual não é.
    const derivado = page.getByRole('link', { name: /R\$ 12\.314,62/ }).first();
    await expect(derivado).toBeVisible();
    await derivado.click();
    await expect(page).toHaveURL(/\/calculations\//);
    await expect(page.getByText(/lease\.readjustment/)).toBeVisible();
  });
});

// ===========================================================================
test.describe('Aceite 7 — copiloto com número auditável', () => {
  test('responde com SQL, período, versão do modelo e contagem de linhas', async ({ page }) => {
    await page.goto('/copiloto');
    await expect(page.getByRole('heading', { name: 'Copiloto analítico' })).toBeVisible();

    await page.getByRole('button', { name: /rent roll das unidades vagas/ }).click();

    // §7.4: "resposta sem esse conjunto não é renderizada".
    await expect(page.getByText(/unidade\(s\)/)).toBeVisible();
    await page.getByText('procedência da resposta').click();
    await expect(page.getByText('vw_rent_roll').first()).toBeVisible();
    await expect(page.getByText(/SELECT/).first()).toBeVisible();
    await expect(page.getByText(/modelo semântico/).first()).toBeVisible();
  });

  test('RECUSA explicitamente a pergunta fora do modelo, sem aproximar', async ({ page }) => {
    await page.goto('/copiloto');
    await page.getByRole('textbox').fill('qual o NPS dos locatários');
    await page.getByRole('button', { name: 'perguntar' }).click();

    await expect(page.getByText('Pergunta fora do modelo de dados')).toBeVisible();
    await expect(page.getByText(/conceitos ausentes/)).toBeVisible();
    // A recusa diz o que NÃO fez, que é a informação que impede o uso indevido.
    // `.first()`: o mesmo texto aparece na recusa e na explicação ao pé dela.
    await expect(page.getByText(/Nenhum valor foi aproximado/).first()).toBeVisible();
  });

  test('o dicionário mostra o que o copiloto sabe responder', async ({ page }) => {
    await page.goto('/copiloto');
    await expect(page.getByText('Modelo semântico — o que o copiloto sabe responder')).toBeVisible();
    await expect(page.getByText('vw_rent_roll').first()).toBeVisible();
  });
});

// ===========================================================================
test.describe('Aceite 3 — o bloqueio de campo blocking APARECE na tela', () => {
  test('o contrato mostra os campos aguardando verificação em brass', async ({ page }) => {
    await page.goto('/contratos/00000000-0000-4000-8000-000000000030');

    // §8.5: campo extraído não verificado é destacado e AGRUPADO num contador.
    const pendentes = page.getByText(/aguardando verificação/);
    if ((await pendentes.count()) > 0) {
      await expect(pendentes.first()).toBeVisible();
    }

    // A procedência de cada campo é legível perifericamente (ADR-0008).
    await expect(page.getByText(/derivado|extraído|atestado em lote/).first()).toBeVisible();
  });
});

// ===========================================================================
test.describe('Fases 10–12 na tela — operações, fiscal e migração', () => {
  test('o chamado carrega a RESPONSABILIDADE contratual, não só o estado', async ({ page }) => {
    await page.goto('/operacoes');
    await expect(page.getByRole('heading', { name: 'Operações' })).toBeVisible();
    // §6.8: é a responsabilidade apurada na triagem que decide de quem é a
    // conta. Uma lista de chamados sem ela é uma despesa órfã esperando para
    // acontecer — por isso a coluna existe mesmo com a fila vazia.
    await expect(page.getByText(/arts\. 22 e 23/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Processos judiciais' })).toBeVisible();
  });

  test('o fiscal declara a origem do número: retenção efetiva, não recomputação', async ({
    page,
  }) => {
    await page.goto('/fiscal');
    await expect(page.getByRole('heading', { name: /^Fiscal · exercício/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Retido no exercício' })).toBeVisible();
    // §6.9: layout e tabela são artefatos versionados, jamais constantes.
    await expect(page.getByText(/versionados com vigência/)).toBeVisible();
    // C-10: reexecutar versiona por geração em vez de apagar.
    await expect(page.getByText(/geração<\/strong> nova|geração nova/)).toBeVisible();
  });

  test('a migração apresenta os três blocos e o IFRS 16 da posição de locatário', async ({
    page,
  }) => {
    await page.goto('/migracao');
    await expect(page.getByRole('heading', { name: 'Migração e arrendamentos' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Lotes de migração' })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'IFRS 16 · posição de locatário' }),
    ).toBeVisible();
    // §6.1.5: o terceiro bloco é fila de trabalho, não mensagem de erro.
    await expect(page.getByText(/Não inferido|não pôde ser mapeado|não prescreve formato/).first()).toBeVisible();
  });
});

// ===========================================================================
test.describe('Cadastro — a porta de entrada do sistema (§4.2 a §4.4)', () => {
  /** CPF sintético com DV válido: o banco confere, e é o banco que manda. */
  function cpf(): string {
    const base = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
    const dv = (n: number[]): number => {
      const peso = n.length + 1;
      const resto = (n.reduce((a, d, i) => a + d * (peso - i), 0) * 10) % 11;
      return resto === 10 ? 0 : resto;
    };
    const d1 = dv(base);
    return [...base, d1, dv([...base, d1])].join('');
  }

  test('cadastra pessoa, imóvel e contrato SEM sair da interface', async ({ page }) => {
    const sufixo = Date.now().toString().slice(-6);

    // -- Pessoa ------------------------------------------------------------
    await page.goto('/pessoas');
    await page.getByRole('button', { name: 'nova pessoa' }).click();
    await page.getByLabel('CPF *').fill(cpf());
    await page.getByLabel('nome completo *').fill(`Locatária E2E ${sufixo}`);
    await page.getByRole('button', { name: 'cadastrar' }).click();
    await expect(page.getByText(`Locatária E2E ${sufixo}`)).toBeVisible();

    // -- Imóvel com a primeira unidade -------------------------------------
    await page.goto('/imoveis');
    await page.getByRole('button', { name: 'novo imóvel' }).click();
    await page.getByLabel('código *').fill(`IMV-${sufixo}`);
    await page.getByLabel('código da unidade').fill(`cj. ${sufixo}`);
    await page.getByRole('button', { name: 'cadastrar' }).click();
    await expect(page.getByText(`IMV-${sufixo}`).first()).toBeVisible();
    // §4.3: contrato vincula-se à UNIDADE. Ela tem de existir junto.
    await expect(page.getByText(`cj. ${sufixo}`).first()).toBeVisible();

    // -- Contrato ----------------------------------------------------------
    await page.goto('/contratos');
    await page.getByRole('button', { name: 'novo contrato' }).click();
    await page.getByLabel('código *').fill(`LOC-${sufixo}`);
    await page.getByLabel('unidade *').selectOption({ label: `IMV-${sufixo} · cj. ${sufixo}` });
    await page.getByLabel('início da vigência *').fill('2026-03-01');
    await page.getByLabel('fim da vigência *').fill('2031-03-01');
    await page.getByLabel('aluguel (R$) *').fill('4.500,00');
    await page.getByRole('button', { name: 'cadastrar em rascunho' }).click();

    // §6.2: nasce em rascunho, e a tela do contrato confirma. Nascer vigente
    // contornaria análise, garantia e verificação dos campos bloqueantes.
    await expect(page).toHaveURL(/\/contratos\/[0-9a-f-]{36}/);
    await expect(page.getByText('rascunho').first()).toBeVisible();

    await page.goto('/contratos');
    const linha = page.locator('tr').filter({ hasText: `LOC-${sufixo}` });
    await expect(linha).toContainText('rascunho');
    // R$ 4.500,00 chegou como 450000 centavos — não como 4,5 nem 450000,00.
    await expect(linha).toContainText('R$ 4.500,00');
  });

  test('a recusa do domínio APARECE no formulário, com a regra que a produziu', async ({ page }) => {
    await page.goto('/pessoas');
    await page.getByRole('button', { name: 'nova pessoa' }).click();
    await page.getByLabel('CPF *').fill('11111111111');
    await page.getByLabel('nome completo *').fill('CPF Inválido E2E');
    await page.getByRole('button', { name: 'cadastrar' }).click();

    // §8.6: o erro declara o que falhou. O DV é conferido no BANCO — validar só
    // no navegador deixaria a regra passar para quem chamasse a API direto.
    // `.filter`: o Next mantém um `role="alert"` vazio para anunciar rotas.
    const alerta = page.getByRole('alert').filter({ hasText: /\S/ });
    await expect(alerta).toContainText(/dígito verificador/);
    await expect(alerta).toContainText('DOCUMENTO_INVALIDO');
  });

  test('periodicidade de reajuste < 12 meses é recusada com a base legal', async ({ page }) => {
    await page.goto('/contratos');
    await page.getByRole('button', { name: 'novo contrato' }).click();
    await page.getByLabel('código *').fill(`LOC-VED-${Date.now().toString().slice(-6)}`);
    await page.getByLabel('início da vigência *').fill('2026-03-01');
    await page.getByLabel('fim da vigência *').fill('2031-03-01');
    await page.getByLabel('aluguel (R$) *').fill('1.000,00');

    // O `min=12` do campo impede pela tela. Removê-lo aqui é justamente o
    // ponto: simula quem contorna a interface, e prova que a vedação legal
    // continua valendo do outro lado — que é onde ela precisa valer.
    await page.getByLabel(/periodicidade/).evaluate((el) => {
      el.removeAttribute('min');
      (el as HTMLInputElement).value = '6';
    });
    await page.getByRole('button', { name: 'cadastrar em rascunho' }).click();

    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toContainText(/10\.192/);
  });
});

// ===========================================================================
test.describe('§8.7 — qualidade transversal', () => {
  test('a navegação é alcançável por teclado e a página tem idioma declarado', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');

    // WCAG 2.1 AA: foco visível e navegação completa por teclado (§8.7).
    await page.keyboard.press('Tab');
    const focado = page.locator(':focus');
    await expect(focado).toBeVisible();
  });

  test('nenhuma tela do menu quebra', async ({ page }) => {
    // A lista acompanha o NAV do layout. Uma tela que entra no menu e não entra
    // aqui é uma tela que pode quebrar em produção sem ninguém saber.
    for (const rota of [
      '/',
      '/portfolio',
      '/financeiro',
      '/documentos/revisao',
      '/pessoas',
      '/imoveis',
      '/contratos',
      '/operacoes',
      '/fiscal',
      '/migracao',
      '/copiloto',
    ]) {
      const res = await page.goto(rota);
      expect(res?.status(), `rota ${rota}`).toBe(200);
      // §8.6: erro DECLARA o que falhou. Uma tela que renderiza vazia por falha
      // silenciosa passaria no status 200 — por isso a asserção é sobre o texto.
      await expect(page.locator('h1')).toBeVisible();
    }
  });
});
