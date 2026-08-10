'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Failure, Field, Submit, campo, inputStyle, monoInputStyle, postJson, useSubmit } from '../cadastro/form';

/**
 * Cadastro de imóvel (§4.3, P-02).
 *
 * O formulário exige a primeira **unidade** junto. Não é burocracia: contrato
 * vincula-se a unidade, não a imóvel (§4.3) — um edifício com oito lajes é um
 * imóvel com oito unidades. Cadastrar imóvel sem unidade produz um registro que
 * parece completo e nunca recebe contrato, e a vacância por metro quadrado
 * fica incalculável.
 */

const TIPOLOGIAS = [
  'apartamento', 'casa', 'sala', 'loja', 'galpao', 'terreno', 'laje', 'comercial', 'misto',
];

const REGIMES = [
  { v: 'proprio', t: 'próprio da organização' },
  { v: 'terceiro_administrado', t: 'de terceiro, sob administração' },
  { v: 'terceiro_locado', t: 'alugado de terceiro (posição de locatário)' },
];

export function NovoImovel() {
  const router = useRouter();
  const { busy, setBusy, failure, setFailure } = useSubmit();
  const [aberto, setAberto] = useState(false);

  async function enviar(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setFailure(null);
    const f = new FormData(e.currentTarget);
    const res = await postJson('/properties', {
      code: campo(f, 'code'),
      typology: campo(f, 'typology'),
      regimeTitularidade: campo(f, 'regime'),
      registryNumber: campo(f, 'registryNumber') || undefined,
      registryOffice: campo(f, 'registryOffice') || undefined,
      jurisdiction: campo(f, 'jurisdiction') || undefined,
      municipalReg: campo(f, 'municipalReg') || undefined,
      address: {
        street: campo(f, 'street'),
        number: campo(f, 'number'),
        city: campo(f, 'city'),
        state: campo(f, 'state'),
        zip: campo(f, 'zip'),
      },
      unit: {
        code: campo(f, 'unitCode') || 'única',
        leasableAreaM2: campo(f, 'area') || undefined,
        floor: campo(f, 'floor') || undefined,
      },
    });
    setBusy(false);
    if (!res.ok) {
      setFailure(res.failure);
      return;
    }
    setAberto(false);
    router.refresh();
  }

  if (!aberto) {
    return (
      <button
        onClick={() => setAberto(true)}
        style={{
          padding: '0.4375rem 0.875rem',
          fontSize: '0.8125rem',
          fontFamily: 'inherit',
          background: 'var(--ink)',
          color: 'var(--paper)',
          border: 'none',
          borderRadius: 4,
          cursor: 'pointer',
        }}
      >
        novo imóvel
      </button>
    );
  }

  return (
    <form onSubmit={(e) => void enviar(e)} className="card" style={{ marginBottom: '1rem' }}>
      <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.75rem', fontWeight: 500 }}>Novo imóvel</h2>
      <Failure failure={failure} />

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 2fr', gap: '0.75rem' }}>
        <Field label="código" required invalid={failure?.code === 'CODIGO_DUPLICADO'}>
          <input name="code" required style={monoInputStyle} placeholder="IMV-001" />
        </Field>
        <Field label="tipologia" required>
          <select name="typology" required defaultValue="comercial" style={inputStyle}>
            {TIPOLOGIAS.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="regime de titularidade"
          required
          hint="parametriza a cascata financeira — é o mesmo motor para os três casos (§2.1)"
        >
          <select name="regime" required defaultValue="proprio" style={inputStyle}>
            {REGIMES.map((r) => (
              <option key={r.v} value={r.v}>
                {r.t}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: '0.75rem' }}>
        <Field label="matrícula">
          <input name="registryNumber" style={monoInputStyle} />
        </Field>
        <Field label="cartório">
          <input name="registryOffice" style={inputStyle} />
        </Field>
        <Field label="comarca">
          <input name="jurisdiction" style={inputStyle} />
        </Field>
        <Field label="inscrição municipal">
          <input name="municipalReg" style={monoInputStyle} />
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '3fr 1fr 2fr 1fr 1fr', gap: '0.75rem' }}>
        <Field label="logradouro">
          <input name="street" style={inputStyle} />
        </Field>
        <Field label="número">
          <input name="number" style={inputStyle} />
        </Field>
        <Field label="cidade">
          <input name="city" style={inputStyle} />
        </Field>
        <Field label="UF">
          <input name="state" maxLength={2} style={inputStyle} />
        </Field>
        <Field label="CEP">
          <input name="zip" style={monoInputStyle} />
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
          PRIMEIRA UNIDADE LOCÁVEL
        </legend>
        <p style={{ margin: '0 0 0.5rem', fontSize: '0.6875rem', color: 'var(--slate)' }}>
          O contrato vincula-se à unidade, não ao imóvel (§4.3). Outras unidades podem ser
          acrescentadas depois.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0.75rem' }}>
          <Field label="código da unidade" hint="ex.: cj. 904 — deixe vazio para “única”">
            <input name="unitCode" style={monoInputStyle} placeholder="única" />
          </Field>
          <Field label="andar">
            <input name="floor" style={inputStyle} />
          </Field>
          <Field label="área locável (m²)">
            <input name="area" style={monoInputStyle} />
          </Field>
        </div>
      </fieldset>

      <div style={{ display: 'flex', gap: '0.5rem' }}>
        <Submit busy={busy}>cadastrar</Submit>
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
