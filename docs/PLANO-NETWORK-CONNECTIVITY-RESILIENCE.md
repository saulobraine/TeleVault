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
10. [x] `npm run check`, `npm run compile`, `npm test` (1846 testes: 1843 passaram, 3 skip, 0 falhas), `npm run qa` (14 PASS, 4 N/A) e `git diff --check` executados nesta etapa.
11. [x] Revisão final anterior, commits `e7a9372` e `7ca2ddb`, e verificação pós-commit do worktree limpo.
12. [x] Limpeza conservadora de temporários órfãos, teste de retenção de journals/checkpoints e validação focada (8/8).

## Pendências conhecidas / validação externa

- [ ] Validar equivalência de captions com entidades/formatting avançado; o caminho explícito atual preserva caption simples e filename.
- [x] Implementar limpeza de arquivos temporários órfãos de gravações atômicas (`*.publication.json.*.tmp` e `*.part-cp.json.*.tmp`) com idade mínima de 24h, executada no startup desktop e headless.
- [x] Reconciliar journals de publicação confirmados no startup WebDAV quando checkpoint persistido ou índice canônico comprova exatamente `fileId` + `partIndex` + `msgId`.
- [x] Preservar journals sem checkpoint/índice correspondente, com divergência de `msgId`, operação desconhecida ou evidência duplicada/ambígua.
- [x] Reconciliação segura implementada no startup do DriveServer: enumera journals confirmados, checkpoints WebDAV válidos e índice atual; só executa ack com evidência única em cada fonte.
- [x] Instrumentar auditoria de reconciliação para separar IDs de operação inválidos, evidência ambígua e ausência total de evidência durável; preservar todos esses journals sem limpeza automática.
- [ ] Investigar operacionalmente os journals confirmados sem checkpoint nem índice correspondente em um perfil real (somente leitura), identificar se são operações abandonadas ou evidência ainda não indexada; não apagar sem prova durável. **Tentativa em 2026-12-21 bloqueada no gate G0** por processos ativos do TeleVault/Electron/CFAPI e processo Node/npm de testes; nenhum dado operacional foi lido. Relatorio: docs/audits/publication-journal-orphans-2026-12-21.md.
- [ ] Fazer teste de integração controlado com Telegram real em ambiente de teste; não foi executado para evitar uploads reais sem autorização.

## Commits previstos

- [x] `feat(network): pause transfers during connectivity loss`
- [x] `e7a9372 feat(upload): persist Telegram publication idempotency` — implementação, recuperação, testes e documentação consolidados no mesmo commit.
- [x] Limpeza conservadora de temporários órfãos implementada e validada (`adc49f9`).
- [x] `ba0c04d fix(upload): reconcile confirmed publication journals` — reconciliação via checkpoint/índice.
- [x] `16f061b fix(upload): audit publication recovery and caption entities` — auditoria conservadora de journals e transporte/validação de entidades Telegram de caption.

## Limites operacionais

- Alterar somente este worktree.
- Não tocar em stashes nem em outros worktrees.
- Não fazer push, PR ou merge.
- Não iniciar o aplicativo nem executar uploads reais.
- Não criar commits vazios.
- Não declarar idempotência completa sem os testes de resposta perdida/reinício.
