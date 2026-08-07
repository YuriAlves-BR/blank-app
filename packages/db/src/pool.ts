import { Pool, type PoolClient, types } from 'pg';

/**
 * `date` é data de CALENDÁRIO, não instante (L-08 da sessão zero).
 *
 * O parser default do node-pg converte a coluna `date` num `Date` de meia-noite
 * LOCAL do processo; serializado para JSON, isso vira um instante UTC que pode
 * cair no dia anterior ou seguinte conforme o fuso do servidor. Uma competência
 * de abril passaria a aparecer como março. Aqui a coluna trafega como a string
 * `YYYY-MM-DD` que ela é, e nenhuma aritmética de fuso a toca.
 */
types.setTypeParser(types.builtins.DATE, (value) => value);

/**
 * Acesso ao banco com contexto de tenant (ADR-0003).
 *
 * `withTenant` é o ÚNICO caminho de acesso exportado. O `Pool` cru não sai
 * daqui de propósito: a armadilha desta arquitetura é `SET` sem `LOCAL`, que
 * persiste na conexão e vaza para a próxima requisição que a pegar do pool. Com
 * `SET LOCAL` dentro de transação, o contexto morre no commit — e o teste de
 * segurança da §12.7 verifica exatamente esse vazamento reusando o mesmo socket.
 */

export interface TenantContext {
  readonly organizationId: string;
  readonly userId?: string | null;
  readonly actorKind?: 'user' | 'system' | 'agent' | 'migration';
  readonly requestId?: string | null;
}

export interface DbConfig {
  readonly connectionString: string;
  readonly max?: number;
  readonly statementTimeoutMs?: number;
}

export class Database {
  private readonly pool: Pool;

  constructor(private readonly config: DbConfig) {
    this.pool = new Pool({
      connectionString: config.connectionString,
      max: config.max ?? 10,
      statement_timeout: config.statementTimeoutMs ?? 30_000,
    });
  }

  /**
   * Executa `fn` numa transação com o contexto de tenant aplicado.
   * Rollback automático em qualquer exceção.
   */
  async withTenant<T>(ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // SET LOCAL, sempre. Ver comentário do módulo.
      await client.query('SELECT set_config($1, $2, true)', [
        'app.organization_id',
        ctx.organizationId,
      ]);
      await client.query('SELECT set_config($1, $2, true)', ['app.user_id', ctx.userId ?? '']);
      await client.query('SELECT set_config($1, $2, true)', [
        'app.actor_kind',
        ctx.actorKind ?? 'system',
      ]);
      await client.query('SELECT set_config($1, $2, true)', [
        'app.request_id',
        ctx.requestId ?? '',
      ]);
      const result = await fn(new Tx(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Somente para migrations e provisionamento — sem contexto de tenant. */
  async unsafeAdmin<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      return await fn(new Tx(client));
    } finally {
      client.release();
    }
  }

  async end(): Promise<void> {
    await this.pool.end();
  }
}

export class Tx {
  constructor(private readonly client: PoolClient) {}

  async query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<R[]> {
    const res = await this.client.query(sql, params as unknown[]);
    return res.rows as R[];
  }

  /**
   * Como `query`, mas devolve também a descrição das colunas. O PostgreSQL
   * informa a projeção mesmo quando o resultado é vazio — é o que permite
   * validar o contrato de uma consulta configurada pelo usuário (monitores,
   * §7.5) sem depender de ela casar alguma linha.
   */
  async queryWithFields<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ rows: R[]; columns: string[] }> {
    const res = await this.client.query(sql, params as unknown[]);
    return { rows: res.rows as R[], columns: res.fields.map((f) => f.name) };
  }

  async one<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<R> {
    const rows = await this.query<R>(sql, params);
    if (rows.length !== 1) {
      throw new Error(`esperada exatamente 1 linha, obtidas ${rows.length}`);
    }
    return rows[0]!;
  }

  async maybeOne<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<R | null> {
    const rows = await this.query<R>(sql, params);
    if (rows.length > 1) throw new Error(`esperada no máximo 1 linha, obtidas ${rows.length}`);
    return rows[0] ?? null;
  }

  /** Pontos de salvamento para operações em massa reversíveis (P-10). */
  async savepoint<T>(name: string, fn: () => Promise<T>): Promise<T> {
    await this.client.query(`SAVEPOINT ${quoteIdent(name)}`);
    try {
      const out = await fn();
      await this.client.query(`RELEASE SAVEPOINT ${quoteIdent(name)}`);
      return out;
    } catch (err) {
      await this.client.query(`ROLLBACK TO SAVEPOINT ${quoteIdent(name)}`);
      throw err;
    }
  }
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`identificador inválido: ${name}`);
  return `"${name}"`;
}
