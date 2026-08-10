'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Failure, Field, Submit, campo, inputStyle, monoInputStyle, postJson, useSubmit } from '../cadastro/form';

/**
 * Cadastro de pessoa (§4.2, P-01).
 *
 * O documento é o eixo: é ele que impede o duplicado que a P-01 combate — a
 * mesma `Party` é locatária num contrato e fiadora em outro, sem cópia. Por
 * isso a máscara é aceita mas não guardada: o backend normaliza para dígitos, e
 * o dígito verificador é conferido pelo banco, não por JavaScript que pode ser
 * contornado com um `curl`.
 */

const REGIMES = [
  { v: 'pf', t: 'pessoa física' },
  { v: 'simples', t: 'Simples Nacional' },
  { v: 'presumido', t: 'lucro presumido' },
  { v: 'real', t: 'lucro real' },
  { v: 'isento', t: 'isento' },
];

export function NovaPessoa() {
  const router = useRouter();
  const { busy, setBusy, failure, setFailure } = useSubmit();
  const [kind, setKind] = useState<'pf' | 'pj'>('pf');
  const [aberto, setAberto] = useState(false);

  async function enviar(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setFailure(null);
    const f = new FormData(e.currentTarget);
    const res = await postJson('/parties', {
      kind,
      taxId: campo(f, 'taxId'),
      legalName: campo(f, 'legalName'),
      tradeName: campo(f, 'tradeName') || undefined,
      taxRegime: campo(f, 'taxRegime') || undefined,
      address: {
        street: campo(f, 'street'),
        number: campo(f, 'number'),
        city: campo(f, 'city'),
        state: campo(f, 'state'),
        zip: campo(f, 'zip'),
      },
      contacts: [
        { kind: 'email', value: campo(f, 'email') },
        { kind: 'telefone', value: campo(f, 'phone') },
      ].filter((c) => c.value !== ''),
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
        nova pessoa
      </button>
    );
  }

  const documentoInvalido =
    failure?.code === 'DOCUMENTO_INVALIDO' || failure?.code === 'DOCUMENTO_DUPLICADO';

  return (
    <form onSubmit={(e) => void enviar(e)} className="card" style={{ marginBottom: '1rem' }}>
      <h2 style={{ fontSize: '0.9375rem', margin: '0 0 0.75rem', fontWeight: 500 }}>Nova pessoa</h2>
      <Failure failure={failure} />

      <Field label="tipo" required>
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as 'pf' | 'pj')}
          style={inputStyle}
        >
          <option value="pf">pessoa física</option>
          <option value="pj">pessoa jurídica</option>
        </select>
      </Field>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '0.75rem' }}>
        <Field
          label={kind === 'pf' ? 'CPF' : 'CNPJ'}
          required
          invalid={documentoInvalido}
          hint="a máscara é opcional; o dígito verificador é conferido no banco"
        >
          <input name="taxId" required style={monoInputStyle} autoComplete="off" />
        </Field>
        <Field label={kind === 'pf' ? 'nome completo' : 'razão social'} required>
          <input name="legalName" required style={inputStyle} />
        </Field>
      </div>

      {kind === 'pj' ? (
        <Field label="nome fantasia">
          <input name="tradeName" style={inputStyle} />
        </Field>
      ) : null}

      <Field label="regime tributário" hint="determina a retenção de IRRF no repasse (§5.5)">
        <select name="taxRegime" defaultValue={kind === 'pf' ? 'pf' : 'presumido'} style={inputStyle}>
          {REGIMES.map((r) => (
            <option key={r.v} value={r.v}>
              {r.t}
            </option>
          ))}
        </select>
      </Field>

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

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
        <Field label="e-mail">
          <input name="email" type="email" style={inputStyle} />
        </Field>
        <Field label="telefone">
          <input name="phone" style={inputStyle} />
        </Field>
      </div>

      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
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
