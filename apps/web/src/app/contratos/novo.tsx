'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  Failure,
  Field,
  Submit,
  campo,
  inputStyle,
  monoInputStyle,
  postJson,
  toCents,
  useSubmit,
} from '../cadastro/form';

/**
 * Cadastro de contrato de locação (§4.4, §6.2).
 *
 * Duas coisas que o formulário deixa explícitas em vez de esconder:
 *
 * 1. **O contrato nasce em rascunho.** A tela diz isso antes de salvar, porque
 *    a pessoa que cadastra precisa saber que ainda falta percurso: análise,
 *    garantia, campos `blocking` verificados e documento assinado (§6.2). Um
 *    formulário que sugerisse "pronto" ao salvar mentiria sobre o estado.
 *
 * 2. **A periodicidade mínima é legal, não preferência.** O campo já vem com 12
 *    e o `min` impede menos — mas quem burlar a tela encontra a mesma recusa no
 *    banco, com a citação da Lei 10.192/2001.
 */

interface Unit {
  id: string;
  unit_code: string;
  status: string;
  property_code: string;
}
interface LegalEntity {
  id: string;
  legal_name: string;
}
interface Party {
  id: string;
  legal_name: string;
  tax_id: string;
}
interface Index {
  code: string;
  name: string;
  publicacoes: string;
}

