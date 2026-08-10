/**
 * Séries SINTÉTICAS de índices econômicos.
 *
 * §1.4: seed identificado como sintético. §1.5: parâmetro normativo não é
 * constante de código. Estes números NÃO são publicações reais do IBGE ou da
 * FGV — servem ao ambiente de desenvolvimento, ao `IIndexProvider` fake e aos
 * testes determinísticos. Toda linha gravada a partir daqui carrega
 * `is_synthetic = true`, e a interface a exibe como tal.
 */

export const SYNTHETIC = true as const;

export interface SyntheticPublication {
  readonly competence: string; // YYYY-MM-01
  readonly valuePercent: string;
}

function series(start: string, values: readonly number[]): SyntheticPublication[] {
  const [y0, m0] = start.split('-').map(Number) as [number, number];
  return values.map((v, i) => {
    const t = y0 * 12 + (m0 - 1) + i;
    const y = Math.floor(t / 12);
    const m = (t % 12) + 1;
    return { competence: `${y}-${String(m).padStart(2, '0')}-01`, valuePercent: v.toFixed(2) };
  });
}

/** 24 competências a partir de 05/2024, cobrindo janelas de 12 e de 24 meses. */
export const SYNTHETIC_IPCA = series('2024-05', [
  0.46, 0.21, 0.38, -0.02, 0.44, 0.56, 0.39, 0.52, 0.16, 1.31, 0.56, 0.43,
  0.24, 0.26, 0.11, 0.44, 0.56, 0.62, 1.31, 1.42, 0.83, 0.73, 1.31, 1.71,
]);

export const SYNTHETIC_IGPM = series('2024-05', [
  0.89, 0.81, 0.61, 0.29, 0.62, 1.52, 1.3, 0.94, 0.27, 1.06, -0.34, 0.24,
  0.18, -0.67, 0.36, 0.4, 0.4, 1.1, 0.9, 0.5, 0.2, 0.1, 0.3, 0.7,
]);

/**
 * IGP-M com uma competência PROPOSITALMENTE ausente (03/2026), para exercitar
 * o caminho de bloqueio da §5.2 passo 2 em desenvolvimento: o operador vê a
 * pendência real em vez de um reajuste silenciosamente estimado.
 */
export const SYNTHETIC_IGPM_GAP = '2026-03-01';

export const SYNTHETIC_INDEX_SERIES: Record<string, readonly SyntheticPublication[]> = {
  IPCA: SYNTHETIC_IPCA,
  IGPM: SYNTHETIC_IGPM.filter((p) => p.competence !== SYNTHETIC_IGPM_GAP),
};

/**
 * Tabela progressiva de IRRF SINTÉTICA. A tabela real entra por
 * `configuration_set` com vigência, conferida pelo usuário (Decisão 8 da
 * sessão zero) — nunca daqui.
 */
export const SYNTHETIC_IRRF_TABLE = {
  version: 1,
  validFrom: '2026-01-01',
  legalBasis: 'TABELA SINTÉTICA — substituir pela vigente antes do primeiro contrato produtivo',
  brackets: [
    { upToCents: '250000', ratePercent: '0', deductionCents: '0' },
    { upToCents: '350000', ratePercent: '7.5', deductionCents: '18750' },
    { upToCents: '450000', ratePercent: '15', deductionCents: '45000' },
    { upToCents: '550000', ratePercent: '22.5', deductionCents: '78750' },
    { upToCents: null, ratePercent: '27.5', deductionCents: '106250' },
  ],
} as const;
