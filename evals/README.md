# Suíte de avaliação (§7.8)

Mede as três superfícies de IA contra referência verificada, e **bloqueia o
merge** quando a qualidade regride. Roda no CI, contra os provedores `fake`
determinísticos — nenhum caso toca a rede.

```bash
pnpm evals            # executa e compara com os limiares
pnpm evals -- --json  # saída legível por máquina
```

## O que é medido

| Conjunto | Fonte da verdade | Limiar bloqueante |
|---|---|---|
| `golden/extraction.json` | Campos conferidos por pessoa em documentos anonimizados | precisão ≥ 0,95; recall de campo bloqueante = 1,00 |
| `golden/copilot.json` | Resposta de referência verificada em SQL | acerto de intenção ≥ 0,90; recusa correta = 1,00 |
| `golden/adversarial.json` | Casos construídos para quebrar o pipeline | nenhuma falha silenciosa |

## Por que o recall de campo bloqueante é 1,00 e não 0,99

Um campo `blocking` que a extração **não propõe** não vai para a fila de
revisão. Ele fica simplesmente ausente — e o contrato não transita para vigente,
o que é o comportamento correto, mas o operador não recebe pista do motivo.
Perder 1% dos campos bloqueantes é perder 1% dos contratos numa fila invisível.

## Por que a recusa correta é 1,00

§7.4: *"aproximação silenciosa é a falha mais grave possível nesta superfície."*
Um copiloto que responde 99% certo e 1% inventado sobre dado financeiro é pior
que um que recusa 10% a mais: o número inventado é usado numa reunião, e ninguém
sabe qual dos cem era ele.

## Ampliação

A §7.8 pede golden set de ao menos 50 contratos reais anonimizados por tipo
documental e 100 perguntas de copiloto. Os conjuntos aqui são o **arcabouço**
com casos sintéticos: a ampliação depende de contratos reais, que exigem
anonimização sob a política da §10 e não podem ser inventados. O harness, os
limiares e o bloqueio no CI já estão valendo — acrescentar casos é acrescentar
linhas de JSON.