export function NovoContrato({
  units,
  legalEntities,
  parties,
  indices,
}: {
  units: Unit[];
  legalEntities: LegalEntity[];
  parties: Party[];
  indices: Index[];
}) {
  const router = useRouter();
  const { busy, setBusy, failure, setFailure } = useSubmit();
  const [aberto, setAberto] = useState(false);
  const [comIndice, setComIndice] = useState(true);

  async function enviar(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setFailure(null);
    const f = new FormData(e.currentTarget);

    const aluguel = toCents(campo(f, 'rent'));
    if (aluguel === null) {
      setBusy(false);
      setFailure({ code: 'VALOR_INVALIDO', message: 'informe o aluguel, ex.: 1.120,00' });
      return;
    }

    const locatario = campo(f, 'locatario');
    const res = await postJson<{ contractId: string }>('/contracts', {
      code: campo(f, 'code'),
      legalEntityId: campo(f, 'legalEntityId'),
      propertyUnitId: campo(f, 'unitId'),
      validFrom: campo(f, 'validFrom'),
      validTo: campo(f, 'validTo'),
      terms: {
        baseRentCents: aluguel,
        purpose: campo(f, 'purpose') || 'residencial',
        dueDay: Number(campo(f, 'dueDay') || 10),
        indexCode: comIndice ? campo(f, 'indexCode') : undefined,
        readjustPeriodMonths: comIndice ? Number(campo(f, 'period') || 12) : undefined,
        indexLagMonths: comIndice ? Number(campo(f, 'lag') || 2) : undefined,
        deflationFloor: f.get('deflationFloor') === 'on',
        latePenaltyPercent: campo(f, 'penalty') || '10',
        lateInterestMonthPct: campo(f, 'interest') || '1',
        activitySector: campo(f, 'sector') || undefined,
      },
      parties: locatario ? [{ partyId: locatario, role: 'locatario' }] : [],
    });

    setBusy(false);
    if (!res.ok) {
      setFailure(res.failure);
      return;
    }
    setAberto(false);
    router.push(`/contratos/${res.data.contractId}`);
  }

  if (!aberto) {
    return (
      <button
        onClick={() => setAberto(true)}
        disabled={units.length === 0 || legalEntities.length === 0}
        title={units.length === 0 ? 'cadastre um imóvel com unidade antes' : undefined}
        style={{
          padding: '0.4375rem 0.875rem',
          fontSize: '0.8125rem',
          fontFamily: 'inherit',
          background: units.length === 0 ? 'var(--slate)' : 'var(--ink)',
          color: 'var(--paper)',
          border: 'none',
          borderRadius: 4,
          cursor: units.length === 0 ? 'not-allowed' : 'pointer',
        }}
      >
        novo contrato
      </button>
    );
  }

  return (
    <form onSubmit={(e) => void enviar(e)} className="card" style={{ marginBottom: '1rem' }}>
      <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.25rem', fontWeight: 500 }}>
        Novo contrato de locação
      </h2>
      <p style={{ margin: '0 0 0.75rem', fontSize: '0.6875rem', color: 'var(--brass)' }}>
        Nasce em <strong>rascunho</strong>. A transição para vigente exige análise cadastral,
        garantia aprovada, campos bloqueantes verificados e documento assinado (§6.2).
      </p>
      <Failure failure={failure} />

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr 2fr', gap: '0.75rem' }}>
        <Field label="código" required invalid={failure?.code === 'CODIGO_DUPLICADO'}>
          <input name="code" required style={monoInputStyle} placeholder="LOC-0001" />
        </Field>
        <Field label="entidade titular" required hint="a receita é atribuída a ela, não à organização (§4.1)">
          <select name="legalEntityId" required style={inputStyle}>
            {legalEntities.map((le) => (
              <option key={le.id} value={le.id}>
                {le.legal_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="unidade" required>
          <select name="unitId" required style={inputStyle}>
            {units.map((u) => (
              <option key={u.id} value={u.id}>
                {u.property_code} · {u.unit_code}
                {u.status !== 'vago' ? ` (${u.status})` : ''}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr', gap: '0.75rem' }}>
        <Field label="locatário">
          <select name="locatario" style={inputStyle} defaultValue="">
            <option value="">— definir depois —</option>
            {parties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.legal_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="início da vigência" required>
          <input name="validFrom" type="date" required style={monoInputStyle} />
        </Field>
        <Field label="fim da vigência" required>
          <input name="validTo" type="date" required style={monoInputStyle} />
        </Field>
        <Field label="destinação" required hint="define o regime dos arts. 46 e 51">
          <select name="purpose" required defaultValue="residencial" style={inputStyle}>
            <option value="residencial">residencial</option>
            <option value="nao_residencial">não residencial</option>
          </select>
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: '0.75rem' }}>
        <Field label="aluguel (R$)" required invalid={failure?.code === 'VALOR_INVALIDO'}>
          <input name="rent" required style={monoInputStyle} placeholder="1.120,00" />
        </Field>
        <Field label="dia de vencimento" required>
          <input name="dueDay" type="number" min={1} max={31} defaultValue={10} required style={monoInputStyle} />
        </Field>
        <Field label="multa por atraso (%)">
          <input name="penalty" defaultValue="10" style={monoInputStyle} />
        </Field>
        <Field label="juros de mora (% ao mês)">
          <input name="interest" defaultValue="1" style={monoInputStyle} />
        </Field>
      </div>

      <fieldset
        style={{
          border: '1px solid var(--rule)',
          borderRadius: 4,
          padding: '0.75rem',
          margin: '0.5rem 0',
        }}
      >
        <legend style={{ fontSize: '0.6875rem', color: 'var(--slate)', padding: '0 0.375rem' }}>
          REAJUSTE
        </legend>
        <label style={{ display: 'block', fontSize: '0.8125rem', marginBottom: '0.5rem' }}>
          <input
            type="checkbox"
            checked={comIndice}
            onChange={(e) => setComIndice(e.target.checked)}
          />{' '}
          contrato com reajuste por índice
        </label>

        {comIndice ? (
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 2fr', gap: '0.75rem' }}>
            <Field label="índice" required>
              <select name="indexCode" required defaultValue="IPCA" style={inputStyle}>
                {indices.map((i) => (
                  <option key={i.code} value={i.code}>
                    {i.code} — {i.name} ({i.publicacoes} publicações)
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label="periodicidade (meses)"
              required
              invalid={failure?.code === 'PERIODICIDADE_VEDADA'}
              hint="mínimo 12"
            >
              <input
                name="period"
                type="number"
                min={12}
                defaultValue={12}
                required
                style={monoInputStyle}
              />
            </Field>
            <Field label="defasagem (meses)" hint="índice de M-n">
              <input name="lag" type="number" min={0} max={6} defaultValue={2} style={monoInputStyle} />
            </Field>
            <Field label="trava de deflação">
              <label style={{ fontSize: '0.8125rem' }}>
                <input name="deflationFloor" type="checkbox" defaultChecked /> não reduz o aluguel
                quando o fator for menor que 1
              </label>
            </Field>
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: '0.6875rem', color: 'var(--slate)' }}>
            Sem índice, o valor só muda por aditivo explícito — nenhum reajuste automático será
            proposto para este contrato.
          </p>
        )}
      </fieldset>

      <Field label="ramo de atividade" hint="para locação não residencial">
        <input name="sector" style={inputStyle} />
      </Field>

      <div style={{ display: 'flex', gap: '0.5rem' }}>
        <Submit busy={busy}>cadastrar em rascunho</Submit>
        <button
          type="button"
          onClick={() => {
            setAberto(false);
            setFailure(null);
          }}
          style={{
            padding: '0.4375rem 0.875rem',
            fontSize: '0.8125rem',
            fontFamily: 'inherit',
            background: 'transparent',
            color: 'var(--slate)',
            border: '1px solid var(--rule)',
            borderRadius: 4,
            cursor: 'pointer',
          }}
        >
          cancelar
        </button>
      </div>
    </form>
  );
}
