# Plano — Resiliência de conectividade e publicação Telegram

**Worktree:** `worktrees/network-connectivity-resilience`
**Branch:** `feat/network-connectivity-resilience`
**Base consolidada:** `882864d feat(network): pause transfers during connectivity loss`
**Atualizado em:** 2026-12-23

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


---

# Plano de conclusão: integração com `develop` e encerramento da worktree

> **Escopo (2026-12-23):** integrar `feat/network-connectivity-resilience` com `origin/develop`, revisar conflitos individualmente, validar contratos e testes e finalizar somente após os gates técnicos. Esta seção complementa o histórico anterior; não o substitui.
>
> **Estado-base observado:** `HEAD=96fbcb3` (`chore(ncr): save remaining config files from NCR slice`), branch `feat/network-connectivity-resilience`, working tree limpa, sem `MERGE_HEAD`. Divergência observada: 14 commits exclusivos locais e 123 exclusivos de `origin/develop`. Portanto, **não há merge em andamento**. As revisões anteriores dos arquivos 1–3 são preliminares e devem ser repetidas após sincronizar a base.
>
> **Segurança:** operar somente nesta worktree. Não alterar outras worktrees/stashes, não descartar alterações, não iniciar uploads reais, não acessar perfis/canais de produção e não fazer push/PR sem autorização. Se houver PR, a base obrigatória é `DEVELOP`.

## Definition of Done

- [ ] SHA da base remota e SHA da branch registrados.
- [ ] Estado inicial preservado e proveniência dos commits WIP revisada.
- [ ] Merge de `origin/develop` iniciado explicitamente e rastreável até seu commit.
- [ ] Cada conflito analisado um por um: `ours`, `theirs`, base comum, chamadores, tipos, comportamento e testes.
- [ ] Nenhum marcador de conflito ou entrada em `git ls-files -u`.
- [ ] Contratos de conectividade, MTProto, owner, publication journal, randomId, checkpoint e recuperação preservados.
- [ ] Verificações estáticas, compilação e testes focados aprovados.
- [ ] Suíte ampla concluída com resumo TAP integral ou limitações documentadas sem falso PASS.
- [ ] Diff final revisado, inclusive workflows, scripts, docs, binários e sidecar Rust.
- [ ] Commit de merge criado após validação e SHA/pais registrados.
- [ ] Branch local; push/PR somente mediante solicitação explícita.

## Fase 0 — Revalidar estado e preparar integração

- [x] Confirmar worktree `worktrees/network-connectivity-resilience`.
- [x] Confirmar branch `feat/network-connectivity-resilience`.
- [x] Confirmar `HEAD=96fbcb3` e working tree limpa na inspeção de 2026-12-23.
- [x] Confirmar `MERGE_HEAD` ausente: não há merge ativo.
- [x] Registrar divergência observada: 14 commits locais / 123 commits de `origin/develop`.
- [x] Executar e registrar `git status --short --branch`, `git log --graph --oneline --decorate --all -40`, `git merge-base HEAD origin/develop` e `git rev-list --left-right --count HEAD...origin/develop` após fetch: merge-base `6afe73b05ab4a78711e89f7e039519174de7549d`; divergência `14 135`.
- [x] Atualizar `origin/develop` com `git fetch origin`; SHA anterior `e3c757d`, SHA atualizado `fe145ec2bffd71d7424bca5d93b6e57e8ae6fc13` (`v1.4.0-dev.69`). Não foi usado reset/rebase.
- [x] Classificar commits exclusivos: 6 commits funcionais/documentais iniciais (conectividade, idempotência, reconciliação/auditoria) e 8 commits de snapshot WIP por área (CI, CFAPI Rust, core, renderer, scripts, testes, docs, configuração); inventário completo registrado pela listagem de commits e diff de arquivos.
- [ ] Revisar se snapshots WIP incluem somente a fatia NCR; procurar segredos, arquivos gerados indevidos e conteúdo de outras worktrees. A revisão inicial encontrou alterações amplas em 124 arquivos (21.859 inserções / 9.915 remoções), incluindo UI/CFAPI/QA; requer auditoria semântica por área.
- [ ] Verificar proveniência e compatibilidade de `apps/desktop/vendor/televault-cfapi/bin/televault-cfapi.exe` com o fonte Rust e política do repositório. O binário está versionado (2.344.091 bytes; SHA-256 `8B577E5C6C855B4809F9CBC421AD73E76BA6D48D1E26C624BEF2A159399F6528`); toolchain Cargo/Rust disponível, build de reprodução ainda não concluído.
- [ ] Confirmar ausência de processos de build/teste anteriores concorrendo nesta worktree; não encerrar processos alheios.
- [ ] Registrar SHA de segurança antes do merge; não criar cópias indiscriminadas nem mover a branch.

