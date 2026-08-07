'use client';

import { useState } from 'react';

/**
 * Painel do copiloto. Duas formas de resposta, e a recusa é uma delas.
 *
 * §7.4: "pergunta não respondível pelo modelo de dados produz RECUSA EXPLÍCITA
 * com indicação do que falta. Aproximação silenciosa é a falha mais grave
 * possível nesta superfície." Por isso a recusa não é renderizada como erro
 * vermelho de sistema: ela é a resposta certa, e diz o que falta no modelo.
 */

interface Provenance {
  executedSql: string;
  viewsUsed: string[];
  period: { from: string | null; to: string | null };
  semanticModelVersion: string;
  rowCount: number;
  dataFreshnessAt: string;
  rowLimit: number;
}

type Answer =
  | {
      refused: false;
      intent: string;
      answer: string;
      rows: Array<Record<string, unknown>>;
      provenance: Provenance;
    }
  | {
      refused: true;
      reason: string;
      missingConcepts: string[];
      availableViews: string[];
      semanticVersion: string;
    };

const EXAMPLES = [
  'inadimplência acima de 60 dias por beneficiário no último trimestre',
  'rent roll das unidades vagas',
  'quais reajustes vencem nos próximos 30 dias',
];

export function CopilotPanel({
  modelVersion,
  views,
}: {
  modelVersion: string;
  views: string[];
}) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function ask(text: string): Promise<void> {
    if (!text.trim()) return;
    setLoading(true);
    setError(null);
    setAnswer(null);
    try {
      const res = await fetch('/api/proxy/copilot/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: text }),
      });
      const body: unknown = await res.json();
      if (!res.ok) {
        setError(
          body && typeof body === 'object' && 'message' in body
            ? String((body as { message: unknown }).message)
            : `HTTP ${res.status}`,
        );
        return;
      }
      setAnswer(body as Answer);
    } catch {
      setError('não foi possível contatar o copiloto');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="card" style={{ padding: '1rem' }}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question);
        }}
      >
        <label style={{ display: 'block', fontSize: '0.6875rem', color: 'var(--slate)' }}>
          pergunta em linguagem natural
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={EXAMPLES[0]}
            style={{
              display: 'block',
              width: '100%',
              marginTop: '0.25rem',
              padding: '0.5rem 0.625rem',
              fontSize: '0.875rem',
              border: '1px solid var(--rule)',
              borderRadius: 4,
              background: 'var(--surface)',
              color: 'var(--ink)',
            }}
          />
        </label>
        <div style={{ display: 'flex', gap: '0.375rem', marginTop: '0.5rem', flexWrap: 'wrap' }}>
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'consultando…' : 'perguntar'}
          </button>
          {EXAMPLES.map((example) => (
            <button
              key={example}
              type="button"
              className="btn"
              onClick={() => {
                setQuestion(example);
                void ask(example);
              }}
            >
              {example.length > 40 ? `${example.slice(0, 40)}…` : example}
            </button>
          ))}
        </div>
      </form>

      <p style={{ margin: '0.75rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
        modelo semântico <span className="mono">{modelVersion}</span> · {views.length} view(s)
        disponíveis
      </p>

      {error ? (
        <p style={{ marginTop: '0.75rem', fontSize: '0.8125rem', color: 'var(--vermilion)' }}>
          {error}
        </p>
      ) : null}

      {answer?.refused === true ? <Refusal answer={answer} /> : null}
      {answer?.refused === false ? <Result answer={answer} /> : null}
    </section>
  );
}

function Refusal({ answer }: { answer: Extract<Answer, { refused: true }> }) {
  return (
    <div
      style={{
        marginTop: '1rem',
        padding: '0.75rem 1rem',
        border: '1px solid var(--brass)',
        borderRadius: 4,
      }}
    >
      <div style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--brass)' }}>
        Pergunta fora do modelo de dados
      </div>
      <p style={{ margin: '0.375rem 0', fontSize: '0.8125rem' }}>{answer.reason}</p>
      {answer.missingConcepts.length > 0 ? (
        <p style={{ margin: '0.375rem 0 0', fontSize: '0.75rem', color: 'var(--slate)' }}>
          conceitos ausentes:{' '}
          <span className="mono">{answer.missingConcepts.join(', ')}</span>
        </p>
      ) : null}
      <p style={{ margin: '0.375rem 0 0', fontSize: '0.6875rem', color: 'var(--slate)' }}>
        Nenhum valor foi aproximado. Responder por estimativa sobre dado financeiro seria produzir
        um número que ninguém consegue defender depois.
      </p>
    </div>
  );
}

function Result({ answer }: { answer: Extract<Answer, { refused: false }> }) {
  const columns = answer.rows[0] ? Object.keys(answer.rows[0]) : [];

  return (
    <div style={{ marginTop: '1rem' }}>
      <div className="display" style={{ fontSize: '1.125rem' }}>
        {answer.answer}
      </div>

      {answer.rows.length > 0 ? (
        <div style={{ overflowX: 'auto', marginTop: '0.75rem' }}>
          <table className="dense">
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {answer.rows.slice(0, 50).map((row, i) => (
                <tr key={i}>
                  {columns.map((c) => (
                    <td key={c} className={typeof row[c] === 'string' ? undefined : 'amount'}>
                      {row[c] === null ? '—' : String(row[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* Bloco de procedência COLAPSADO (§8.5) — presente sempre, intrusivo nunca. */}
      <details style={{ marginTop: '0.75rem' }}>
        <summary style={{ fontSize: '0.75rem', color: 'var(--verdigris)', cursor: 'pointer' }}>
          procedência da resposta
        </summary>
        <dl
          style={{
            margin: '0.5rem 0 0',
            display: 'grid',
            gridTemplateColumns: 'auto 1fr',
            gap: '0.25rem 0.75rem',
            fontSize: '0.75rem',
          }}
        >
          <dt style={{ color: 'var(--slate)' }}>views</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {answer.provenance.viewsUsed.join(', ')}
          </dd>

          <dt style={{ color: 'var(--slate)' }}>período</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {answer.provenance.period.from ?? '—'} a {answer.provenance.period.to ?? '—'}
          </dd>

          <dt style={{ color: 'var(--slate)' }}>modelo semântico</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {answer.provenance.semanticModelVersion}
          </dd>

          <dt style={{ color: 'var(--slate)' }}>linhas</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {answer.provenance.rowCount}
            {answer.provenance.rowCount >= answer.provenance.rowLimit
              ? ` (limite de ${answer.provenance.rowLimit} atingido — o resultado está truncado)`
              : ''}
          </dd>

          <dt style={{ color: 'var(--slate)' }}>dados de</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {answer.provenance.dataFreshnessAt}
          </dd>
        </dl>
        <pre
          className="mono"
          style={{
            marginTop: '0.5rem',
            padding: '0.625rem',
            background: 'var(--paper)',
            border: '1px solid var(--rule)',
            borderRadius: 4,
            fontSize: '0.6875rem',
            overflowX: 'auto',
            whiteSpace: 'pre-wrap',
          }}
        >
          {answer.provenance.executedSql}
        </pre>
      </details>
    </div>
  );
}
