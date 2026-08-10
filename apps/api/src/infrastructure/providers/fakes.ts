import { createHash } from 'node:crypto';
import { SYNTHETIC_INDEX_SERIES } from '@imob/db';
import type {
  ChargeRequest,
  ChargeResult,
  IFiscalProvider,
  IIndexProvider,
  ILLMProvider,
  IPaymentProvider,
  ISignatureProvider,
  IStatementParser,
  IndexPublicationDto,
  LlmRequest,
  LlmResult,
  NfseRequest,
  NfseResult,
  ParseResult,
  ParsedTransaction,
  ProviderCapabilities,
  SignatureRequest,
  SignatureResult,
} from '../../domain/ports/index.js';

/**
 * Implementações `fake` DETERMINÍSTICAS (§1.6, ADR-0006).
 *
 * São o default em desenvolvimento e o único provedor no CI: teste que depende
 * de rede externa é teste inválido (§1.6). Cada fake aceita `alwaysFail`, que é
 * o que permite verificar a degradação graciosa exigida pela §7.1 — a suíte
 * sobe a stack inteira com o provedor derrubado e confere que os casos de uso
 * centrais continuam funcionando.
 */

export interface FakeOptions {
  readonly alwaysFail?: boolean;
}

abstract class FakePort {
  constructor(protected readonly options: FakeOptions = {}) {}
  abstract readonly name: string;

  async capabilities(): Promise<ProviderCapabilities> {
    return this.options.alwaysFail
      ? { available: false, degraded: true, reason: 'fake configurado como indisponível' }
      : { available: true, degraded: false };
  }

  protected guard(): void {
    if (this.options.alwaysFail) {
      throw new ProviderUnavailableError(this.name);
    }
  }
}

export class ProviderUnavailableError extends Error {
  constructor(readonly provider: string) {
    super(`provedor ${provider} indisponível`);
    this.name = 'ProviderUnavailableError';
  }
}

export class FakeIndexProvider extends FakePort implements IIndexProvider {
  readonly name = 'index:fake';

  async fetch(indexCode: string, from: string, to: string): Promise<IndexPublicationDto[]> {
    this.guard();
    const series = SYNTHETIC_INDEX_SERIES[indexCode] ?? [];
    // A série sintética de IGP-M tem uma competência PROPOSITALMENTE ausente:
    // o caminho de bloqueio da §5.2 precisa ser exercitável em desenvolvimento.
    return series
      .filter((p) => p.competence >= from && p.competence <= to)
      .map((p) => ({
        indexCode,
        competence: p.competence,
        valuePercent: p.valuePercent,
        publishedAt: `${p.competence.slice(0, 8)}09T12:00:00.000Z`,
        source: indexCode === 'IPCA' ? 'IBGE/SIDRA' : 'BCB/SGS',
        rawPayload: { synthetic: true, competence: p.competence },
      }));
  }
}

export class FakePaymentProvider extends FakePort implements IPaymentProvider {
  readonly name = 'payment:fake';
  private readonly issued = new Map<string, ChargeResult>();

  async issue(request: ChargeRequest): Promise<ChargeResult> {
    this.guard();
    // Idempotente por chave: reemitir devolve o mesmo instrumento (§3.3.4).
    const existing = this.issued.get(request.idempotencyKey);
    if (existing) return existing;

    const seed = createHash('sha256').update(request.idempotencyKey).digest('hex');
    const result: ChargeResult = {
      externalId: `fake-${seed.slice(0, 16)}`,
      ourNumber: seed.slice(0, 11).replace(/\D/g, '0').padEnd(11, '0'),
      digitableLine:
        request.instrument === 'boleto'
          ? `00190.00009 ${seed.slice(0, 5)}.${seed.slice(5, 11)} 00000.000000 0 00000000000000`
          : undefined,
      qrPayload: request.instrument === 'pix' ? `00020126FAKE${seed.slice(0, 20)}` : undefined,
      state: 'registrado',
    };
    this.issued.set(request.idempotencyKey, result);
    return result;
  }

  async cancel(externalId: string): Promise<void> {
    this.guard();
    for (const [key, value] of this.issued) {
      if (value.externalId === externalId) this.issued.delete(key);
    }
  }
}

export class FakeSignatureProvider extends FakePort implements ISignatureProvider {
  readonly name = 'signature:fake';
  private readonly envelopes = new Map<string, SignatureResult>();