**Gate F0:** não iniciar merge se a base remota, estado da branch ou proveniência dos commits WIP estiverem incertos.

## Fase 1 — Inventário e resolução individual dos conflitos

- [x] Iniciar merge local de `origin/develop` explicitamente com `git merge --no-commit --no-ff origin/develop`; merge permanece sem commit.
- [x] Capturar lista real: 10 conflitos em `git diff --name-only --diff-filter=U`; registrar os nomes e decisões abaixo.
- [x] Comparar os lados e revisar semântica, tipos, chamadores e testes nos 10 arquivos conflitantes; para `put-upload.ts`, comparar também o conteúdo integral dos estágios 2/3.
- [x] Classificar: 5 arquivos de produção/contrato e 5 arquivos de teste.
- [x] Resolver um arquivo por vez e executar `git diff --cached --check -- <arquivo>` em cada arquivo resolvido.
- [x] Confirmar ausência de marcadores em `src`/ `tests`, `git diff --name-only --diff-filter=U` vazio e `git ls-files -u` vazio; a revisão semântica foi registrada, testes ainda pendentes.

### Registro da resolução real do merge — 2026-12-23

Conflitos encontrados após atualizar `origin/develop` para `fe145ec2`:

- [x] `apps/desktop/src/engine/index-sync-coordinator.ts`: adotada a assinatura de substituição por caminho com suporte a remoção; preservadas as resoluções seguras de `delete-modify`, `rename-collision`, `move-modify` e `move-move`. As escolhas são reaplicadas sobre todos os caminhos afetados antes de recomputar o merge.
- [x] `apps/desktop/src/telegram/bot-pool.ts`: preservada a aquisição por owner preferido e cancelamento durante a criação da sessão.
- [x] `apps/desktop/src/telegram/index-backup.ts`: o ID determinístico do backup é tratado como `publicationId` do journal persistente; fallback deriva identidade do peer, mensagem anterior, nome, caption e hash do payload. O journal só é confirmado após pin/delete da mensagem anterior.
- [x] `apps/desktop/src/telegram/upload.ts`: preservado o RPC explícito `Api.messages.SendMedia`, `randomId` persistido, fingerprint de owner/peer, caption entities, classificação de resultado ambíguo e ack do journal; integradas aquisição de lanes, reconexão/retry de partes e cancelamento do lado develop. O tracker de partes só finaliza após a checagem de cancelamento e mantém checkpoint quando há journal ativo.
- [x] `apps/desktop/src/webdav/put-upload.ts`: selecionado o estágio NCR após comparar ambos os lados; ele já chama `uploadFile` com identidade estável `fileId:partIndex` e executa `completePublication` somente depois do checkpoint WebDAV durável. O estado de publicação duplicado do outro lado não foi copiado, pois o journal Telegram é a fonte persistente canônica; mantidos os gates de conectividade e retry park sem estacionar resultado ambíguo.
- [x] `apps/desktop/tests/index-merge.test.js`: mantidos os novos asserts de origem dos moves e os casos de árvore inválida/paths e fileIds duplicados.
- [x] `apps/desktop/tests/index-sync-coordinator-merge-v2.test.js`: mantidos os testes de resolução de delete-modify, rename e moves.
- [x] `apps/desktop/tests/p0-send-media-transient-error-text.test.js`: mantidos os testes NCR de FLOOD_WAIT/journal e adicionados testes de cancelamento adaptados à assinatura journal-first; o cancelamento preserva a marca de resultado ambíguo.
- [x] `apps/desktop/tests/p0-upload-owner-peer-early.test.js`: mantido o contrato de pool com `notifyFlood` além do runner assíncrono.
- [x] `apps/desktop/tests/upload-parts.test.js`: mantidos os testes de não-fallback em falha de transporte e acrescentado teste do fallback sequencial protegido por `_sendMedia`/journal.

