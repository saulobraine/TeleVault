# Plano de conclusão do worktree — TeleVault

Data: 2026-12-20
Branch: `fix/test-suite-concurrency-default`
HEAD de referência: `a493263`
Estado: Em execução; F0 concluída, F1–F7 em andamento ou planejadas.

## Objetivo

Concluir o worktree com segurança de upload Telegram/MTProto, retomada após falhas, integração, qualidade e empacotamento. Código sem validação será marcado como **Implemented-not-validated**, nunca como concluído.

## Diagnóstico inicial
- [x] Branch/HEAD confirmados; working tree limpa.
- [x] Commits recentes cobrem cancelamento, timeouts ambíguos, fingerprint integral, identidade do arquivo aberto e verificação de checkpoint.
- [x] GramJS instalado: `telegram@2.26.22`.
- [x] `AGENTS.md` lido: gates `npm run check`, `npm test`, `npm run qa`.
- [x] `src/telegram/upload.ts` e `node_modules/telegram/client/uploads.js` inspecionados.
- [x] GramJS `sendFile` cria `messages.SendMedia` internamente e não expõe `randomId` em sua API pública.
- [x] O fallback sequencial de `uploadFile` foi integrado ao `_sendMedia` em `febb887`; os dois caminhos compartilham a política de publicação.
- [x] Confirmar refs/worktrees/stashes e executar baseline atual; há muitas worktrees auxiliares ativas, todas mantidas intocadas.
- [x] Mapear caminhos principal, fallback e owner; fallback sequencial agora usa `_sendMedia`; sessão principal e sessões de bot compartilham o adaptador `SendMedia(randomId)`.

## Restrições
1. Permanecer na branch atual; não fazer checkout de outras branches.
2. Não alterar `worktrees/network-connectivity-resilience` (branch separada, mesmo HEAD no início), worktrees Rust, `worktrees/sync-functionality-fixes`, `prototypes/` ou conteúdo de `worktrees/`.
3. Stage sempre por caminho explícito; nunca `git add .`.
4. Não descartar/aplicar stashes.
5. Sem push, merge ou PR sem autorização.
6. Sem `npm audit fix --force`, overrides amplos ou upgrades incompatíveis com Node 22/24.
7. TDD obrigatório: teste vermelho observado → implementação → verde → refatoração.
8. Ler arquivos integralmente antes de editar; validar TS/JS, EOL e diff.
9. Resultado remoto ambíguo nunca pode gerar reenvio automático com nova identidade.

## Arquitetura e decisão técnica

Separar upload de bytes (partes MTProto, fingerprint, checkpoint) da publicação da mídia (`messages.SendMedia` com `randomId` determinístico e persistido).

Fluxo implementado para PUT: `UploadParts → ValidateCheckpoint → PersistCheckpoint(fileId) → SendMedia(randomId(fileId, partIndex)) → PersistRemoteMessage → CommitIndex → ClearCheckpoint`. Para backup do índice, a identidade é derivada de peer, mensagem anterior, nome/caption e hash do payload.

GramJS `sendFile` não expõe `randomId`; o adaptador usa `_fileToMedia` e constrói `Api.messages.SendMedia` explicitamente. Não declarar exactly-once como provado: a construção TL e a persistência/reutilização do ID foram testadas localmente, mas a deduplicação remota precisa de teste em canal Telegram isolado. Não enviar com ID novo após resultado ambíguo.
## Fases

### F0 — Baseline e inventário
- [x] `git status --short --branch`, `git log -10`, `git worktree list`, `git stash list` (inventário concluído; vários worktrees paralelos identificados).
- [x] Executar `npm run check`, `npm test`, `npm --workspace=apps/desktop run qa` (check PASS; 1.812 PASS / 0 FAIL / 3 SKIP em 89,3s; QA 17 PASS / 0 FAIL / 1 N/A).
- [x] Executar `npm audit --omit=dev` e `npm audit --json`; runtime: 0 vulnerabilidades; árvore completa: 23 moderadas e 2 altas (cadeias dev/build).
- [x] Registrar PASS/FAIL/SKIP e duração: testes 89,3s; QA estático aprovado. `_sendMedia` e o fallback/owner foram inspecionados; o bypass direto do fallback foi removido em `febb887` e agora usa `_sendMedia` (rate gate, classificação de timeout ambíguo e política de flood comuns). `npm run pack` PASS; `git diff --check` PASS. O aviso `MaxListenersExceededWarning` não foi reproduzido na suíte completa atual; permanece apenas o `ExperimentalWarning` de `localStorage` do Node.
Aceite: baseline reproduzível e inventário completo.

