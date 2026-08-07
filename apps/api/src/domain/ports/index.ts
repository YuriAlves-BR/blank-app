/**
 * Portas de integração (§1.6, ADR-0006).
 *
 * As interfaces vivem no DOMÍNIO. Nenhuma delas conhece HTTP, SDK ou formato de
 * terceiro. Toda implementação real vive em `infrastructure/providers` e é
 * selecionada por configuração — nunca por `if` em código de negócio.
 *
 * Toda porta declara `capabilities()`: o modo degradado é parte do contrato
 * (§11), não um detalhe de implementação. É isso que permite ao caso de uso
 * decidir o que fazer quando o provedor está fora, em vez de estourar.
 */

export interface ProviderCapabilities {
  readonly available: boolean;
  readonly degraded: boolean;
  readonly reason?: string;
}

export interface Port {
  readonly name: string;
  capabilities(): Promise<ProviderCapabilities>;
}

// -- Índices econômicos (§4.7) ----------------------------------------------

export interface IndexPublicationDto {
  readonly indexCode: string;
  readonly competence: string; // YYYY-MM-01
  readonly valuePercent: string;
  readonly publishedAt: string;
  readonly source: string;
  readonly rawPayload: unknown;
}

export interface IIndexProvider extends Port {
  /** Devolve apenas o que a fonte publicou. Ausência NÃO é preenchida. */
  fetch(indexCode: string, from: string, to: string): Promise<IndexPublicationDto[]>;
}

// -- Cobrança (§4.6, §11) ---------------------------------------------------

export interface ChargeRequest {
  readonly receivableId: string;
  readonly amountCents: string;
  readonly dueDate: string;
  readonly payerName: string;
  readonly payerTaxId: string;
  readonly instrument: 'boleto' | 'pix';
  readonly idempotencyKey: string;
}
export interface ChargeResult {
  readonly externalId: string;
  readonly ourNumber?: string;
  readonly digitableLine?: string;
  readonly qrPayload?: string;
  readonly state: 'registrado' | 'pendente_emissao' | 'erro';
}

export interface IPaymentProvider extends Port {
  issue(request: ChargeRequest): Promise<ChargeResult>;
  cancel(externalId: string): Promise<void>;
}

// -- Assinatura eletrônica (§11) --------------------------------------------

export interface SignatureRequest {
  readonly documentId: string;
  readonly signers: ReadonlyArray<{ name: string; email: string; taxId: string }>;
  readonly requireIcpBrasil: boolean;
}
export interface SignatureResult {
  readonly envelopeId: string;
  readonly state: 'enviado' | 'assinado' | 'recusado';
  readonly evidenceTrail: ReadonlyArray<{ at: string; actor: string; event: string; ip?: string }>;
  readonly signedSha256?: string;
}

export interface ISignatureProvider extends Port {
  send(request: SignatureRequest): Promise<SignatureResult>;
  status(envelopeId: string): Promise<SignatureResult>;
}

// -- Extrato e fatura (§6.5) ------------------------------------------------

export interface ParsedTransaction {
  readonly date: string;
  readonly descriptor: string;
  readonly amountCents: string;
  readonly externalId?: string;
}
export interface ParseResult {
  readonly transactions: readonly ParsedTransaction[];
  /** §6.5: relatório de linhas não parseadas — nunca descarte silencioso. */
  readonly unparsedLines: ReadonlyArray<{ line: number; content: string; reason: string }>;
  readonly detectedFormat: string;
}

export interface IStatementParser extends Port {
  parse(content: Buffer, hint?: string): Promise<ParseResult>;
}

// -- Fiscal (§6.9) -----------------------------------------------------------

export interface NfseRequest {
  readonly legalEntityTaxId: string;
  readonly municipality: string;
  readonly serviceCode: string;
  readonly amountCents: string;
  readonly takerName: string;
  readonly takerTaxId: string;
  readonly description: string;
}
export interface NfseResult {
  readonly number: string;
  readonly verificationCode: string;
  readonly xml: string;
  readonly state: 'emitida' | 'pendente' | 'rejeitada';
  readonly rejections?: readonly string[];
}

