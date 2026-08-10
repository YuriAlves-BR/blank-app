import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';

/**
 * Cadastro — a porta de entrada do sistema (§4.2 a §4.4).
 *
 * O que estes testes protegem não é o INSERT: é a fronteira entre o que a tela
 * pode fazer e o que só o domínio decide. Um cadastro que aceita CPF inválido,
 * ou que deixa nascer contrato já vigente, contorna pela porta dos fundos todas
 * as guardas que o resto do sistema depende — e nenhum teste adiante perceberia,
 * porque eles recebem o dado já dentro do banco.
 */

const USER = '00000000-0000-4000-8000-000000000003';

let app: import('@nestjs/common').INestApplication;
let token: string;

/** CPF sinteticamente válido, com DV correto — o banco confere (§4.2). */
const CPF_VALIDO = '52998224725';

beforeAll(async () => {
  process.env.AUTH_DEV_MODE = 'true';
  process.env.STORAGE_DIR = `/tmp/imob-reg-${process.pid}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();
  const res = await request(app.getHttpServer())
    .post('/api/auth/dev-session')
    .send({ userId: USER })
    .expect(201);
  token = res.body.token as string;
});

afterAll(async () => {
  await app?.close();
});

const http = () => request(app.getHttpServer());
const auth = () => ({ Authorization: `Bearer ${token}` });

/** Documento sintético com DV válido, para não colidir entre execuções. */
function cpfSintetico(): string {
  const base = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  const dv = (nums: number[]): number => {
    const peso = nums.length + 1;
    const soma = nums.reduce((acc, n, i) => acc + n * (peso - i), 0);
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  const d1 = dv(base);
  const d2 = dv([...base, d1]);
  return [...base, d1, d2].join('');
}

/** Idem para CNPJ. Gerado, e não fixo, para não colidir com o seed. */
function cnpjSintetico(): string {
  const base = Array.from({ length: 12 }, (_, i) => (i >= 8 ? [0, 0, 0, 1][i - 8]! : Math.floor(Math.random() * 10)));
  const dv = (nums: number[]): number => {
    const pesos = nums.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const soma = nums.reduce((acc, n, i) => acc + n * pesos[i]!, 0);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const d1 = dv(base);
  const d2 = dv([...base, d1]);
  return [...base, d1, d2].join('');
}

// ===========================================================================
describe('cadastro de pessoas (§4.2, P-01)', () => {
  it('cria pessoa física e ela aparece na listagem', async () => {
    const taxId = cpfSintetico();
    const res = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId, legalName: `Locatária Teste ${randomUUID().slice(0, 6)}` })
      .expect(201);
    expect(res.body.id).toBeTruthy();

    const lista = await http().get(`/api/parties?q=${taxId}`).set(auth()).expect(200);
    expect((lista.body as Array<{ tax_id: string }>).some((p) => p.tax_id === taxId)).toBe(true);
  });

  it('a máscara do documento é da TELA: guarda só dígitos', async () => {
    // Sem normalizar, "529.982.247-25" e "52998224725" viram duas pessoas — o
    // duplicado que a P-01 existe para eliminar.
    const cnpj = cnpjSintetico();
    const mascarado = `${cnpj.slice(0, 2)}.${cnpj.slice(2, 5)}.${cnpj.slice(5, 8)}/${cnpj.slice(8, 12)}-${cnpj.slice(12)}`;
    const res = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pj', taxId: mascarado, legalName: `Empresa Mascarada ${randomUUID().slice(0, 6)}` })
      .expect(201);
    expect(res.body.tax_id).toBe(cnpj);
  });

  it('EXCEÇÃO: CPF com dígito verificador errado é RECUSADO, com o motivo', async () => {
    const res = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId: '11111111111', legalName: 'CPF Inválido' })
      .expect(422);
    expect(res.body.code).toBe('DOCUMENTO_INVALIDO');
    // §8.6: o erro diz o que falhou, não devolve texto de PostgreSQL.
    expect(res.body.message).toMatch(/dígito verificador/);
  });

  it('EXCEÇÃO: documento repetido na organização é recusado como duplicado', async () => {
    const taxId = cpfSintetico();
    await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId, legalName: 'Primeira' })
      .expect(201);
    const res = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId, legalName: 'Segunda' })
      .expect(422);
    expect(res.body.code).toBe('DOCUMENTO_DUPLICADO');
  });

  it('EXCEÇÃO: sem nome, recusa dizendo qual campo falta', async () => {
    const res = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId: CPF_VALIDO })
      .expect(400);
    expect(res.body.code).toBe('CAMPO_OBRIGATORIO');
    expect(res.body.message).toMatch(/legalName/);
  });
});

// ===========================================================================
describe('cadastro de imóveis e unidades (§4.3, P-02)', () => {
  let propertyId: string;

  it('cria imóvel já com a primeira unidade locável', async () => {
    const res = await http()
      .post('/api/properties')
      .set(auth())
      .send({
        code: `IMV-${randomUUID().slice(0, 8)}`,
        typology: 'comercial',
        regimeTitularidade: 'proprio',
        registryNumber: '123.456',
        address: { street: 'Av. Teste', number: '1000', city: 'São Paulo', state: 'SP' },
        unit: { code: 'cj. 101', leasableAreaM2: '120.5' },
      })
      .expect(201);

    propertyId = res.body.propertyId;
    // Contrato vincula-se a UNIDADE (§4.3). Um imóvel sem nenhuma é um imóvel
    // que nunca recebe contrato, e o cadastro pareceria completo sem estar.
    expect(res.body.unitId).toBeTruthy();
    expect(res.body.unitCode).toBe('cj. 101');
  });

  it('acrescenta outra unidade ao mesmo imóvel', async () => {
    const res = await http()
      .post(`/api/properties/${propertyId}/units`)
      .set(auth())
      .send({ code: 'cj. 102', leasableAreaM2: '95' })
      .expect(201);
    expect(res.body.status).toBe('vago');
  });

  it('EXCEÇÃO: unidade com código repetido no mesmo imóvel é recusada', async () => {
    const res = await http()
      .post(`/api/properties/${propertyId}/units`)
      .set(auth())
      .send({ code: 'cj. 102' })
      .expect(422);
    expect(res.body.code).toBe('CODIGO_DUPLICADO');
  });

  it('EXCEÇÃO: unidade em imóvel inexistente devolve 404', async () => {
    await http()
      .post(`/api/properties/${randomUUID()}/units`)
      .set(auth())
      .send({ code: 'x' })
      .expect(404);
  });

  it('titularidade cuja soma NÃO fecha 1 é recusada pelo banco (§4.3)', async () => {
    const socio = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId: cpfSintetico(), legalName: 'Sócio Parcial' })
      .expect(201);

    const res = await http()
      .post(`/api/properties/${propertyId}/ownership`)
      .set(auth())
      .send({
        validFrom: '2024-01-01',
        titulares: [{ partyId: socio.body.id, idealFraction: '0.6' }],
      })
      .expect(422);
    // A invariante é do BANCO, e a mensagem da trigger chega ao operador.
    expect(res.body.code).toBe('INVARIANTE_VIOLADA');
    expect(res.body.message).toMatch(/fracao ideal/i);
  });

  it('titularidade que fecha 1 entre dois sócios é aceita', async () => {
    const [a, b] = await Promise.all([
      http()
        .post('/api/parties')
        .set(auth())
        .send({ kind: 'pf', taxId: cpfSintetico(), legalName: 'Sócio A' })
        .expect(201),
      http()
        .post('/api/parties')
        .set(auth())
        .send({ kind: 'pf', taxId: cpfSintetico(), legalName: 'Sócio B' })
        .expect(201),
    ]);

    const res = await http()
      .post(`/api/properties/${propertyId}/ownership`)
      .set(auth())
      .send({
        validFrom: '2024-01-01',
        titulares: [
          { partyId: a.body.id, idealFraction: '0.5' },
          { partyId: b.body.id, idealFraction: '0.5' },
        ],
      })
      .expect(201);
    expect((res.body.titulares as unknown[]).length).toBe(2);
  });
});

// ===========================================================================
describe('cadastro de contrato (§4.4, §6.2)', () => {
  let unitId: string;
  let legalEntityId: string;
  let locatarioId: string;

  it('prepara o que o formulário oferece: entidade, unidade e índices', async () => {
    const [entidades, unidades, indices] = await Promise.all([
      http().get('/api/legal-entities').set(auth()).expect(200),
      http().get('/api/property-units').set(auth()).expect(200),
      http().get('/api/indices').set(auth()).expect(200),
    ]);
    legalEntityId = (entidades.body as Array<{ id: string }>)[0]!.id;
    unitId = (unidades.body as Array<{ id: string; status: string }>).find(
      (u) => u.status === 'vago',
    )!.id;
    // A tela só pode oferecer índice que existe — §1.5, nada de constante.
    expect((indices.body as Array<{ code: string }>).some((i) => i.code === 'IPCA')).toBe(true);

    const p = await http()
      .post('/api/parties')
      .set(auth())
      .send({ kind: 'pf', taxId: cpfSintetico(), legalName: 'Locatário do Contrato' })
      .expect(201);
    locatarioId = p.body.id;
  });

  it('o contrato nasce em RASCUNHO, nunca vigente', async () => {
    const res = await http()
      .post('/api/contracts')
      .set(auth())
      .send({
        code: `LOC-${randomUUID().slice(0, 8)}`,
        legalEntityId,
        propertyUnitId: unitId,
        validFrom: '2026-01-01',
        validTo: '2031-01-01',
        terms: {
          baseRentCents: '450000',
          purpose: 'nao_residencial',
          dueDay: 10,
          indexCode: 'IPCA',
          readjustPeriodMonths: 12,
        },
        parties: [{ partyId: locatarioId, role: 'locatario' }],
      })
      .expect(201);

    // §6.2: permitir nascer vigente contornaria a análise cadastral, a
    // garantia e a verificação dos campos blocking — as guardas inteiras do
    // Aceite 3, pela porta dos fundos.
    expect(res.body.state).toBe('rascunho');
    expect(res.body.contractId).toBeTruthy();

    const lista = await http().get('/api/contracts').set(auth()).expect(200);
    const criado = (lista.body as Array<{ id: string; state: string }>).find(
      (c) => c.id === res.body.contractId,
    );
    expect(criado?.state).toBe('rascunho');
  });

  it('EXCEÇÃO: periodicidade de reajuste < 12 meses é VEDADA (Lei 10.192/2001)', async () => {
    const res = await http()
      .post('/api/contracts')
      .set(auth())
      .send({
        code: `LOC-${randomUUID().slice(0, 8)}`,
        legalEntityId,
        propertyUnitId: unitId,
        validFrom: '2026-01-01',
        validTo: '2031-01-01',
        terms: {
          baseRentCents: '450000',
          purpose: 'residencial',
          dueDay: 10,
          indexCode: 'IPCA',
          readjustPeriodMonths: 6,
        },
      })
      .expect(422);
    expect(res.body.code).toBe('PERIODICIDADE_VEDADA');
    expect(res.body.message).toMatch(/10\.192/);
  });

  it('EXCEÇÃO: índice sem periodicidade é recusado sobre a CLÁUSULA, não sobre a coluna', async () => {
    const res = await http()
      .post('/api/contracts')
      .set(auth())
      .send({
        code: `LOC-${randomUUID().slice(0, 8)}`,
        legalEntityId,
        propertyUnitId: unitId,
        validFrom: '2026-01-01',
        validTo: '2031-01-01',
        terms: { baseRentCents: '450000', purpose: 'residencial', dueDay: 10, indexCode: 'IPCA' },
      })
      .expect(400);
    expect(res.body.code).toBe('PERIODICIDADE_AUSENTE');
  });

  it('EXCEÇÃO: valor em reais em vez de centavos é recusado', async () => {
    // §3.3.1: dinheiro é inteiro em centavos. "4500.00" aceito silenciosamente
    // viraria R$ 45,00 ou um erro de arredondamento perpétuo.
    const res = await http()
      .post('/api/contracts')
      .set(auth())
      .send({
        code: `LOC-${randomUUID().slice(0, 8)}`,
        legalEntityId,
        propertyUnitId: unitId,
        validFrom: '2026-01-01',
        validTo: '2031-01-01',
        terms: { baseRentCents: '4500.00', purpose: 'residencial', dueDay: 10 },
      })
      .expect(400);
    expect(res.body.code).toBe('VALOR_INVALIDO');
  });

  it('EXCEÇÃO: unidade inexistente devolve 404, não violação de chave', async () => {
    await http()
      .post('/api/contracts')
      .set(auth())
      .send({
        code: `LOC-${randomUUID().slice(0, 8)}`,
        legalEntityId,
        propertyUnitId: randomUUID(),
        validFrom: '2026-01-01',
        validTo: '2031-01-01',
        terms: { baseRentCents: '450000', purpose: 'residencial', dueDay: 10 },
      })
      .expect(404);
  });
});