### F1 — Journal/identidade de publicação
- [x] Identidade PUT estável derivada do `fileId` restaurado do checkpoint + índice da parte.
- [x] Persistir checkpoint/intenção com `fileId` antes do primeiro RPC `SendMedia`.
- [x] Reutilizar o mesmo ID após falha ambígua e restart; não apagar testemunha em cancelamento ambíguo.
- [x] Identidade de backup de índice derivada de peer, `oldMsgId` e hash lógico do JSON; retries cifrados com IV novo mantêm o mesmo ID.
- [x] Persistir `pendingPublication.ownerId` junto da parte pendente antes do RPC; retries retomam na mesma conta Telegram. Backup de índice fixa a conta `primary`.
- [ ] Expandir para estados explícitos `prepared`, `sending`, `confirmed`, `unknown`, `committed` e política de reconciliação; o checkpoint atual cobre o risco de reenvio, mas não é um journal de estados completo.
- [x] Testar corrupção do checkpoint: `ECHECKPOINTCORRUPT` falha fechado; `ENOENT` é a única condição tratada como checkpoint ausente.
- [x] Checkpoints legados incompletos sem `publicationVersion` são bloqueados (`ELEGACY_PUBLICATION_UNKNOWN`) para não repetir uma parte de resultado desconhecido.
- [ ] Testar limpeza/reconciliação após commit confirmado.
Aceite parcial: identidade estável é persistida e reusada; journal de estados/reconciliação ainda pendente.

### F2 — Publicação idempotente
- [x] Adaptador explícito `_fileToMedia → messages.SendMedia(randomId)`; GramJS `long` validado com `big-integer`.
- [x] Reutilizar identidade no PUT após recuperação do checkpoint.
- [x] Adaptar sessão principal e sessões de bots.
- [x] Persistir e reutilizar o owner selecionado antes do envio; resultado ambíguo não troca de bot para primary. Backup de índice força primary.
- [x] Eliminar bypass no fallback sequencial; ambos os caminhos passam por `_sendMedia`.
- [x] Classificar timeout/ECONNRESET e falha de decodificação após `invoke` como resultado ambíguo.
- [x] Preservar a testemunha em cancelamento ambíguo e verificar cancelamento antes de iniciar RPC após espera de lane.
- [x] Backup de índice usa ID estável derivado do payload e contexto de publicação.
- [x] Testar `InputFile` e `InputFileBig`; teste de construção de `messages.SendMedia` verifica `randomId` serializável.
- [ ] Testar `CustomFile` e concorrência real da mesma operação.
- [ ] Validar deduplicação remota em sessão/canal Telegram isolado; sem isso, não declarar exactly-once.
Aceite parcial: mesmo ID em retries/restarts simulados; confirmação remota ainda pendente.

### F3 — Recuperação e conectividade
- [x] Revisar retries de partes e publicação separadamente.
- [x] Timeout ambíguo de `SendMedia` não ganha retry automático nem troca de owner; checkpoint permanece.
- [x] Confirmar fingerprint integral e vínculo ao mesmo arquivo aberto (gates já existentes e suíte de checkpoint).
- [ ] Testar queda de rede, DNS indisponível, reconexão, latência, perda de resposta e restart em integração Telegram.
- [x] Validar partes remotas antes de confiar no checkpoint.
- [x] Rechecar cancelamento após `channelFor`/preparação e antes de iniciar o envio.
- [x] Monitor HTTPS Google/Cloudflare permanece no worktree `network-connectivity-resilience`, sem misturar disponibilidade de Internet com MTProto.
- [ ] Validar reconexão/retomada integrada em sessão Telegram isolada.
Aceite: retomada previsível, sem sucesso falso ou reenvio cego; logs diagnosticáveis.