**Estado da Fase 1:** conflitos textuais resolvidos e índice sem entradas não mescladas. A aprovação semântica final depende dos testes focados e do check/compile, ainda bloqueados pela instalação incompleta das dependências.

### Fase 1A — Lista previamente identificada (reconfirmar após novo merge)

- [x] **1. `apps/desktop/src/engine/engine-facade.ts` — revisão preliminar:** monitor instanciado; métodos start/stop presentes; bootstrap e shutdown tinham chamadas identificadas. **Pendente:** revalidar lifecycle, callback, teardown e testes após nova base.
- [x] **2. `apps/desktop/src/telegram/bot-sessions.ts` — revisão preliminar:** adapter mantém `uploadFile`/`getResponseMessage` e randomId de `develop`. **Pendente:** revalidar tipos GramJS, owner preferido, fallback e restart.
- [x] **3. `apps/desktop/src/telegram/index-backup.ts` — revisão preliminar:** `publicationId`, `completePublication()` e gate de conectividade observados. **Pendente:** validar ordem upload → pin → delete antigo → ack e falhas intermediárias.
- [ ] **4. `apps/desktop/src/telegram/storage.ts`:** reconciliar adapter primário/bots/protocolo; `uploadFile`, `getResponseMessage`, journal, fingerprints de owner/peer, randomId, caption entities, cancelamento e reconexão. Nenhum adapter pode contornar journal ou fazer fallback após resultado ambíguo.
- [ ] **5. `apps/desktop/src/telegram/upload.ts`:** conferir assinatura posicional e chamadores; preservar `publicationId`, `randomId`, `preferredOwnerId`, callbacks de owner/publication state e `captionEntities`; ordem `sending` → RPC → `confirmed`; separar FLOOD_WAIT de falha ambígua.
- [ ] **6. `apps/desktop/src/webdav/put-upload.ts`:** identidade estável por operação/parte, checkpoint, retomada, pausa, retry e cancelamento; confirmar evidência durável antes de ack e ausência de republicação após restart.
- [ ] **7. `apps/desktop/src/webdav/types.ts`:** reconciliar tipos de publicationId, randomId, owner, callbacks, `completePublication`, journals confirmados, `waitForConnectivity`, `isConnectivityAvailable` e `connectivityPaused`; eliminar incompatibilidades posicionais.
- [ ] **8. `apps/desktop/src/webdav/upload-checkpoint.ts`:** formato/versão, atomicidade, compatibilidade retroativa, recuperação de arquivos grandes, estado das partes e migração; não apagar/reinterpretar checkpoints sem evidência.
- [ ] **9. `apps/desktop/tests/p0-send-media-transient-error-text.test.js`:** preservar randomId, FLOOD_WAIT, resposta perdida, restart, fallback simples, caption entities e offsets UTF-16; comparar testes dos dois lados e evitar duplicação.
- [ ] **10. `apps/desktop/tests/p0-upload-owner-peer-early.test.js`:** preservar resolução antecipada de owner/peer; falhas devem ocorrer antes do upload; cobrir preferredOwnerId, cache, bot e conta principal.
- [ ] **11. `apps/desktop/tests/upload-parts.test.js`:** preservar divisão, ordem, retry e limites; integrar pause/resume/checkpoint sem enfraquecer asserts.

### Fase 1B — Integração sem conflito textual

- [ ] `telegram/protocol.ts`: contratos `TgClient`/`TgMessage` compatíveis com adapters primário e bot.
- [ ] `telegram/send-media.ts`: `Api.messages.SendMedia`, randomId, retorno GramJS, erro ambíguo e owner.
- [ ] `webdav/put.ts`, `put-upload.ts`, `upload-checkpoint.ts`, `upload-operation-lock.ts`: lock, serialização, reentrada, cancelamento, shutdown e retomada.
- [ ] `main/application-bootstrap.ts` e `engine-mount.ts`: start/stop do monitor sem timer órfão ou duplicação.
- [ ] `network/connectivity-monitor.ts` e consumidores: estados, histerese, timeout, cancelamento e waiters.
- [ ] `engine/engine-types.ts`, `engine-wiring.ts` e state: coerência de tipos/runtime.
- [ ] Workflows CI/release, `package.json`, scripts QA/visual e tsconfig: preservar mudanças necessárias de develop.
- [ ] `vendor/televault-cfapi/src/placeholders.rs` e binário: compatibilidade API/workflow e origem do artefato.
- [ ] Docs/planos NCR: evitar sobrescrever planos canônicos mais recentes de develop.