  async send(request: SignatureRequest): Promise<SignatureResult> {
    this.guard();
    const envelopeId = `env-${createHash('sha256').update(request.documentId).digest('hex').slice(0, 12)}`;
    const result: SignatureResult = {
      envelopeId,
      state: 'enviado',
      evidenceTrail: request.signers.map((s, i) => ({
        at: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
        actor: s.email,
        event: 'envelope_enviado',
        ip: '203.0.113.1',
      })),
    };
    this.envelopes.set(envelopeId, result);
    return result;
  }

  async status(envelopeId: string): Promise<SignatureResult> {
    this.guard();
    const found = this.envelopes.get(envelopeId);
    if (!found) throw new Error(`envelope desconhecido: ${envelopeId}`);
    return found;
  }
}

export class FakeStatementParser extends FakePort implements IStatementParser {
  readonly name = 'statement:fake';

  async parse(content: Buffer): Promise<ParseResult> {
    this.guard();
    const lines = content.toString('utf8').split('\n');
    const transactions: ParsedTransaction[] = [];
    const unparsedLines: Array<{ line: number; content: string; reason: string }> = [];

    lines.forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      // Formato sintético: YYYY-MM-DD;descritor;centavos
      const parts = line.split(';');
      if (parts.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0]!) || !/^-?\d+$/.test(parts[2]!)) {
        // §6.5: linha não parseada é RELATADA, nunca descartada em silêncio.
        unparsedLines.push({ line: i + 1, content: line, reason: 'formato não reconhecido' });
        return;
      }
      transactions.push({ date: parts[0]!, descriptor: parts[1]!, amountCents: parts[2]! });
    });

    return { transactions, unparsedLines, detectedFormat: 'csv-sintetico' };
  }
}

/**
 * Municípios que o fake "atende". A rejeição por município não credenciado é
 * o caminho de exceção mais comum da NFS-e no Brasil — cada prefeitura tem seu
 * próprio padrão — e um fake que sempre aceita deixa esse caminho sem teste,
 * que é onde ele iria falhar em produção.
 *
 * Códigos IBGE: São Paulo, Rio de Janeiro, Belo Horizonte, Curitiba.
 */
const FAKE_SUPPORTED_MUNICIPALITIES = new Set(['3550308', '3304557', '3106200', '4106902']);

export class FakeFiscalProvider extends FakePort implements IFiscalProvider {
  readonly name = 'fiscal:fake';
  private sequence = 0;

  async issueNfse(request: NfseRequest): Promise<NfseResult> {
    this.guard();

    const rejections: string[] = [];
    if (!FAKE_SUPPORTED_MUNICIPALITIES.has(request.municipality)) {
      rejections.push(
        `E001: município ${request.municipality} não credenciado neste provedor`,
      );
    }
    if (!/^\d{2}\.\d{2}$|^\d{4}$/.test(request.serviceCode)) {
      rejections.push(`E002: código de serviço "${request.serviceCode}" fora do padrão`);
    }
    if (BigInt(request.amountCents) <= 0n) {
      rejections.push('E003: valor do serviço deve ser positivo');
    }
    if (rejections.length > 0) {
      return { number: '', verificationCode: '', xml: '', state: 'rejeitada', rejections };
    }

    const number = String(++this.sequence).padStart(9, '0');
    return {
      number,
      verificationCode: createHash('sha256').update(number).digest('hex').slice(0, 8).toUpperCase(),
      xml: `<?xml version="1.0"?><NfseSintetica numero="${number}" municipio="${request.municipality}" valor="${request.amountCents}"/>`,
      state: 'emitida',
    };
  }
}

export class FakeLlmProvider extends FakePort implements ILLMProvider {
  readonly name = 'llm:fake';

  async complete(request: LlmRequest): Promise<LlmResult> {
    this.guard();
    // Resposta determinística por hash do pedido: o mesmo pedido devolve o
    // mesmo texto, e a suíte não fica intermitente.
    const digest = createHash('sha256')
      .update(request.purpose + request.instruction + request.data.map((d) => d.content).join('|'))
      .digest('hex');
    return {
      text: `[resposta sintética ${digest.slice(0, 8)}] ${request.instruction}`,
      model: 'fake-deterministic-1',
      inputTokens: request.instruction.length,
      outputTokens: 32,
      costCents: 0,
      latencyMs: 1,
    };
  }
}
