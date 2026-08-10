import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Client } from 'pg';

/**
 * Runner de migrations (ADR-0001).
 *
 * O banco é a fonte de verdade do schema. Nenhum ORM gera ou reconcilia DDL: o
 * SQL revisado no PR é literalmente o que roda em produção.
 *
 * Toda migration tem `down` — a ausência REPROVA o build. `verify` aplica,
 * reverte e reaplica cada migration pendente, provando a reversibilidade
 * exigida pela §9 em vez de prometê-la.
 */

export interface Migration {
  readonly id: string; // 0003
  readonly name: string; // calculation
  readonly upPath: string;
  readonly downPath: string;
  readonly upSql: string;
  readonly downSql: string;
  readonly checksum: string;
}

export function loadMigrations(dir: string): Migration[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));
  const ups = files.filter((f) => f.endsWith('.up.sql')).sort();
  const migrations: Migration[] = [];

  for (const up of ups) {
    const stem = basename(up, '.up.sql');
    const down = `${stem}.down.sql`;
    if (!files.includes(down)) {
      throw new Error(
        `migration ${stem} não tem arquivo .down.sql. ` +
          `Migration irreversível é reprovada (CLAUDE.md §9, ADR-0001).`,
      );
    }
    const match = /^(\d{4})_(.+)$/.exec(stem);
    if (!match) throw new Error(`nome de migration fora do padrão NNNN_nome: ${stem}`);
    const upSql = readFileSync(join(dir, up), 'utf8');
    const downSql = readFileSync(join(dir, down), 'utf8');
    migrations.push({
      id: match[1]!,
      name: match[2]!,
      upPath: join(dir, up),
      downPath: join(dir, down),
      upSql,
      downSql,
      checksum: createHash('sha256').update(upSql).digest('hex'),
    });
  }
  return migrations;
}

const BOOTSTRAP = `
CREATE TABLE IF NOT EXISTS public.schema_migration (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  checksum    text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  applied_by  text NOT NULL DEFAULT current_user
);`;

export class Migrator {
  constructor(
    private readonly connectionString: string,
    private readonly dir: string,
  ) {}

  private async connect(): Promise<Client> {
    const client = new Client({ connectionString: this.connectionString });
    await client.connect();
    return client;
  }

  async applied(): Promise<Map<string, string>> {
    const client = await this.connect();
    try {
      await client.query(BOOTSTRAP);
      const res = await client.query<{ id: string; checksum: string }>(
        'SELECT id, checksum FROM public.schema_migration',
      );
      return new Map(res.rows.map((r) => [r.id, r.checksum]));
    } finally {
      await client.end();
    }
  }

  async up(): Promise<string[]> {
    const migrations = loadMigrations(this.dir);
    const done = await this.applied();
    const client = await this.connect();
    const run: string[] = [];
    try {
      for (const m of migrations) {
        const existing = done.get(m.id);
        if (existing) {
          // Migration aplicada que mudou de conteúdo é erro operacional grave:
          // o schema em produção deixou de corresponder ao arquivo revisado.
          if (existing !== m.checksum) {
            throw new Error(
              `migration ${m.id}_${m.name} já aplicada com checksum diferente. ` +
                `Altere criando uma NOVA migration (expand-migrate-contract, §9).`,
            );
          }
          continue;
        }
        await client.query('BEGIN');
        try {
          await client.query(m.upSql);
          await client.query(
            'INSERT INTO public.schema_migration (id, name, checksum) VALUES ($1,$2,$3)',
            [m.id, m.name, m.checksum],
          );
          await client.query('COMMIT');
          run.push(`${m.id}_${m.name}`);
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`falha em ${m.id}_${m.name}: ${(err as Error).message}`, { cause: err });
        }
      }
    } finally {
      await client.end();
    }
    return run;
  }

  /** Reverte a última migration aplicada, ou `count` delas. */
  async down(count = 1): Promise<string[]> {
    const migrations = loadMigrations(this.dir);
    const done = await this.applied();
    const client = await this.connect();
    const reverted: string[] = [];
    try {
      const pending = migrations.filter((m) => done.has(m.id)).reverse().slice(0, count);
      for (const m of pending) {
        await client.query('BEGIN');
        try {
          await client.query(m.downSql);
          await client.query('DELETE FROM public.schema_migration WHERE id = $1', [m.id]);
          await client.query('COMMIT');
          reverted.push(`${m.id}_${m.name}`);
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`falha revertendo ${m.id}_${m.name}: ${(err as Error).message}`, {
            cause: err,
          });
        }
      }
    } finally {
      await client.end();
    }
    return reverted;
  }

  /**
   * Prova de reversibilidade, executada no CI a cada PR: aplica tudo, reverte
   * tudo, reaplica tudo. Uma migration que só sabe ir para a frente falha aqui,
   * e não às 3h da manhã de um rollback.
   */
  async verify(): Promise<{ applied: string[]; reverted: string[]; reapplied: string[] }> {
    const applied = await this.up();
    const total = loadMigrations(this.dir).length;
    const reverted = await this.down(total);
    const reapplied = await this.up();
    return { applied, reverted, reapplied };
  }

  /**
   * Recria o banco do zero. DERRUBA os schemas em vez de reverter migration a
   * migration: reverter é a prova de reversibilidade (`verify`), não o caminho
   * para chegar a um banco limpo.
   *
   * A distinção importa. Um `down` pode LEGITIMAMENTE recusar-se a rodar — a
   * reversão de 0019, por exemplo, falha quando já existem referências de
   * cálculo do tipo `inspection`, porque revertê-la apagaria em silêncio a
   * procedência de um laudo já emitido. Essa recusa é correta e precisa
   * continuar valendo; se `reset` dependesse dela, um banco de desenvolvimento
   * com dados viraria um banco impossível de limpar.
   */
  async reset(): Promise<void> {
    const client = await this.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS semantic CASCADE');
      await client.query('DROP SCHEMA IF EXISTS audit CASCADE');
      await client.query('DROP SCHEMA IF EXISTS app CASCADE');
      await client.query('CREATE SCHEMA app');
      // O log vive em `public`, que sobrevive ao DROP dos schemas de negócio.
      // Sem limpá-lo, `up()` acreditaria que tudo já foi aplicado e recriaria
      // apenas o que veio depois — o modo mais confuso possível de falhar.
      await client.query('TRUNCATE public.schema_migration');
    } finally {
      await client.end();
    }
    await this.up();
  }
}