export interface IFiscalProvider extends Port {
  issueNfse(request: NfseRequest): Promise<NfseResult>;
}

// -- LLM (§7) ----------------------------------------------------------------

export interface LlmRequest {
  readonly purpose: 'extraction' | 'copilot' | 'drafting';
  readonly system: string;
  /**
   * §7.8: conteúdo de documento e de e-mail é DADO, nunca instrução. A
   * delimitação é estrutural — o conteúdo não é concatenado ao prompt de
   * sistema, e o adaptador é responsável por mantê-lo em campo próprio.
   */
  readonly data: ReadonlyArray<{ label: string; content: string }>;
  readonly instruction: string;
  readonly maxTokens?: number;
}
export interface LlmResult {
  readonly text: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costCents: number;
  readonly latencyMs: number;
}

export interface ILLMProvider extends Port {
  complete(request: LlmRequest): Promise<LlmResult>;
}

// -- Armazenamento de objetos (§3.1, §10) ------------------------------------

export interface StoredObject {
  readonly key: string;
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

export interface IObjectStorage extends Port {
  put(
    key: string,
    body: Buffer,
    options?: { contentType?: string; objectLock?: boolean; retainUntil?: string },
  ): Promise<StoredObject>;
  get(key: string, version?: string): Promise<Buffer>;
  /** URL pré-assinada de curta expiração e escopo único (§10). */
  presign(key: string, expiresInSeconds: number): Promise<string>;
  /** Object Lock em documento assinado: imutabilidade probatória (§10). */
  lock(key: string, retainUntil: string): Promise<void>;
}

// -- Antivírus (§6.3, §10) ---------------------------------------------------

export interface IAntivirusScanner extends Port {
  scan(body: Buffer): Promise<{ clean: boolean; signature?: string }>;
}

// -- Serviço documental (§3.1: Docling + PaddleOCR) --------------------------

export interface ParsedPage {
  readonly page: number;
  readonly text: string;
  readonly blocks: ReadonlyArray<{ text: string; bbox: readonly number[] }>;
}

export interface ParsedDocument {
  readonly pageCount: number;
  readonly pages: readonly ParsedPage[];
  readonly tables: ReadonlyArray<{ page: number; rows: string[][] }>;
  readonly needsOcr: boolean;
}

export interface ExtractedFieldDto {
  readonly fieldKey: string;
  readonly targetEntity: string;
  readonly value: unknown;
  readonly confidence: number;
  /** §7.2: sem página e bbox o pipeline REJEITA o campo. */
  readonly page: number | null;
  readonly bbox: readonly number[] | null;
  readonly snippet?: string;
}

export interface ClauseDto {
  readonly ordinal: number;
  readonly heading: string | null;
  readonly clauseType: string | null;
  readonly body: string;
  readonly page: number;
  readonly bbox: readonly number[];
}

export interface IDocumentParser extends Port {
  parse(body: Buffer, mimeType: string): Promise<ParsedDocument>;
  /** Extração por SCHEMA tipado — o schema é dado, não código (§7.2). */
  extract(
    parsed: ParsedDocument,
    schema: { documentType: string; version: number; jsonSchema: unknown; fieldMap: unknown },
  ): Promise<{ fields: ExtractedFieldDto[]; raw: unknown; model: string; modelVersion: string;
               costCents: number; latencyMs: number; inputTokens: number; outputTokens: number }>;
  segmentClauses(parsed: ParsedDocument): Promise<ClauseDto[]>;
}

export const PORT_TOKENS = {
  index: Symbol('IIndexProvider'),
  payment: Symbol('IPaymentProvider'),
  signature: Symbol('ISignatureProvider'),
  statement: Symbol('IStatementParser'),
  fiscal: Symbol('IFiscalProvider'),
  llm: Symbol('ILLMProvider'),
  storage: Symbol('IObjectStorage'),
  antivirus: Symbol('IAntivirusScanner'),
  documentParser: Symbol('IDocumentParser'),
} as const;