**Gate F1:** todos os conflitos reais revisados individualmente, decisões justificadas e nenhum marcador remanescente.

## Fase 2 — Auditoria de contratos e invariantes

### 2.1 Publicação Telegram e idempotência

- [ ] Uma operação lógica mantém identidade estável em todas as tentativas da mesma parte.
- [ ] Operações intencionais independentes recebem IDs diferentes mesmo com conteúdo idêntico.
- [ ] Journal é persistido atomicamente antes do RPC.
- [ ] `randomId` respeita signed 64-bit e não muda durante retry/restart da mesma operação.
- [ ] Owner e peer são fixados e validados por fingerprints; credenciais não são persistidas em claro.
- [ ] Timeout/ECONNRESET/socket fechado é ambíguo: não há fallback bot → primary nem novo randomId.
- [ ] FLOOD_WAIT confirmado e rejeição explícita são distintos de resultado ambíguo.
- [ ] Recuperação `confirmed` retorna mesmo `msgId` sem novo `SendMedia`.
- [ ] Journal inválido, owner/credencial/peer divergente falha fechado.
- [ ] Caption entities são preservadas e validadas em unidades UTF-16 contra o texto transmitido.

### 2.2 Checkpoints, journal e WebDAV

- [ ] Checkpoint de partes só avança com sucesso comprovado.
- [ ] Journal confirmado permanece até checkpoint WebDAV durável ou evidência canônica equivalente.
- [ ] Ack exige correspondência única de `fileId`, `partIndex` e `msgId`; ausência, ambiguidade ou divergência preserva journal.
- [ ] Retomada após crash não republica partes confirmadas.
- [ ] Lock impede concorrência duplicada e é liberado em sucesso, erro, cancelamento e shutdown.
- [ ] Retry respeita conectividade, pausa manual, backoff e cancelamento.
- [ ] Progresso não confirmado não aparece como concluído.
- [ ] Checkpoints legados são compatíveis ou rejeitados explicitamente, nunca reinterpretados silenciosamente.

### 2.3 Conectividade e lifecycle

- [ ] `unknown`, `online`, `unstable`, `offline` e `stopped` têm semântica coerente em monitor, engine, DriveServer e UI.
- [ ] Falha isolada de endpoint não pausa tudo; histerese evita flapping.
- [ ] Gate ocorre antes de novos I/Os remotos e em limites seguros entre partes/blocos.
- [ ] Waiters são liberados por reconexão, cancelamento, fechamento e shutdown.
- [ ] Sessão Telegram é diagnosticada separadamente da conectividade pública.
- [ ] Timers/listeners não vazam em restart, logout ou shutdown.

### 2.4 Compatibilidade e regressões

- [ ] APIs públicas/IPC e contratos desktop/headless/CLI permanecem compatíveis.
- [ ] Nenhum comportamento de develop foi removido apenas por não existir na branch antiga.
- [ ] Nenhuma funcionalidade NCR foi descartada em favor de develop sem justificativa.
- [ ] Erros de transporte, protocolo e payload excessivo mantêm classificações distintas.
- [ ] Criptografia do cofre, formato do índice e integridade de dados não sofrem alterações acidentais.

## Fase 3 — Validação incremental (um teste por vez)

> Antes de cada execução, confirmar que não há outra suíte/processo concorrendo nesta worktree. Registrar comando, exit code, PASS/FAIL/SKIP e duração. Em falha, parar, diagnosticar, corrigir e repetir o teste focal antes de seguir.

### 3.1 Estático e tipos

- [ ] `git diff --check`.
- [ ] `npm run check`.
- [ ] `npm run compile`.
- [ ] Confirmar scripts disponíveis em `apps/desktop/package.json` e executar QA estático aplicável.

### 3.2 Telegram/publicação

- [ ] `node --test apps/desktop/tests/send-media-random-id.test.js`.
- [ ] `node --test apps/desktop/tests/p0-send-media-transient-error-text.test.js`.
- [ ] `node --test apps/desktop/tests/p0-upload-owner-peer-early.test.js`.
- [ ] `node --test apps/desktop/tests/p0-upload-ambiguous-owner.test.js`.
- [ ] `node --test apps/desktop/tests/bot-pool-preferred-owner.test.js`.
- [ ] `node --test apps/desktop/tests/index-backup-publication-id.test.js`.
- [ ] `node --test apps/desktop/tests/upload-publication-journal.test.js`.
- [ ] `node --test apps/desktop/tests/p0-session-revoked-guard.test.js`.

