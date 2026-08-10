import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'Plataforma de Gestão Imobiliária e Patrimonial',
  description: 'Núcleo único para administração de terceiros e patrimônio próprio.',
};

/**
 * Arquitetura de informação da §8.3. Nesta fase, apenas as seções que têm
 * conteúdo real estão navegáveis — um menu que leva a telas vazias é ruído.
 */
const NAV = [
  { href: '/', label: 'Início', hint: 'pendências' },
  { href: '/portfolio', label: 'Portfólio', hint: 'rent roll · vacância' },
  { href: '/imoveis', label: 'Imóveis', hint: 'cadastro · unidades' },
  { href: '/pessoas', label: 'Pessoas', hint: 'cadastro unificado' },
  { href: '/contratos', label: 'Contratos', hint: 'cadastro · semáforo' },
  { href: '/documentos/revisao', label: 'Documentos', hint: 'fila de revisão' },
  { href: '/financeiro', label: 'Financeiro', hint: 'a receber · derivação' },
  { href: '/operacoes', label: 'Operações', hint: 'chamados · jurídico' },
  { href: '/fiscal', label: 'Fiscal', hint: 'IRRF · DIMOB' },
  { href: '/migracao', label: 'Migração', hint: 'reconciliação · IFRS 16' },
  { href: '/copiloto', label: 'Análise', hint: 'copiloto com SQL exposto' },
] as const;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>
        <div style={{ display: 'grid', gridTemplateColumns: '13rem 1fr', minHeight: '100vh' }}>
          {/* Navegação lateral fixa (§8.3). */}
          <nav
            style={{
              borderRight: '1px solid var(--rule)',
              background: 'var(--surface)',
              padding: '1rem 0',
            }}
          >
            <div style={{ padding: '0 1rem 1rem', borderBottom: '1px solid var(--rule)' }}>
              <div className="display" style={{ fontSize: '0.9375rem', lineHeight: 1.2 }}>
                Gestão Imobiliária
              </div>
              <div style={{ fontSize: '0.6875rem', color: 'var(--slate)', marginTop: '0.125rem' }}>
                Fases 0–13 · derivação recuperável
              </div>
            </div>
            <ul style={{ listStyle: 'none', margin: 0, padding: '0.5rem 0' }}>
              {NAV.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    style={{
                      display: 'block',
                      padding: '0.375rem 1rem',
                      fontSize: '0.8125rem',
                      color: 'var(--ink)',
                    }}
                  >
                    {item.label}
                    <span
                      style={{ display: 'block', fontSize: '0.6875rem', color: 'var(--slate)' }}
                    >
                      {item.hint}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
            <div
              style={{
                margin: '0.5rem 1rem',
                padding: '0.5rem',
                fontSize: '0.6875rem',
                color: 'var(--slate)',
                border: '1px dashed var(--rule)',
                borderRadius: 4,
              }}
            >
              Dados <strong>sintéticos</strong>. Nenhuma publicação de índice nem tabela fiscal aqui
              é real (§1.4, §1.5).
            </div>
          </nav>
          <main style={{ padding: '1.5rem 2rem', maxWidth: '76rem' }}>{children}</main>
        </div>
      </body>
    </html>
  );
}
