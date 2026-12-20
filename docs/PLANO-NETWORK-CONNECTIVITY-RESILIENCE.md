# Plano — Resiliência de conectividade e publicação Telegram

**Worktree:** `worktrees/network-connectivity-resilience`
**Branch:** `feat/network-connectivity-resilience`
**Base consolidada:** `882864d feat(network): pause transfers during connectivity loss`
**Atualizado em:** 2026-12-20

## Objetivo

Evitar que oscilações de internet deixem transferências presas e impedir mensagens duplicadas quando o Telegram aceita uma publicação, mas a resposta se perde.

## Estado confirmado

- [x] Monitor HTTPS com probes Google/Cloudflare, estados online/unstable/offline, limiares e histerese.
- [x] Gate compartilhado para uploads, downloads e leituras Telegram/WebDAV.
- [x] Pausa automática separada da pausa manual e retomada em limites seguros.
- [x] Backoff limitado em leituras e diagnósticos de erros aninhados.
- [x] Testes de monitor, gate Telegram, gate WebDAV e diagnósticos.
- [x] Documentação operacional da conectividade.
- [x] Commit da base: `882864d`.
- [x] Validações anteriores: check, compile, testes completos e diff-check passaram.

## Lacuna P0 — idempotência da publicação Telegram

**Problema:** `sendFile` do GramJS gera `randomId` internamente. Em `messages.SendMedia`, o Telegram pode aceitar a mensagem e a resposta se perder. O código atual evita repetir erros ambíguos dentro da mesma chamada, mas não conserva o identificador da publicação para recuperação após reinício. O fallback de bot para conta principal também não pode ocorrer depois de um resultado ambíguo.

### Etapas

1. **Contrato e identidade da operação**
   - [x] Introduzir um `publicationId` estável no limite da operação lógica.
   - [x] WebDAV deriva o ID do PUT e do índice da parte; backup de índice usa canal + revisão; chamadas independentes recebem IDs próprios.
   - [x] Distinguir duas operações intencionais do mesmo conteúdo.

2. **Journal durável**
   - [x] Persistir atomicamente `publicationId`, `randomId`, owner, fingerprints SHA-256 da identidade da conta e do peer de destino, e estado (pending/confirmed + msgId).
   - [x] Validar o schema e falhar fechado em journal inválido, sem gerar outro identificador para a mesma operação.
   - [x] Persistir antes de enviar `messages.SendMedia`.
   - [x] Manter confirmação até o consumidor gravar seu checkpoint durável; só então permitir limpeza.
   - [x] Guardar o journal em diretório persistente do perfil, nunca em diretório temporário.

3. **Publicação MTProto**
   - [x] Publicar com `Api.messages.SendMedia` explícito e `randomId` do journal.
   - [x] Preservar documento, filename, caption simples e retorno de mensagem do GramJS.
   - [x] Fazer o caminho fallback de upload simples usar a mesma identidade persistida.
   - [x] Tratar `FLOOD_WAIT` confirmado separadamente de timeout/reset ambíguo.
   - [ ] Validar equivalência de formatação/caption rica em cenários de integração.

4. **Owner e fallback**
   - [x] Fixar a operação ao owner persistido e recuperar a sessão específica.
   - [x] Em erro ambíguo, nunca migrar bot -> primary nem criar uma segunda publicação.
   - [x] Só permitir fallback de owner em erro explícito de rejeição e operação ainda pendente.
   - [x] Após reinício, retomar a mesma conta/owner e o mesmo `randomId`.

5. **Checkpoint e recuperação**
   - [x] Ligar confirmação do journal ao checkpoint do PUT: journal permanece até o checkpoint registrar o msgId.
   - [x] Manter checkpoints de partes grandes até a publicação e o checkpoint WebDAV serem confirmados.
   - [x] Se reiniciar após confirmação Telegram e antes do checkpoint WebDAV, recuperar o msgId do journal sem republicar.
   - [x] Não remover journal em cancelamento ou resultado ambíguo.

6. **Testes P0**
   - [x] Telegram aceitou/resposta perdida simulada; recuperação reutiliza o mesmo `randomId`.
   - [x] Reinício simulado antes do checkpoint WebDAV recupera a confirmação do journal.
   - [x] Reuso do mesmo `randomId` no fallback simples.
   - [x] Owner persistido pode ser readquirido por ID; owner ausente falha fechado.
   - [x] Operações intencionais independentes recebem `randomId` distintos.
   - [x] Journal corrompido, confirmação/ack, retenção de checkpoint e concorrência cobertos.

## Robustez e acabamento

7. [x] Lifecycle do monitor, waiters, cancellation, shutdown e flapping revisados e cobertos pelos testes existentes.
8. [x] Logs correlacionam operationId, randomId, owner e decisão de resultado ambíguo sem registrar credenciais.
9. [x] Line endings normalizados para evitar churn de CRLF/LF.
10. [x] `npm run check`, `npm run compile`, testes focados, `npm test` (1842 testes: 1839 passaram, 3 skip, 0 falhas), `npm run qa` (14 PASS, 4 N/A) e `git diff --check` executados.
11. [ ] Revisão final, commits e verificação do worktree limpo.

## Pendências conhecidas / validação externa

- [ ] Validar equivalência de captions com entidades/formatting avançado; o caminho explícito atual preserva caption simples e filename.
- [ ] Implementar varredura de limpeza para journals/checkpoints confirmados que sobrem se o processo cair entre salvar o checkpoint WebDAV e executar o ack (não afeta idempotência, mas pode deixar resíduos em disco).
- [ ] Fazer teste de integração controlado com Telegram real em ambiente de teste; não foi executado para evitar uploads reais sem autorização.

## Commits previstos

- [x] `feat(network): pause transfers during connectivity loss`
- [ ] `feat(upload): persist Telegram publication idempotency` (em revisão)
- [ ] `fix(upload): recover ambiguous publications after restart` (em revisão)
- [ ] `test(upload): cover Telegram publication recovery` (em revisão)
- [ ] `docs(network): document publication recovery guarantees` (em revisão)

## Limites operacionais

- Alterar somente este worktree.
- Não tocar em stashes nem em outros worktrees.
- Não fazer push, PR ou merge.
- Não iniciar o aplicativo nem executar uploads reais.
- Não criar commits vazios.
- Não declarar idempotência completa sem os testes de resposta perdida/reinício.