### 3.3 WebDAV/checkpoints

- [ ] `node --test apps/desktop/tests/upload-parts.test.js`.
- [ ] `node --test apps/desktop/tests/upload-checkpoint.test.js`.
- [ ] `node --test apps/desktop/tests/put-publication-intent.test.js`.
- [ ] `node --test apps/desktop/tests/put-part-retry-park.test.js`.
- [ ] `node --test apps/desktop/tests/put-crash-process-e2e.test.js`.
- [ ] `node --test apps/desktop/tests/put-journal-enospc.test.js`.
- [ ] `node --test apps/desktop/tests/put-inflight-cancel-onyx.test.js`.

### 3.4 Conectividade/lifecycle

- [ ] `node --test apps/desktop/tests/connectivity-monitor.test.js`.
- [ ] `node --test apps/desktop/tests/connectivity-transfer-gate.test.js`.
- [ ] `node --test apps/desktop/tests/connectivity-telegram-gate.test.js`.
- [ ] `node --test apps/desktop/tests/download-backstop.test.js`.
- [ ] `node --test apps/desktop/tests/upload-error-diagnostics.test.js`.
- [ ] Executar teste de lifecycle identificado no repositório; confirmar nome antes de rodar (não presumir que `engine-lifecycle.test.js` exista).

### 3.5 Suíte ampla

- [ ] Executar suíte padrão `npm test` no diretório correto após os focados passarem.
- [ ] Executar `npm run test:rclone` se disponível e em janela sem concorrência.
- [ ] Capturar resumo TAP integral; ausência de saída ou timeout não é evidência de sucesso.
- [ ] Classificar cada SKIP; E2E CFAPI gated não equivale a E2E nativo aprovado.
- [ ] Se houver falha intermitente, encontrar a causa; não relaxar asserts para forçar verde.

**Gate F3:** checks/build e testes locais obrigatórios passam; falhas e skips têm causa e impacto documentados.

## Fase 4 — Gates externos e validação de integração real

- [ ] Telegram em canal de teste descartável: enviar `randomId=R`, simular perda da resposta após aceitação, reiniciar processo e repetir com o mesmo `R`; confirmar uma única mensagem e o mesmo `msgId`.
- [ ] Repetir com identidade de operação nova e confirmar uma nova mensagem independente.
- [ ] Usar somente conta/canal de teste autorizado; nunca canal de produção.
- [ ] E2E Windows Cloud Files API com SyncRoot isolado e dados descartáveis; verificar lifecycle, placeholders, hydration, callbacks e shutdown.
- [ ] Build/teste Rust nativo Windows/MSVC e N-API real; confirmar que binário distribuído corresponde ao fonte revisado.
- [ ] Soak/performance do sidecar Rust e reconciliação do journal no startup, se forem gates de release.
- [ ] CI hosted após autorização de push/PR; FreeBSD somente em runner compatível.
- [ ] Registrar findings de dependências dev/build separadamente de vulnerabilidades runtime; não usar `--force`/overrides sem análise.

**Gate F4:** gates que exigem credenciais, canal de teste, SyncRoot isolado ou runner externo indisponível são BLOQUEADOS/NÃO EXECUTADOS, nunca PASS. Decidir explicitamente se cada gate é obrigatório para merge local ou apenas para release.

## Fase 5 — Revisão final e commit de merge

- [ ] `git status --short --branch` e `git ls-files -u` sem conflitos.
- [ ] `git diff --check` sem erros.
- [ ] Revisar `git diff origin/develop...HEAD` e `git diff --cached` por categoria.
- [ ] Revisar `git diff --stat`/`--numstat`; explicar inclusões/exclusões grandes e binários.
- [ ] Confirmar preservação de documentação, planos e relatórios locais sem sobrescrever versões mais novas de develop.
- [ ] Confirmar ausência de segredos, tokens, sessões, arquivos de perfil e dados de usuário no diff.
- [ ] Confirmar testes obrigatórios e limitações restantes documentadas.
- [ ] Criar commit de merge somente após gates locais obrigatórios passarem.
- [ ] Registrar SHA do commit e pais com `git show -s --format=%P HEAD`.
- [ ] Confirmar `origin/develop` ancestral de HEAD com `git merge-base --is-ancestor origin/develop HEAD`.
- [ ] Não fazer push nem PR sem pedido explícito; se solicitado, usar `DEVELOP` como base.

