import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  ClauseDto,
  ExtractedFieldDto,
  IAntivirusScanner,
  IDocumentParser,
  IObjectStorage,
  ParsedDocument,
  ProviderCapabilities,
  StoredObject,
} from '../../domain/ports/index.js';

/**
 * Fakes determinísticos do pipeline documental (ADR-0006).
 *
 * O parser fake lê um formato de texto delimitado que representa um documento
 * já parseado — o mesmo contrato que o serviço Python com Docling entrega. Isso
 * permite exercitar TODO o pipeline (citação obrigatória, faixas de autonomia,
 * fila de revisão, bloqueio de transição) sem OCR e sem rede, que é o que a
 * §1.6 exige do CI.
 */

export interface FakeOptions {
  readonly alwaysFail?: boolean;
  readonly rootDir?: string;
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
    if (this.options.alwaysFail) throw new Error(`provedor ${this.name} indisponível`);
  }
}

/** Armazenamento em disco com simulação de versionamento e Object Lock. */
export class FakeObjectStorage extends FakePort implements IObjectStorage {
  readonly name = 'storage:fake';
  private readonly locks = new Map<string, string>();

  private path(key: string, version: string): string {
    const root = this.options.rootDir ?? join(process.cwd(), '.storage');
    return join(root, `${key}.${version}`);
  }

  async put(key: string, body: Buffer, options: { objectLock?: boolean; retainUntil?: string } = {}): Promise<StoredObject> {
    this.guard();
    const sha256 = createHash('sha256').update(body).digest('hex');
    // Versão determinística pelo conteúdo: reenviar o mesmo arquivo não cria
    // versão nova, o que espelha a deduplicação por sha256 do §6.3.
    const version = sha256.slice(0, 12);
    const target = this.path(key, version);
    mkdirSync(dirname(target), { recursive: true });
    if (this.locks.has(`${key}.${version}`)) {
      throw new Error(`objeto sob Object Lock: ${key}`);
    }
    writeFileSync(target, body);
    if (options.objectLock && options.retainUntil) {
      this.locks.set(`${key}.${version}`, options.retainUntil);
    }
    return { key, version, sha256, size: body.byteLength };
  }

  async get(key: string, version?: string): Promise<Buffer> {
    this.guard();
    if (!version) throw new Error('versão obrigatória no storage fake');
    return readFileSync(this.path(key, version));
  }

  async presign(key: string, expiresInSeconds: number): Promise<string> {
    this.guard();
    const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const sig = createHash('sha256').update(`${key}|${exp}|fake-secret`).digest('hex').slice(0, 24);
    return `https://storage.invalid/${encodeURIComponent(key)}?expires=${exp}&signature=${sig}`;
  }

  async lock(key: string, retainUntil: string): Promise<void> {
    this.guard();
    this.locks.set(key, retainUntil);
  }
}

/** Antivírus fake: reprova a assinatura EICAR, aprova o resto. */
export class FakeAntivirusScanner extends FakePort implements IAntivirusScanner {
  readonly name = 'antivirus:fake';
  private static readonly EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR';

  async scan(body: Buffer): Promise<{ clean: boolean; signature?: string }> {
    this.guard();
    const head = body.subarray(0, 256).toString('latin1');
    return head.includes(FakeAntivirusScanner.EICAR)
      ? { clean: false, signature: 'EICAR-Test-File' }
      : { clean: true };
  }
}

/**
 * Parser e extrator fake.
 *
 * Formato de entrada (texto): blocos separados por `---PAGE---`, e dentro de
 * cada página linhas `campo:: valor :: confiança` para os campos extraíveis e
 * `# título` para cláusulas. A bbox é derivada deterministicamente da posição
 * da linha, o que dá uma citação verificável e estável entre execuções.
 */
export class FakeDocumentParser extends FakePort implements IDocumentParser {
  readonly name = 'documents:fake';

  async parse(body: Buffer, mimeType: string): Promise<ParsedDocument> {
    this.guard();
    const text = body.toString('utf8');
    const rawPages = text.split('---PAGE---');
    const pages = rawPages.map((content, i) => {
      const lines = content.split('\n').filter((l) => l.trim().length > 0);
      return {
        page: i + 1,
        text: content,
        blocks: lines.map((line, idx) => ({
          text: line.trim(),
          bbox: bboxForLine(idx, lines.length),
        })),
      };
    });
    return {
      pageCount: pages.length,
      pages,
      tables: [],
      // PDF binário real exigiria OCR; o fake declara isso sem executá-lo.
      needsOcr: mimeType === 'application/pdf' && !text.includes('---PAGE---'),
    };
  }

