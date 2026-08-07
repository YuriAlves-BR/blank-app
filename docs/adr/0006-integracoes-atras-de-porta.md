# ADR-0006 — Integrações externas atrás de porta, com *fake* determinístico

- **Status:** aceito
- **Data:** 2026-08-07
- **Contexto normativo:** §1.6, §7.1 (degradação graciosa), §11, §12 (teste que depende de rede é inválido)

## Contexto

§1.6 é categórica: toda integração externa fica atrás de uma porta, com implementação `fake`
determinística para desenvolvimento e teste, e a real selecionada por configuração. §7.1 acrescenta
que a indisponibilidade do provedor de LLM **não pode impedir nenhuma operação central**.

## Decisão

### Portas

| Porta | Responsabilidade | `fake` determinístico |
|---|---|---|
| `IIndexProvider` | IPCA, IGP-M, INPC, IGP-DI, INCC, IVAR, SELIC, CDI, TR via BCB/SGS e IBGE/SIDRA | Série fixa versionada em `fixtures/indices/*.json`, marcada `synthetic: true` |
| `IPaymentProvider` | Boleto registrado, Pix cobrança, CNAB remessa/retorno, webhook de liquidação | Emite nosso-número previsível; liquida por comando explícito no teste |
| `ISignatureProvider` | Envio, trilha de evidências, verificação de integridade do assinado | Assina com par de chaves de teste; devolve trilha sintética |
| `IStatementParser` | OFX, CSV, CNAB 240/400, PDF de fatura, Open Finance | Parser por instituição; *fake* devolve extrato fixo com linhas propositalmente não-parseáveis |
| `IFiscalProvider` | NFS-e (ABRASF 2.04 e padrão nacional) | Numera e devolve XML sintético válido contra o XSD |
| `ILLMProvider` | Extração, copiloto, redação | Respostas fixas por hash do prompt; **modo `always_fail`** para o teste de degradação |
| `IObjectStorage` | S3 versionado, Object Lock, URL pré-assinada | Sistema de arquivos local com simulação de versão e lock |
| `INotificationChannel` | E-mail, WhatsApp Business, com evidência de entrega | Coleta em memória, inspecionável no teste |

### Regras

1. A interface vive no **domínio**; a implementação, na infraestrutura. O domínio não conhece HTTP,
   SDK ou formato de terceiro.
2. Seleção por configuração (`PROVIDER_PAYMENT=fake|itau|...`), nunca por `if` no código de negócio.
3. Toda implementação real obrigatoriamente tem: **timeout explícito, retry com backoff exponencial e
   jitter, circuit breaker, e modo degradado declarado** (§11). O modo degradado é parte da
   interface, não um detalhe: `capabilities()` informa o que está disponível agora.
4. **Nenhum teste toca a rede.** O CI roda com `PROVIDER_*=fake` e uma barreira de rede que faz
   qualquer socket de saída falhar; um teste que dependia de rede quebra ruidosamente em vez de ficar
   intermitente.
5. **Teste de degradação obrigatório por porta**: a suíte sobe a aplicação com o provider em
   `always_fail` e verifica que os casos de uso centrais (gerar competência, liquidar, repassar,
   calcular reajuste) continuam funcionando. Para `ILLMProvider` isso é requisito da §7.1; para
   `IPaymentProvider` a degradação declarada é "cobrança fica em `pendente_emissao`, nada se perde".
6. Contrato verificado por **testes de contrato compartilhados**: a mesma suíte roda contra o `fake` e
   contra o adaptador real em ambiente de homologação, garantindo que o `fake` não mente.

## Consequências

**Positivas.** Suíte rápida e determinística. Troca de banco/provedor de assinatura é uma
implementação nova, não um refactor. O domínio permanece testável sem infraestrutura (§12.1).

**Negativas.** Um `fake` que diverge do comportamento real cria falsa confiança — daí a exigência do
item 6. Cada porta a mais é uma interface a manter.

## Alternativas descartadas

- **Chamar SDKs diretamente do serviço de aplicação** — descartada por §1.6 e porque inviabiliza a
  suíte determinística.
- **Gravar/reproduzir tráfego HTTP (VCR)** — útil como complemento nos testes de contrato, mas
  insuficiente como estratégia principal: fixtures gravadas envelhecem em silêncio e não permitem
  simular falha e degradação sob demanda.

## Critério de reversão

Nenhum previsto. Se uma integração se mostrar tão central que a abstração custe mais do que entrega
(candidato: o banco, se a operação ficar mono-banco por contrato de exclusividade), a porta permanece,
mas o `fake` pode ser simplificado.
