import { apiOrFailure } from '@/lib/api';
import { CopilotPanel } from './panel';

export const dynamic = 'force-dynamic';

/**
 * Copiloto analítico (§8.5, V-03).
 *
 * "Resposta apresentada com: valor em destaque, gráfico quando aplicável, e
 * bloco de procedência colapsado contendo SQL, período, versão do modelo
 * semântico e contagem de linhas."
 *
 * A recusa é tratada como resposta de primeira classe, não como erro. §7.4 é
 * explícita: aproximação silenciosa é a falha mais grave possível nesta
 * superfície. Uma caixa-preta que "quase acerta" sobre dado financeiro é pior
 * que uma que diz não saber, porque só a primeira é usada numa reunião.
 */

interface DictionaryEntry {
  view_name: string;
  column_name: string | null;
  description: string;
  grain: string | null;
  model_version: string;
}

export default async function CopilotPage() {
  const { data: dictionary } = await apiOrFailure<DictionaryEntry[]>('/semantic/dictionary', []);

  const views = new Map<string, { grain: string | null; description: string }>();
  for (const entry of dictionary) {
    if (entry.column_name === null || !views.has(entry.view_name)) {
      views.set(entry.view_name, { grain: entry.grain, description: entry.description });
    }
  }

  return (
    <>
      <header style={{ marginBottom: '1.25rem' }}>
        <h1 className="display" style={{ fontSize: '1.5rem', margin: 0 }}>
          Copiloto analítico
        </h1>
        <p style={{ fontSize: '0.8125rem', color: 'var(--slate)', margin: '0.25rem 0 0' }}>
          Pergunte sobre o portfólio. Toda resposta numérica devolve o SQL executado, o período de
          referência, a versão do modelo semântico e a contagem de linhas — sem esse conjunto, a
          resposta não é renderizada.
        </p>
      </header>

      <CopilotPanel
        modelVersion={dictionary[0]?.model_version ?? '—'}
        views={[...views.keys()]}
      />

      <section className="card" style={{ marginTop: '1.5rem', padding: 0, overflow: 'hidden' }}>
        <header style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--rule)' }}>
          <h2 style={{ fontSize: '0.9375rem', margin: 0, fontWeight: 500 }}>
            Modelo semântico — o que o copiloto sabe responder
          </h2>
          <p style={{ margin: '0.125rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
            O agente consulta EXCLUSIVAMENTE estas views curadas. O acesso a tabela transacional é
            bloqueado por permissão de banco, não por instrução no prompt (§7.4).
          </p>
        </header>
        <table className="dense">
          <thead>
            <tr>
              <th>View</th>
              <th>Grão</th>
              <th>Descrição</th>
            </tr>
          </thead>
          <tbody>
            {[...views.entries()].map(([name, meta]) => (
              <tr key={name}>
                <td className="mono">{name}</td>
                <td style={{ fontSize: '0.75rem', color: 'var(--slate)' }}>{meta.grain ?? '—'}</td>
                <td>{meta.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