## Fase 6 — Fechamento e relatório

- [ ] Atualizar este plano com estado final por fase, comandos, resultados, duração e SHAs.
- [ ] Diferenciar revisado, implementado, testado localmente, testado em integração real e bloqueado por ambiente.
- [ ] Listar riscos residuais e gates de release ainda não cobertos pelo merge local.
- [ ] Confirmar se a worktree deve permanecer para QA ou se há autorização para removê-la; nunca remover automaticamente.

## Registro de execução — 2026-12-23

- [x] Plano detalhado de integração adicionado ao documento canônico, preservando o histórico anterior.
- [x] Estado observado: `HEAD=96fbcb3`, branch `feat/network-connectivity-resilience`, working tree limpa antes da edição do plano.
- [x] `MERGE_HEAD` ausente; a próxima execução deve iniciar pela Fase 0, não continuar um merge antigo.
- [x] Divergência observada em relação a `origin/develop`: 14 commits locais / 123 commits remotos.
- [x] `git fetch origin` executado em 2026-12-23; `origin/develop` atualizado de `e3c757d` para `fe145ec2bffd71d7424bca5d93b6e57e8ae6fc13` (tag `v1.4.0-dev.69`).
- [x] Divergência recalculada após o fetch: `14 135` (`HEAD...origin/develop`), com `HEAD=96fbcb3d56879be2a5f22edb6f178ddd2c474c82` e `origin/develop=fe145ec2bffd71d7424bca5d93b6e57e8ae6fc13`.
- [ ] Registrar `merge-base` e revisar novamente a lista/diff dos 14 commits exclusivos; comandos Git adicionais falharam intermitentemente no MCP nesta execução.
- [x] Revisões preliminares dos arquivos 1–3 registradas; precisam ser repetidas após sincronizar a base.
- [ ] Fase 0 integralmente concluída e SHA de `origin/develop` congelado.
- [ ] Fase 1: conflitos atuais resolvidos e revisados individualmente.
- [ ] Fases 2–3: auditoria de contratos e validação local concluídas.
- [ ] Fase 4: gates externos executados ou explicitamente classificados.
- [ ] Fases 5–6: commit de merge, ancestralidade e relatório final.


## Registro de validação e preparação do PR — 2026-12-23

- [x] Dependências instaladas com `npm ci --no-audit --no-fund` (648 pacotes; exit code 0).
- [ ] `npm run check` — **FAIL**: contratos TypeScript incompatíveis entre TelegramStorage/TgClient/WebdavStorage, Engine/connectivityMonitor e DriveContext/TransferTracker/WebDAV publication APIs.
- [ ] `node --test apps/desktop/tests/index-merge.test.js` — **FAIL**: casos de move/rename não retornam origem esperada e validações de árvore/paths/fileIds inválidos retornam `ready` em vez de `blocked`.
- [ ] `node --test apps/desktop/tests/index-sync-coordinator-merge-v2.test.js` — **FAIL**: `coordinator.mergeReviewStatus is not a function` nos testes de resolução de conflitos.
- [ ] `node --test apps/desktop/tests/p0-send-media-transient-error-text.test.js` — **FAIL**: 6 passed / 4 failed; falhas em cancelamento/lane, preservação de resultado ambíguo, recuperação owner/journal e fallback simples.
- [x] `node --test apps/desktop/tests/p0-upload-owner-peer-early.test.js` — **PASS**: 2 passed / 0 failed.
- [ ] `node --test apps/desktop/tests/upload-parts.test.js` — **FAIL**: 12 passed / 1 failed; fallback sequencial não satisfez o assert de `CustomFile`.
- [ ] Não foi executada a suíte ampla nem os gates externos; a compilação/check falhou e os testes diretos podem carregar JS gerado desatualizado. Os resultados focados são diagnósticos, não validação final da integração.
- [x] Merge de `origin/develop` continua sem conflitos textuais, com `MERGE_HEAD=fe145ec2bffd71d7424bca5d93b6e57e8ae6fc13`.
- [ ] Commit e PR solicitados pelo usuário serão criados com as falhas acima explicitamente documentadas; PR deve permanecer em draft até correção e revalidação.

