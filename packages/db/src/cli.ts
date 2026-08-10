import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { loadRootEnv } from '@imob/core';
import { Migrator } from './migrator.js';

// Antes de qualquer leitura de `process.env`: o .env da raiz é a conveniência
// que o `.env.example` promete, e sem isto ele não era lido por ninguém.
loadRootEnv();

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../../db/migrations');

const url =
  process.env.DATABASE_MIGRATOR_URL ??
  'postgres://app_migrator:dev@127.0.0.1:5432/imob';

const command = process.argv[2] ?? 'up';
const migrator = new Migrator(url, migrationsDir);

try {
  switch (command) {
    case 'up': {
      const run = await migrator.up();
      console.log(run.length ? `aplicadas: ${run.join(', ')}` : 'nada pendente');
      break;
    }
    case 'down': {
      const count = Number(process.argv[3] ?? 1);
      const reverted = await migrator.down(count);
      console.log(reverted.length ? `revertidas: ${reverted.join(', ')}` : 'nada a reverter');
      break;
    }
    case 'reset':
      await migrator.reset();
      console.log('schema recriado');
      break;
    case 'verify': {
      const r = await migrator.verify();
      console.log(
        `reversibilidade verificada — ${r.reverted.length} revertidas e ${r.reapplied.length} reaplicadas`,
      );
      break;
    }
    case 'partitions': {
      // Manutenção de partições (L-06 da sessão zero). Executada pelo migrator,
      // nunca pelo role da aplicação — ver calculation-repository.persist.
      const { Database } = await import('./pool.js');
      const db = new Database({ connectionString: url });
      const months = Number(process.argv[3] ?? 12);
      await db.unsafeAdmin(async (tx) => {
        for (const table of ['app.calculation', 'app.ledger_entry', 'audit.audit_log']) {
          await tx.query('SELECT app.ensure_partitions_ahead($1::regclass, $2)', [table, months]);
        }
      });
      await db.end();
      console.log(`partições garantidas para os próximos ${months} meses`);
      break;
    }
    default:
      console.error(
        `comando desconhecido: ${command} (use up | down [n] | reset | verify | partitions [n])`,
      );
      process.exit(2);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
