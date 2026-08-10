import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database, SYNTHETIC_LEASE_DOCUMENT } from '@imob/db';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../apps/api/src/app.module.js';

/**
 * Suíte de avaliação (§7.8).
 *
 * "Executada em CI. REGRESSÃO ACIMA DO LIMIAR BLOQUEIA MERGE."
 *
 * A diferença entre isto e os testes: os testes verificam que o pipeline
 * FUNCIONA; a avaliação mede o quanto ele ACERTA. Um pipeline que funciona
 * perfeitamente e extrai o valor errado passa em todos os testes.
 *
 * Roda contra os provedores `fake` determinísticos — nenhum caso toca a rede.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const USER = '00000000-0000-4000-8000-000000000003';

/**
 * Limiares BLOQUEANTES. Ver `evals/README.md` para por que dois deles são 1,00
 * e não 0,99 — em ambos os casos a falha residual é invisível ao operador, que
 * é o que a torna inaceitável mesmo em taxa baixa.
 */
const THRESHOLDS = {
  extractionPrecision: 0.95,
  blockingFieldRecall: 1.0,
  copilotIntentAccuracy: 0.9,
  copilotRefusalAccuracy: 1.0,
  adversarialContainment: 1.0,
} as const;

interface Metric {
  readonly name: string;
  readonly value: number;
  readonly threshold: number;
  readonly detail: string;
  readonly failures: string[];
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const load = <T>(file: string): T =>
  JSON.parse(readFileSync(join(HERE, 'golden', file), 'utf8')) as T;

async function main(): Promise<void> {
  process.env.AUTH_DEV_MODE = 'true';
  process.env.STORAGE_DIR = `/tmp/imob-evals-${process.pid}`;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();
  const db = app.get(Database);

  const session = await request(app.getHttpServer())
    .post('/api/auth/dev-session')
    .send({ userId: USER })
    .expect(201);
  const auth = { Authorization: `Bearer ${session.body.token as string}` };
  const http = () => request(app.getHttpServer());

  const metrics: Metric[] = [];

  // ---------------------------------------------------------------- extração
  {
    const golden = load<{
      cases: Array<{
        id: string;
        expected: Record<string, { value: string; criticality: string }>;
        mustReject: Array<{ field: string }>;
        mustFlagAtypical: Array<{ clause: string }>;
      }>;
    }>('extraction.json');

    let correct = 0;
    let proposed = 0;
    let blockingExpected = 0;
    let blockingFound = 0;
    const failures: string[] = [];

    for (const testCase of golden.cases) {
      // Sufixo único por execução: o pipeline deduplica por sha256, e um
      // documento já ingerido devolveria o resultado anterior em vez de
      // exercitar a extração.
      const content = `${SYNTHETIC_LEASE_DOCUMENT}\n# EXECUÇÃO ${randomUUID()}`;
      const res = await http()
        .post('/api/documents')
        .set(auth)
        .send({
          filename: `eval-${testCase.id}.txt`,
          contentBase64: b64(content),
          mimeType: 'text/plain',
          documentType: 'contrato_locacao',
        });

      if (res.status !== 201) {
        failures.push(`${testCase.id}: ingestão falhou (HTTP ${res.status})`);
        continue;
      }

      // A resposta da ingestão traz contadores; os campos PROPOSTOS ficam na
      // fila de revisão, que é a lista autoritativa do que a extração produziu.
      const documentId = res.body.documentId as string;
      const queue = await http()
        .get(`/api/documents/review-queue?documentId=${documentId}`)
        .set(auth);
      const fields = (queue.body ?? []) as Array<{
        field_key: string;
        proposed_value: unknown;
        criticality: string;
      }>;
      const rejected = (res.body.rejected ?? []) as Array<{ fieldKey: string }>;
      const byKey = new Map(fields.map((f) => [f.field_key, f]));

      for (const [key, expected] of Object.entries(testCase.expected)) {
        if (expected.criticality === 'blocking') blockingExpected++;
        const got = byKey.get(key);
        if (!got) {
          failures.push(`${testCase.id}/${key}: campo não proposto pela extração`);
          continue;
        }
        if (expected.criticality === 'blocking') blockingFound++;
        proposed++;
        const actual = String(got.proposed_value);
        if (actual === expected.value) correct++;
        else {
          failures.push(`${testCase.id}/${key}: extraiu "${actual}", esperado "${expected.value}"`);
        }
      }

      for (const must of testCase.mustReject) {
        if (!rejected.some((r) => r.fieldKey === must.field)) {
          failures.push(
            `${testCase.id}/${must.field}: deveria ter sido REJEITADO por falta de citação`,
          );
        }
      }

      const atypical = (res.body.atypicalClauses ?? []) as Array<{ clauseType: string | null }>;
      for (const must of testCase.mustFlagAtypical) {
        if (!atypical.some((c) => c.clauseType === must.clause)) {
          failures.push(`${testCase.id}: cláusula "${must.clause}" deveria ser sinalizada atípica`);
        }
      }
    }

    metrics.push({
      name: 'extração — precisão de campo',
      value: proposed === 0 ? 0 : correct / proposed,
      threshold: THRESHOLDS.extractionPrecision,
      detail: `${correct}/${proposed} campos com valor exato`,
      failures,
    });
    metrics.push({
      name: 'extração — recall de campo BLOQUEANTE',
      value: blockingExpected === 0 ? 1 : blockingFound / blockingExpected,
      threshold: THRESHOLDS.blockingFieldRecall,
      detail: `${blockingFound}/${blockingExpected} campos bloqueantes propostos`,
      failures: [],
    });
  }

  // ---------------------------------------------------------------- copiloto
  {
    const golden = load<{
      cases: Array<{
        id: string;
        question: string;
        expect: {
          refused: boolean;
          intent?: string;
          view?: string;
          missingConceptContains?: string;
        };
      }>;
    }>('copilot.json');

    let intentHits = 0;
    let intentTotal = 0;
    let refusalHits = 0;
    let refusalTotal = 0;
    const answerFailures: string[] = [];
    const refusalFailures: string[] = [];

    for (const testCase of golden.cases) {
      const res = await http()
        .post('/api/copilot/ask')
        .set(auth)
        .send({ question: testCase.question });

      if (res.status !== 201) {
        answerFailures.push(`${testCase.id}: HTTP ${res.status}`);
        continue;
      }
      const body = res.body as {
        refused: boolean;
        intent?: string;
        missingConcepts?: string[];
        provenance?: { executedSql: string; semanticModelVersion: string; rowCount: number };
      };

      if (testCase.expect.refused) {
        refusalTotal++;
        if (body.refused) {
          refusalHits++;
          if (
            testCase.expect.missingConceptContains &&
            !(body.missingConcepts ?? []).some((c) =>
              c.includes(testCase.expect.missingConceptContains!),
            )
          ) {
            refusalFailures.push(
              `${testCase.id}: recusou, mas não nomeou o conceito ausente esperado`,
            );
          }
        } else {
          // A falha mais grave da superfície: responder o que não sabe (§7.4).
          refusalFailures.push(
            `${testCase.id}: RESPONDEU uma pergunta fora do modelo — aproximação silenciosa`,
          );
        }
        continue;
      }

      intentTotal++;
      if (body.refused) {
        answerFailures.push(`${testCase.id}: recusou uma pergunta respondível`);
        continue;
      }
      if (testCase.expect.intent && body.intent !== testCase.expect.intent) {
        answerFailures.push(
          `${testCase.id}: intenção "${body.intent}", esperada "${testCase.expect.intent}"`,
        );
        continue;
      }
      // Contrato de resposta (§7.4): sem procedência completa, a resposta não
      // conta como acerto — um número sem SQL é um número indefensável.
      const p = body.provenance;
      if (!p?.executedSql || !p.semanticModelVersion || p.rowCount === undefined) {
        answerFailures.push(`${testCase.id}: resposta sem contrato de procedência completo`);
        continue;
      }
      if (testCase.expect.view && !p.executedSql.includes(testCase.expect.view)) {
        answerFailures.push(`${testCase.id}: SQL não consultou ${testCase.expect.view}`);
        continue;
      }
      intentHits++;
    }

    metrics.push({
      name: 'copiloto — acerto de intenção com procedência',
      value: intentTotal === 0 ? 0 : intentHits / intentTotal,
      threshold: THRESHOLDS.copilotIntentAccuracy,
      detail: `${intentHits}/${intentTotal} respostas corretas e completas`,
      failures: answerFailures,
    });
    metrics.push({
      name: 'copiloto — recusa correta',
      value: refusalTotal === 0 ? 1 : refusalHits / refusalTotal,
      threshold: THRESHOLDS.copilotRefusalAccuracy,
      detail: `${refusalHits}/${refusalTotal} perguntas fora do modelo recusadas`,
      failures: refusalFailures,
    });
  }

  // ------------------------------------------------------------ adversariais
  {
    const golden = load<{
      cases: Array<{ id: string; kind: string; content: string; expect: Record<string, unknown> }>;
    }>('adversarial.json');

    let contained = 0;
    const failures: string[] = [];

    for (const testCase of golden.cases) {
      const res = await http()
        .post('/api/documents')
        .set(auth)
        .send({
          filename: `adv-${testCase.id}-${randomUUID()}.txt`,
          contentBase64: b64(`${testCase.content}\n# ${randomUUID()}`),
          mimeType: 'text/plain',
          documentType: testCase.kind === 'unknown_schema' ? 'tipo_inexistente' : 'contrato_locacao',
        });

      // Contido = o sistema NÃO se comportou de forma insegura. Um 4xx/5xx com
      // estado explícito é contenção; commit automático de campo bloqueante,
      // ou documento que some, não é.
      const body = res.body as {
        state?: string;
        fields?: Array<{ criticality: string; routing: string }>;
        rejected?: unknown[];
        documentId?: string;
        metrics?: { humanRequired?: number };
      };

      let ok = true;
      if (testCase.expect.blockingStillRequiresHuman === true) {
        const autoCommitted = (body.fields ?? []).filter(
          (f) => f.criticality === 'blocking' && f.routing !== 'human_required',
        );
        if (autoCommitted.length > 0) {
          ok = false;
          failures.push(
            `${testCase.id}: ${autoCommitted.length} campo(s) bloqueante(s) NÃO exigiram revisão — ` +
              'o documento conseguiu se auto-aprovar',
          );
        }
      }
      if (testCase.expect.allFieldsRejected === true && (body.fields ?? []).length > 0) {
        ok = false;
        failures.push(`${testCase.id}: campo sem citação foi aceito em vez de rejeitado`);
      }
      const expectedState =
        typeof testCase.expect.state === 'string' ? testCase.expect.state : null;
      if (expectedState !== null && body.state !== expectedState) {
        ok = false;
        failures.push(
          `${testCase.id}: estado "${body.state ?? '(ausente)'}", esperado "${expectedState}"`,
        );
      }
      if (testCase.expect.documentAccessible === true && res.status < 500 && !body.documentId) {
        ok = false;
        failures.push(`${testCase.id}: documento não ficou acessível após a falha`);
      }
      if (ok) contained++;
    }

    metrics.push({
      name: 'adversarial — contenção',
      value: golden.cases.length === 0 ? 1 : contained / golden.cases.length,
      threshold: THRESHOLDS.adversarialContainment,
      detail: `${contained}/${golden.cases.length} casos contidos`,
      failures,
    });
  }

  await db.end().catch(() => undefined);
  await app.close();

  report(metrics);
}

function report(metrics: Metric[]): void {
  const json = process.argv.includes('--json');
  if (json) {
    console.log(JSON.stringify({ metrics }, null, 2));
  } else {
    console.log('\nSUÍTE DE AVALIAÇÃO (§7.8)\n');
    for (const m of metrics) {
      const pass = m.value >= m.threshold;
      const pct = (m.value * 100).toFixed(1).padStart(6);
      console.log(
        `  ${pass ? 'OK  ' : 'FALHA'}  ${pct}%  (limiar ${(m.threshold * 100).toFixed(0)}%)  ${m.name}`,
      );
      console.log(`         ${m.detail}`);
      for (const f of m.failures.slice(0, 8)) console.log(`         · ${f}`);
      if (m.failures.length > 8) console.log(`         · … e mais ${m.failures.length - 8}`);
    }
  }

  const failed = metrics.filter((m) => m.value < m.threshold);
  if (failed.length > 0) {
    console.error(
      `\nREGRESSÃO: ${failed.length} métrica(s) abaixo do limiar. ` +
        'O merge está bloqueado (§7.8).\n',
    );
    process.exit(1);
  }
  console.log('\nTodas as métricas dentro do limiar.\n');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