### F4 — Integração e testes
- [x] Testes unitários determinísticos para identidade, adaptador, resultado ambíguo e checkpoint corrompido.
- [x] Integração local com GramJS TL fake e restart simulado com diretório persistente.
- [ ] Concorrência: duas tentativas da mesma operação não publicam duas vezes.
- [ ] Teste real em sessão Telegram isolada/canal de teste; credenciais fora do chat.
- [x] Testes existentes validam SHA-256/fingerprint após retomada; falta teste real end-to-end do `SendMedia(randomId)`.
- [x] Não usar perfil pessoal nem registrar SyncRoot real.
Aceite: testes passam; teste real confirma integridade/ausência de duplicação ou limitação é bloqueio explícito.

### F5 — CFAPI, QA e desktop
- [x] Suíte completa com concorrência 4: 1.829 PASS / 0 FAIL / 3 SKIP (99,1s).
- [ ] Dois E2E CFAPI somente com isolamento e pré-requisitos confirmados; os três skips incluem E2E gated por ambiente.
- [ ] Smoke rclone/WebDAV dedicado.
- [x] G18 ficou N/A sem frames/regiões Stitch reais; não foi promovido a PASS.
- [x] ExperimentalWarning `localStorage` do Node registrado; sem falha associada nos testes.
- [ ] Revisar dependências duplicadas no pack.
Aceite: gates sem falhas; E2E seguro ou bloqueio documentado; nenhum PASS sem evidência.

### F6 — Segurança e release
- [ ] Investigar patches estáveis para `tar`, `semver`, `glob`, `minimatch` e semantic-release.
- [x] Preservar Node 22/24; não adotar ferramentas que exijam Node 26 sem decisão.
- [x] Não usar Electron Builder alpha; pack usou electron-builder 26.18.1.
- [x] Auditoria baseline: runtime 0 vulnerabilidades; árvore completa 23 moderate / 2 high em dependências dev/build.
- [x] `npm run pack` PASS; artefato `apps/desktop/dist/win-unpacked/TeleVault.exe` criado e Fuses aplicados.
- [x] Vulnerabilidades dev/build remanescentes documentadas acima; correção de dependências fora do escopo desta rodada.
Aceite: build reproduzível, runtime limpo e riscos restantes explícitos.

### F7 — Revisão e entrega
- [x] Revisar diff integral, arquivos gerados, EOL e ignorados; normalizar EOL para evitar churn.
- [x] Rodar `npm run check`, `npm run compile`, suíte (1.829/0/3), QA estático (17/0/1 N/A), pack e `git diff --check`; auditoria reutiliza baseline F0. Smoke Telegram/CFAPI real continua pendente.
- [x] Atualizar este plano com evidências e estado de cada requisito.
- [x] Commits Conventional Commits pequenos após gates; stage explícito.
- [x] Confirmar status, branch, HEAD e histórico; árvore limpa.
- [ ] Sem push/merge/PR sem autorização.
Aceite final: requisitos críticos concluídos, árvore limpa, commits rastreáveis e limitações declaradas.

## Matriz de aceitação

| ID | Cenário | Resultado |
|---|---|---|
| PUB-01 | Telegram aceita SendMedia e resposta se perde | Sem segunda mensagem |
| PUB-02 | Crash após envio, antes da confirmação local | Journal recuperável; mesmo ID |
| PUB-03 | Restart e retry | Mesma identidade persistida |
| PUB-04 | Fallback paralelo | Mesma política idempotente |
| PUB-05 | Owner falha ambiguamente | Sem trocar para primary e duplicar |
| UP-01 | Arquivo muda após checkpoint | Checkpoint rejeitado |
| UP-02 | Arquivo muda entre fingerprint/leitura | Handle aberto respeitado |
| NET-01 | Internet cai durante partes | Pausa/backoff; fila não prossegue cegamente |
| NET-02 | Conexão retorna | Checkpoint validado antes de retomar |
| REC-01 | Journal/checkpoint corrompido | Sem confiar no estado nem reenviar |
| SEC-01 | Logs/persistência | Sem sessão, token ou chave em claro |

## Riscos e decisões abertas
1. GramJS `sendFile` não expõe `randomId`, mas o pacote exporta `_fileToMedia`; `Api.messages.SendMedia` aceita `randomId` explícito como big-integer e `client.invoke` permite controlar a publicação. Validado por inspeção local e construção TL (sem RPC real). F2 pode usar adaptador explícito sem reimplementar upload de bytes.
2. Provar deduplicação Telegram por `randomId`; sem prova, usar `unknown` e bloquear retry. O `operationId` deve nascer e persistir no chamador: PUT pode compor `fileId + partIndex`; backup de índice deve usar a revisão. ID gerado apenas dentro de `uploadFile` não é recuperável após crash.
3. Vincular identidade à conta/sessão e peer; troca de owner não cria operação nova.
4. Teste real depende de sessão isolada e canal de teste; nunca pedir segredos no chat.
5. CFAPI E2E pode afetar SyncRoot/perfil Windows; executar só com isolamento.
6. Auditoria dev/build separada da runtime e compatível com Node 22/24.