  async extract(
    parsed: ParsedDocument,
    schema: { documentType: string; version: number; jsonSchema: unknown; fieldMap: unknown },
  ): Promise<{
    fields: ExtractedFieldDto[];
    raw: unknown;
    model: string;
    modelVersion: string;
    costCents: number;
    latencyMs: number;
    inputTokens: number;
    outputTokens: number;
  }> {
    this.guard();
    const fieldMap = (schema.fieldMap ?? {}) as Record<
      string,
      { entity: string; criticality: string }
    >;
    const fields: ExtractedFieldDto[] = [];

    for (const page of parsed.pages) {
      page.blocks.forEach((block) => {
        const m = /^([a-z_][a-z0-9_]*)::\s*(.*?)\s*::\s*([0-9.]+)$/i.exec(block.text);
        if (!m) return;
        const [, fieldKey, rawValue, confidence] = m;
        const mapping = fieldMap[fieldKey!];
        fields.push({
          fieldKey: fieldKey!,
          targetEntity: mapping?.entity ?? 'contract',
          value: coerce(rawValue!),
          confidence: Number(confidence),
          // A citação é obrigatória (§7.2). Um campo marcado `sem_citacao`
          // chega sem página/bbox de propósito, para exercitar a REJEIÇÃO.
          page: rawValue!.includes('sem_citacao') ? null : page.page,
          bbox: rawValue!.includes('sem_citacao') ? null : block.bbox,
          snippet: block.text,
        });
      });
    }

    return {
      fields,
      raw: { documentType: schema.documentType, schemaVersion: schema.version, fields },
      model: 'fake-extractor',
      modelVersion: '1.0.0',
      costCents: 0,
      latencyMs: 5,
      inputTokens: parsed.pages.reduce((a, p) => a + p.text.length, 0),
      outputTokens: fields.length * 8,
    };
  }

  async segmentClauses(parsed: ParsedDocument): Promise<ClauseDto[]> {
    this.guard();
    const clauses: ClauseDto[] = [];
    let ordinal = 0;
    for (const page of parsed.pages) {
      let current: ClauseDto | null = null;
      for (const block of page.blocks) {
        if (block.text.startsWith('# ')) {
          if (current) clauses.push(current);
          const heading = block.text.slice(2).trim();
          current = {
            ordinal: ordinal++,
            heading,
            clauseType: inferClauseType(heading),
            body: '',
            page: page.page,
            bbox: [...block.bbox],
          };
        } else if (current && !/::/.test(block.text)) {
          const acc: ClauseDto = current;
          current = {
            ordinal: acc.ordinal,
            heading: acc.heading,
            clauseType: acc.clauseType,
            body: `${acc.body} ${block.text}`.trim(),
            page: acc.page,
            bbox: acc.bbox,
          };
        }
      }
      if (current) clauses.push(current);
    }
    return clauses;
  }
}

function bboxForLine(index: number, total: number): number[] {
  const height = total === 0 ? 1 : 1 / total;
  const top = Number((index * height).toFixed(6));
  return [0.08, top, 0.92, Number((top + height).toFixed(6))];
}

function coerce(raw: string): unknown {
  const value = raw.replace('sem_citacao', '').trim();
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  return value;
}

const CLAUSE_HINTS: Array<[RegExp, string]> = [
  [/reajust/i, 'reajuste'],
  [/garanti|fian|cau[çc]/i, 'garantia'],
  [/multa|mora/i, 'multa'],
  [/prazo|vig[êe]nci/i, 'vigencia'],
  [/benfeitor/i, 'benfeitorias'],
  [/destina[çc]/i, 'destinacao'],
  [/rescis/i, 'rescisao'],
  [/foro/i, 'foro'],
  [/cess[ãa]o|sublocat/i, 'cessao'],
];

function inferClauseType(heading: string): string | null {
  for (const [pattern, type] of CLAUSE_HINTS) if (pattern.test(heading)) return type;
  return null;
}
