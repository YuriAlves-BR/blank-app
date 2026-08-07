# ADR-0007 — Trilha de auditoria append-only por trigger, não pela aplicação

- **Status:** aceito
- **Data:** 2026-08-07
- **Contexto normativo:** §2.2 P-18, §3.3.3, §10 (auditoria, retenção de 5 anos), §14.8

## Contexto

§3.3.3 exige trilha em tabela append-only com trigger, registrando diff em JSONB, **não deletável por
nenhum papel**. §14.8 eleva isso a critério de aceite: *"a trilha de auditoria reconstitui
integralmente quem alterou o quê, quando e com base em qual documento"*.

Implementar auditoria na camada de aplicação (interceptor, decorator, repositório) tem uma falha
estrutural: qualquer caminho de escrita que contorne a camada — uma migration de correção, um script
operacional, um `UPDATE` em incidente — não é auditado, e a trilha passa a ser incompleta sem que
ninguém perceba. Uma trilha incompleta e silenciosa é pior que a ausência de trilha, porque induz
confiança.

## Decisão

1. **Trigger genérico `audit.record()`** aplicado a toda tabela de negócio via `AFTER INSERT OR
   UPDATE OR DELETE ... FOR EACH ROW`. Registra:
   `table_name`, `record_id`, `operation`, `organization_id`, `changed_at` (`clock_timestamp()`),
   `changed_by` (`current_setting('app.user_id')`), `actor_kind` (`user | system | agent | migration`),
   `request_id`, `diff` (apenas as chaves efetivamente alteradas, em JSONB), `old_row`/`new_row`
   quando a tabela for marcada como sensível, e `source_document_id` quando o contexto o informar.
2. **Diff mínimo, não linha inteira, por padrão.** Guardar `old`/`new` completos em toda alteração
   multiplicaria o volume por ~20× sem ganho — o diff mais o encadeamento reconstrói o estado.
   Tabelas classificadas como sensíveis (financeiro liquidado, contratos vigentes, campos `blocking`)
   guardam a linha completa.
3. **Append-only garantido pelo banco, não por convenção:**
   ```sql
   REVOKE UPDATE, DELETE, TRUNCATE ON audit.audit_log FROM PUBLIC, app_rw;
   ```
   `app_rw` recebe apenas `INSERT` (executado pelo trigger, que roda `SECURITY DEFINER`) e `SELECT`
   filtrado por RLS. Nem o role da aplicação nem nenhum papel de negócio consegue alterar a trilha.
4. **Integridade verificável, em duas camadas.**
   - Cada linha carrega `row_hash = sha256(payload canônico)` — integridade da própria linha,
     calculada dentro do trigger, sem consultar nenhuma outra.
   - O encadeamento vive em `audit.audit_seal`: um processo de selagem periódico cobre um intervalo
     de `id`, grava o digest do intervalo e encadeia com o selo anterior por organização.
     Alteração ou remoção de qualquer linha coberta quebra o selo de forma detectável, e o conjunto
     de selos é exportável — atende à §10 (*"exportação em formato verificável"*).

   **Por que não `prev_hash` por linha.** Encadear no momento da escrita exigiria ler a última linha
   da organização com bloqueio, serializando *toda* escrita de negócio daquele tenant num único
   ponto. No volume alvo da §9 (500 mil movimentações por competência) isso é um gargalo estrutural
   inaceitável, e o ganho sobre a selagem é apenas a redução da janela de detecção — de minutos para
   milissegundos — sobre um evento que exige acesso direto ao banco para ocorrer.
5. **Particionamento mensal** com retenção de 5 anos (§10) e política de expurgo que só remove
   partições inteiras já verificadas e arquivadas, com registro do próprio expurgo.
6. **Leitura de dado pessoal também é auditada** (§10 exige auditoria sobre leitura *e* escrita de
   dado pessoal e financeiro). Como registrar todo `SELECT` por trigger é impossível, isso é feito na
   camada de aplicação, na porta de acesso a dados sensíveis, com o mesmo destino e o mesmo
   encadeamento — e a lacuna (leitura via SQL direto pelo role de migração) é fechada pelo log de
   auditoria do próprio PostgreSQL (`pgaudit`) em produção.
7. **Única escrita não-`INSERT` admitida**: a redação de PII exigida por eliminação sob LGPD
   (C-08 da sessão zero), executada por procedimento `SECURITY DEFINER` dedicado, com dupla
   autorização, que registra o próprio ato de redação e **recalcula a cadeia a partir do ponto**,
   preservando a verificabilidade.

## Consequências

**Positivas.** Nenhum caminho de escrita escapa. A trilha é verificável criptograficamente. O aceite
§14.8 é satisfeito por construção.

**Negativas.** Trigger em toda escrita custa ~10–20% de latência em `INSERT`/`UPDATE` — aceitável no
volume alvo e mitigado no fechamento em lote (que usa `COPY` em tabelas cujo trigger é `STATEMENT`
para o caminho de carga). `SECURITY DEFINER` exige revisão cuidadosa do `search_path` do trigger
(fixado explicitamente para evitar sequestro de função).

## Alternativas descartadas

- **Auditoria na aplicação** (interceptor NestJS) — descartada pela lacuna estrutural descrita.
  Permanece como *complemento* para leitura, onde trigger não alcança.
- **`pgaudit` puro** — registra o SQL, não o diff semântico por registro; não atende a P-18 (que pede
  a alteração legível) nem alimenta a linha do tempo unificada da §8.4.
- **Extensões de temporal tables / `pg_temporal`** — guardam versões completas; volume alto e sem o
  encadeamento de integridade.
- **Event sourcing** — ver ADR-0002; complexidade desproporcional.

## Critério de reversão

Se o custo do trigger inviabilizar o alvo de fechamento da §9 (verificado por teste de carga, §12.6),
a mitigação é mover o caminho de **carga em lote** para trigger de `STATEMENT` com registro agregado
por lote — nunca desativar auditoria em tabela de negócio.