## Registro de execução

| Fase | Estado | Evidência |
|---|---|---|
| F0 — Baseline | Completed | `npm run check` PASS; `npm test` PASS em repetição integral: 1.812 PASS / 0 FAIL / 3 SKIP (93,2s). Primeira execução terminou exit=1 sem falha persistente reproduzida; repetição completa passou. QA estático: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames Stitch). Auditoria runtime: 0 vulnerabilidades; auditoria completa: 23 moderate / 2 high (npm/tar). `_sendMedia` e dois caminhos `sendFile` mapeados; GramJS `sendFile` não expõe `randomId`. |
| F1 — Journal/identidade | Partial | Checkpoint atômico salvo antes do primeiro `SendMedia`; `randomId` derivado de `fileId + partIndex`, reutilizado após falha ambígua/restart; cancelamento ambíguo preserva checkpoint. Checkpoint corrompido falha fechado (`ECHECKPOINTCORRUPT`); checkpoint legado incompleto sem identidade bloqueia retry (`ELEGACY_PUBLICATION_UNKNOWN`). Backup de índice deriva ID de peer + mensagem anterior + nome/caption + SHA-256 do payload. Estados explícitos/reconciliação ainda pendentes. |
| F2 — Publicação idempotente | Implemented-not-validated | Adaptador `_fileToMedia → Api.messages.SendMedia(randomId)` integrado em primary/bots; fallback usa `_sendMedia`; erros após invoke marcados ambíguos. Testes locais `send-media-random-id` (5/5, InputFile/InputFileBig/CustomFile), `put-publication-intent` (2/2, owner persistido e legado bloqueado), `index-backup-publication-id` (2/2, primary fixo), `p0-send-media-transient-error-text` (6/6), `p0-upload-ambiguous-owner` (2/2), `bot-pool-preferred-owner` (3/3). Falta concorrência de mesma operação e confirmar deduplicação remota em Telegram real. |
| F3 — Recuperação/conectividade | Partial | Checkpoint persistido antes da publicação, mesma identidade em retry/restart simulado, validação de partes remotas e cancelamento rechecado após `channelFor`/preparação. Monitor geral de conectividade permanece isolado no worktree `network-connectivity-resilience`. |
| F4 — Integração | Partial | 1.829 testes PASS / 0 FAIL / 3 SKIP (99,1s); `send-media-random-id` cobre InputFile/InputFileBig/CustomFile; crash/restart, owner fixo e falha ambígua simulados. Falta concorrência real de duas tentativas e teste com Telegram real isolado. |
| F5 — CFAPI/QA | Partial | `npm --workspace=apps/desktop run qa`: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames Stitch). E2E CFAPI continua SKIP por exigir `TELEVAULT_CFAPI_E2E=1` e SyncRoot Windows isolado. |
| F6 — Segurança/release | Partial | `npm run pack` PASS em segunda execução; primeira execução teve ENOENT transitório ao renomear `electron.exe`, a repetição empacotou `TeleVault.exe` e aplicou Fuses. Auditoria completa baseline: 23 moderate / 2 high em dependências dev/build; runtime 0. |
| F7 — Revisão/entrega | Partial | Commits `febb887`, `e31ec65`, `a493263`; branch `fix/test-suite-concurrency-default`, árvore limpa. `npm run check`, `npm run compile`, `npm test` (1.829/0/3; 99,1s), QA (17/0/1 N/A), `npm audit --omit=dev` (0 vulnerabilidades), `npm run pack` e `git diff --check` aprovados. Sem push/merge; validação remota Telegram/CFAPI continua fora do aceite desta rodada. |

Estados permitidos: Completed, Partial, Blocked, Implemented-not-validated, Planned.

**Próxima etapa:** testar concorrência de duas tentativas da mesma operação, executar validação remota em sessão/canal Telegram isolado (sem credenciais no chat) e completar F1 com estados `unknown/confirmed/committed` e reconciliação.
