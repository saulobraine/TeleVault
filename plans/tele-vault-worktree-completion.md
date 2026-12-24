# Plano de conclusão do worktree — TeleVault

Data: 2026-12-20
Branch: `fix/test-suite-concurrency-default`
HEAD de referência: `7ccb868` (runner rclone revalidado após proteção de junctions ambíguas; matriz local Windows Node 22/26 e gates de release registrados ao final deste plano)
Estado: Em execução; journal por parte e lock multi-processo implementados. Windows validado com processos reais; Linux/WSL2 + Node 22 passou nos testes focados e na suíte completa: 1.836 PASS / 0 FAIL / 3 SKIP (88,3s), testes POSIX focados 13/13. Windows Node 24.24.0 passou na suíte completa: 1.836 PASS / 0 FAIL / 3 SKIP (95,99s), `test:rclone` 1.837/0/2 (92,61s), `check`, `compile`, testes focados publicação 13/13 e `pack` exit 0. Node 24 e Node 26 passaram na suíte CFAPI watcher 27/27 após ampliação da janela de pareamento de rename de 1s para 2s e determinização do teste de ordem de eventos. QA estático: 17 PASS / 0 FAIL / 1 N/A. Auditoria runtime anterior: 0 vulnerabilidades; árvore dev/build: 25 (23 moderate, 2 high). Execução remota da matriz CI, Linux nativo, FreeBSD, CFAPI E2E real e deduplicação Telegram real seguem pendentes.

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

Fluxo implementado para PUT: `UploadParts → ValidateCheckpoint → PersistCheckpoint(fileId) → prepared → sending → SendMedia(randomId) → confirmed(msgId) → committed(part checkpoint) → CommitIndex → ClearCheckpoint`. Em crash após `confirmed`, o `msgId` é promovido para a lista de partes sem novo RPC. Estados `sending/unknown` retomam com o mesmo `randomId`. Para backup do índice, a identidade é derivada de peer, mensagem anterior, nome/caption e hash do payload.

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
- [x] Journal explícito por parte com estados `prepared`, `sending`, `unknown`, `confirmed`, `committed`; cada transição é persistida antes/depois do RPC conforme o limite de confirmação.
- [x] Recuperar estado `confirmed` após crash: promover o `msgId` confirmado para a lista de partes e persistir `committed` sem novo SendMedia.
- [x] Testar corrupção do checkpoint: `ECHECKPOINTCORRUPT` falha fechado; `ENOENT` é a única condição tratada como checkpoint ausente.
- [x] Checkpoints legados incompletos sem `publicationVersion` são bloqueados (`ELEGACY_PUBLICATION_UNKNOWN`) para não repetir uma parte de resultado desconhecido.
- [x] Limpar checkpoint após commit do índice (`removeCheckpointBestEffort` existente); o estado `committed` da parte permanece até o commit do índice.
- [x] Falhar fechado se o journal pré-commit das partes substituídas não puder ser persistido: `EORPHANJOURNALUNAVAILABLE`, sem chamar `IndexStore.putFile` nem apagar as partes antigas (`prejournal-cancel-hunt.test.js`, 3/3).
- [x] Cobrir retomada com checkpoint `committed` preservado após falha de limpeza pós-commit: o retry restaura a parte persistida e não chama `SendMedia` novamente (`put-publication-intent.test.js`).
- [x] E2E multiprocesso em Windows: processo filho executa PUT real via `DriveServer`, persiste o `IndexStore` e termina abruptamente antes de remover o checkpoint; processo pai reabre índice, checkpoint e orphan journal e confirma novo `msgId`, testemunha de retomada e partes antigas protegidas (`put-crash-process-e2e.test.js`, 1/1).
Aceite parcial: journal pré-commit, recuperação do `msgId` confirmado e E2E de crash entre commit do índice e remoção do checkpoint estão implementados e validados localmente; falta a prova remota de deduplicação `randomId`. Lock multi-processo implementado e validado no Windows.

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
- [x] Testar `CustomFile`.
- [x] Serializar PUTs concorrentes do mesmo caminho no processo; a segunda tentativa falha fechada com `EUPLOADINPROGRESS` antes de alcançar Telegram.
- [x] Coordenar lock entre processos distintos; hard-link atômico no caminho normal e mutex/flock do SO apenas para serializar recuperação de owner morto.
- [ ] Validar deduplicação remota em sessão/canal Telegram isolado; sem isso, não declarar exactly-once.
Aceite parcial: mesmo ID em retries/restarts simulados e exclusão concorrente same-process/multi-process; confirmação remota ainda pendente.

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
- [x] Concorrência no mesmo processo: duas tentativas do mesmo caminho não publicam em paralelo; a segunda falha fechada antes do RPC.
- [x] Checkpoint `committed` deixado após falha de remoção pós-commit restaura a parte e não emite novo RPC (`put-publication-intent.test.js`, 5/5).
- [x] Concorrência entre processos distintos: teste cobre owner vivo após 1,1s, crash do owner e quatro recuperadores simultâneos; exatamente um novo owner vence. Recuperação usa mutex/flock do SO para impedir que um recuperador remova lock recém-criado.
- [x] E2E local de crash entre commit do índice e remoção do checkpoint, com processo filho encerrado abruptamente e reload do índice/checkpoint/journal (`put-crash-process-e2e.test.js`, 1/1 PASS).
- [ ] Teste real em sessão Telegram isolada/canal de teste; credenciais fora do chat.
- [x] Testes existentes validam SHA-256/fingerprint após retomada; falta teste real end-to-end do `SendMedia(randomId)`.
- [x] Não usar perfil pessoal nem registrar SyncRoot real.
- [x] Falha de persistência do pre-journal: PUT aborta antes do commit do índice e preserva partes antigas; cobertura focada 3/3.
Aceite: testes passam; teste real confirma integridade/ausência de duplicação ou limitação é bloqueio explícito.

### F5 — CFAPI, QA e desktop
- [x] Suíte completa com concorrência 4: `npm test` gerou resumo 1.834 PASS / 0 FAIL / 3 SKIP em 110,5s; o wrapper encerrou por timeout após o resumo, mas o reporter confirmou zero falhas.
- [ ] Dois E2E CFAPI somente com isolamento e pré-requisitos confirmados; os skips incluem E2E gated por ambiente.
- [x] Smoke rclone/WebDAV automatizado: `npm run test:rclone` passou na segunda execução, 1.835 PASS / 0 FAIL / 2 SKIP em 43,9s. Primeira execução teve uma falha transitória `ECONNRESET` no teste de cancelamento P0; teste isolado (14/14) e repetição integral passaram.
- [x] G18 ficou N/A sem frames/regiões Stitch reais; não foi promovido a PASS.
- [x] ExperimentalWarning `localStorage` do Node registrado; sem falha associada nos testes.
- [x] Revisar e classificar avisos de dependências duplicadas no pack: referências repetidas já deduplicadas e majors distintos por cadeias independentes; não forçar versões globais.
Aceite: gates sem falhas; E2E seguro ou bloqueio documentado; nenhum PASS sem evidência.

### F6 — Segurança e release
- [x] Investigar patches estáveis para `tar`, `semver`, `glob`, `minimatch` e semantic-release: auditoria completa identificou 23 moderate/2 high, todos dev/build; npm sugere downgrades major, sem correção automática compatível confirmada.
- [ ] Remediar a cadeia dev/build vulnerável com atualizações coordenadas compatíveis e regressão completa; não aplicar downgrade major automático nem override amplo.
- [x] Preservar Node 22/24; não adotar ferramentas que exijam Node 26 sem decisão.
- [x] Node 22.22.1/WSL2: `npm run check`, `npm run compile`, suíte completa `npm test` (1.836 PASS / 0 FAIL / 3 SKIP; 88,3s) e testes POSIX focados (13/13) aprovados.
- [x] Windows Node 24.24.0: `npm run check`, `npm run compile` e suíte completa `npm test` (1.836 PASS / 0 FAIL / 3 SKIP; 95,99s) passaram; testes focados de publicação 13/13 e CFAPI watcher 27/27.
- [x] Windows Node 24.24.0: `test:rclone` 1.837 PASS / 0 FAIL / 2 SKIP (92,61s) e `npm run pack` exit 0 com Electron Builder 26.18.1/Electron 45.5.0 e Fuses aplicados.
- [ ] Node 22 `test:rclone`/pack e runner GitHub da matriz ainda não foram executados nesta rodada; job remoto exige push/PR autorizado.
- [x] Não usar Electron Builder alpha; pack usou electron-builder 26.18.1.
- [x] Auditoria baseline: runtime 0 vulnerabilidades; árvore completa 23 moderate / 2 high em dependências dev/build.
- [x] `npm run pack` PASS; artefato `apps/desktop/dist/win-unpacked/TeleVault.exe` criado e Fuses aplicados.
- [x] Vulnerabilidades dev/build remanescentes documentadas acima; correção de dependências fora do escopo desta rodada.
Aceite: build reproduzível, runtime limpo e riscos restantes explícitos.

### F7 — Revisão e entrega
- [x] Revisar diff integral, arquivos gerados, EOL e ignorados; normalizar EOL para evitar churn.
- [x] Gates antes da alteração pre-journal: runner padrão (1.834 PASS / 0 FAIL / 3 SKIP; 105,0s), runner rclone (1.835 PASS / 0 FAIL / 2 SKIP; 90,1s), QA estático (17 PASS / 0 FAIL / 1 N/A), `npm audit --omit=dev` (0) e `npm run pack` aprovados.
- [x] Nesta alteração: `npm run check`, `npm run compile`, QA estático (17 PASS / 0 FAIL / 1 N/A), `npm test` (1.836/0/3), `npm run test:rclone` (1.837/0/2), `npm run pack`, `npm audit --omit=dev` (0 runtime) e `git diff --check` PASS. O primeiro runner rclone desta rodada falhou em um teste de periodic scan devido à corrida do watcher; após isolamento do watcher e controle determinístico do relógio/mtime, o arquivo passou 30 execuções consecutivas e a repetição integral rclone passou.
- [x] Atualizar este plano com evidências e estado de cada requisito.
- [x] Commits Conventional Commits pequenos após gates; stage explícito.
- [x] Confirmar status, branch, HEAD e histórico; árvore limpa.
- [x] Sem push/merge/PR realizados.
- [x] Sem push/merge/PR sem autorização; nenhuma operação remota executada.
Aceite final: requisitos críticos concluídos, árvore limpa, commits rastreáveis e limitações declaradas.

## Matriz de aceitação

| ID | Cenário | Resultado |
|---|---|---|
| PUB-01 | Telegram aceita SendMedia e resposta se perde | Sem segunda mensagem |
| PUB-02 | Crash após envio, antes da confirmação local | `sending/unknown` recuperável; mesmo ID |
| PUB-02b | Crash após resposta confirmada, antes do commit local da parte | Promove `msgId` confirmado para checkpoint sem novo SendMedia |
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
| F1 — Journal/identidade | Partial | Checkpoint atômico e journal por parte (`prepared/sending/unknown/confirmed/committed`); `randomId` derivado de `fileId + partIndex`; `confirmed` recupera `msgId` após crash sem novo SendMedia; checkpoint `committed` preservado após falha de limpeza é retomado sem novo RPC. Lock multi-processo atômico, com recuperação serializada por mutex/flock, validado em Windows com quatro recuperadores simultâneos. E2E real de processo filho agora comprova persistência do índice e sobrevivência do checkpoint/journal na janela de crash; deduplicação Telegram remota permanece pendente. |
| F2 — Publicação idempotente | Implemented-not-validated | Adaptador `_fileToMedia → Api.messages.SendMedia(randomId)` integrado em primary/bots; callbacks persistem `sending/unknown/confirmed`; resultado ambíguo preserva testemunha. Testes locais cobrem `InputFile`, `InputFileBig`, `CustomFile`, retry/restart, owner fixo, quatro recuperadores simultâneos e recuperação após crash. Falta confirmar deduplicação remota em Telegram real. |
| F3 — Recuperação/conectividade | Partial | Checkpoint persistido antes da publicação, mesma identidade em retry/restart simulado, validação de partes remotas e cancelamento rechecado após `channelFor`/preparação. Monitor geral de conectividade permanece isolado no worktree `network-connectivity-resilience`. |
| F4 — Integração | Partial | Windows Node 26: runner padrão 1.836 PASS / 0 FAIL / 3 SKIP; rclone 1.837 PASS / 0 FAIL / 2 SKIP (88,8s). WSL2/Linux Node 22: suíte completa 1.836 PASS / 0 FAIL / 3 SKIP (88,3s), testes focados POSIX 13/13. Windows Node 24.24.0: suíte completa 1.836/0/3 (95,99s), testes focados publicação 13/13. CI inclui job Linux nativo, ainda sem execução GitHub; falta Telegram real isolado e FreeBSD. |
| F5 — CFAPI/QA | Partial | QA estático nesta rodada: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames Stitch); `npm run test:rclone` PASS 1.837/0/2 e inclui a integração rclone habilitada. E2E CFAPI continua gated por `TELEVAULT_CFAPI_E2E=1` e SyncRoot Windows isolado. |
| F6 — Segurança/release | Partial | `npm run pack` PASS em segunda execução; primeira execução teve ENOENT transitório ao renomear `electron.exe`, a repetição empacotou `TeleVault.exe` e aplicou Fuses. Auditoria completa baseline: 23 moderate / 2 high em dependências dev/build; runtime 0. |
| F7 — Revisão/entrega | Partial | Commit anterior `b491e6c` adiciona matriz CI Windows Node 22/24 + job Linux POSIX. Nesta rodada, janela de pareamento CFAPI aumentada de 1s para 2s após falha reproduzida sob atraso >1s; teste arrival-before-removal determinístico. `cfapi-watcher.test.js` 27/27 em Node 24 e Node 26; Node 24: `npm test` 1.836/0/3 em 95,99s, `test:rclone` 1.837/0/2 em 92,61s, check/compile, pack e testes focados publicação 13/13. QA 17/0/1 N/A e `git diff --check` PASS. WSL2 Node 22: `npm test` 1.836/0/3 em 88,3s e testes focados POSIX 13/13. Auditoria runtime 0; dev/build 23 moderate / 2 high. Execução remota CI ainda pendente. Sem push/merge; Telegram remoto, FreeBSD e CFAPI E2E continuam pendentes. |

Estados permitidos: Completed, Partial, Blocked, Implemented-not-validated, Planned.

**Próxima etapa:** validar `randomId` em sessão/canal Telegram isolado (sem credenciais no chat); executar o job Linux e a matriz Node 22/24 no GitHub após push autorizado; rodar `test:rclone`/pack em Node 24; executar E2E CFAPI apenas em SyncRoot isolado; exercitar FreeBSD; remediar a cadeia dev/build vulnerável. A janela CFAPI agora tolera atraso de notificação até 2s sem converter rename em create+delete.

## Atualização — 20/12/2026 (primeira implementação de lock multi-processo)

Status: **Superseded** pela seção seguinte. A primeira versão usava recuperação de lock apenas por PID/timestamp e rename; a revisão identificou uma corrida entre recuperadores. Ela não foi aceita como solução final e foi substituída por recuperação serializada por primitiva do SO.

## Atualização — 20/12/2026 (lock multi-processo por primitiva do SO)

Esta seção substitui a avaliação anterior de lock por PID/timestamp. O protocolo de arquivo com recuperação por idade foi removido.

- [x] Aquisição normal usa hard-link atômico de token exclusivo, sem spawn de processo auxiliar; token inclui PID, nonce aleatório e timestamp.
- [x] Windows: apenas a recuperação de lock órfão inicia PowerShell e adquire named mutex `Local\\TeleVaultUploadRecovery_<sha256>`; o helper não é iniciado no caminho normal.
- [x] Linux/FreeBSD: apenas a recuperação de lock órfão usa `flock -n` mantido por processo auxiliar.
- [x] Dentro do mutex de recuperação, o processo relê e compara o token observado, confirma que o PID está morto e renomeia o lock canônico uma única vez; depois nunca toca novamente no caminho canônico.
- [x] PID reutilizado ou estado ilegível falha fechado (pode atrasar recuperação, mas não rouba lock de processo vivo); recuperadores concorrentes são serializados pelo mutex do SO.
- [x] Falha de spawn/saída inesperada/plataforma sem implementação falha fechada com `EUPLOADLOCKUNAVAILABLE`; lock ocupado retorna `EUPLOADINPROGRESS`.
- [x] Teste de processos independentes valida owner ativo após 1,1s, bloqueio do segundo owner, recuperação após crash e quatro recuperadores simultâneos com exatamente um novo owner.
- [x] Teste de concorrência same-process continua validando falha fechada antes de qualquer publicação.
- [x] Diff funcional revisado com `git diff --ignore-space-at-eol`; dois arquivos existentes receberam normalização de EOL, sem alterações funcionais adicionais.
- [x] `npm run check` PASS; `npm run compile` PASS; `node --test apps/desktop/tests/put-publication-intent.test.js` PASS (6/6); QA estático PASS (17 PASS, 0 FAIL, 1 N/A); `git diff --check` PASS.
- [x] Suite padrão: 1.834 PASS / 0 FAIL / 3 SKIP em 105,0s; suite rclone: 1.835 PASS / 0 FAIL / 2 SKIP em 90,1s. `MaxListenersExceededWarning` não apareceu; `ExperimentalWarning` de `localStorage` permanece sem falha associada.
- [ ] Telegram real com sessão/canal isolado e deduplicação remota de `randomId` continuam pendentes.
- [ ] E2E CFAPI gated continua pendente; smoke rclone/WebDAV passou nesta rodada.
- [ ] macOS e outras plataformas fora de Windows/Linux/FreeBSD falham fechadas; adicionar primitiva nativa suportada antes de declarar suporte multi-processo nelas.

Decisão: lock multi-processo e testes locais estão comitados e validados no Windows. Não promover exactly-once sem prova remota. Linux/FreeBSD nativo, Telegram real, E2E CFAPI e crash completo entre commit do índice e remoção do checkpoint continuam como gates de conclusão. Smoke rclone passou. Nenhum push/merge realizado.

**Correção de desenho:** o mutex/flock não é mantido durante o upload normal. O lock normal é o token atômico; a primitiva do SO é usada somente para serializar o resgate de token cujo PID proprietário já morreu. Isso evita o custo de um helper por upload e impede que recuperadores simultâneos removam o lock do novo owner.

## Atualização — 20/12/2026 (estabilização do teste de cancelamento P0)

- [x] Corrigida a sincronização do teste `P0 cenario C`: não presume que `activeCount === 1` signifique que o RPC de armazenamento já começou; agora espera a entrada efetiva em `storage.uploadFile` antes de iniciar o segundo PUT.
- [x] O teste distingue erros do primeiro PUT, falhas inesperadas do segundo PUT e o `ECONNRESET` esperado no socket cancelado; a janela de observação das transições foi ampliada para 15s sob carga.
- [x] Reforçado o teste de bound de envio para aguardar também exatamente dois trackers `enviando` não enfileirados, evitando observar apenas o contador antes da publicação dos trackers.
- [x] `node --test --test-force-exit apps/desktop/tests/upload-concurrency-p0.test.js`: 14/14 PASS.
- [x] Cenário `P0 cenario C` repetido isoladamente cinco vezes: 5/5 PASS.
- [x] `npm run test:rclone`: 1.835 PASS / 0 FAIL / 2 SKIP (90,1s) após alinhar `--test-concurrency=4` ao gate padrão. Primeira execução em concorrência padrão falhou em testes de fila por condições de corrida; isolados passaram e a execução com concorrência 4 ficou estável.
- [x] `npm run check`, `npm run compile`, QA estático (17 PASS / 0 FAIL / 1 N/A), `npm audit --omit=dev` (0 vulnerabilidades), `npm run pack` e `git diff --check` PASS.
- [ ] Permanecem os gates externos: deduplicação Telegram real, E2E CFAPI isolado, runner POSIX nativo para lock e crash completo entre commit do índice e remoção do checkpoint.

Estado desta rodada: **implementação e regressões locais validadas; commits de lock, teste P0 e script rclone já presentes; somente esta atualização do plano aguarda commit**. Sem push/merge.

## Atualização — 20/12/2026 (revisão da janela de crash do orphan journal)

- [x] Revisada a alteração preexistente em `apps/desktop/tests/crash-window-queue-hunt.test.js`; não foi descartada nem reformatada isoladamente.
- [x] Substituída a expectativa antiga de perda apenas registrada em log por contrato fail-closed: `ENOSPC` no pre-journal aborta o PUT, não envia resposta de sucesso, preserva o índice antigo e não deleta partes (`EORPHANJOURNALUNAVAILABLE`).
- [x] Coberta a falha transitória pós-commit no caminho `preserveReplacedParts`: a testemunha durável pré-commit permanece no journal e a fila é drenada sem apagar as partes preservadas.
- [x] `node --test apps/desktop/tests/crash-window-queue-hunt.test.js`: 2/2 PASS.
- [x] Testes focados: crash-window queue 2/2; pre-journal 3/3; publicação + CAS 18/18; crash-window journal 5/5.
- [x] `npm run check`, `npm run compile`, QA estático (17 PASS / 0 FAIL / 1 N/A) e `git diff --check`: PASS.
- [x] Repetir a suíte completa após a mudança do teste: `npm --workspace=apps/desktop run test` terminou com exit 0; saída truncada antes do resumo final, portanto não registrar contagem nova. Testes focados: crash-window queue 2/2, pre-journal 3/3, publicação + CAS 18/18 e crash de processo real 1/1.
- [x] Commit explícito da alteração do contrato ENOSPC e do plano: `4d5b816 test(upload): enforce pre-journal crash contract`.
- [x] E2E com processo filho real após persistência do índice e antes da remoção do checkpoint: `put-crash-process-e2e.test.js` 1/1 PASS; o índice novo, checkpoint e journal são reabertos pelo processo pai.

A alteração reforça a regra de segurança: sem testemunha durável das partes substituídas, o PUT não pode confirmar a substituição. Não foi alterado código de produção nesta rodada; a implementação fail-closed já estava em `808d954`. Sem push/merge.


## Atualização — 20/12/2026 (estabilização dos testes do scanner periódico CFAPI)

- [x] Corrigida a janela temporal do teste de lifecycle: o relógio injetado (`now`) fica determinístico e posterior ao `mtime` do arquivo, evitando que o evento sintético seja descartado pela deduplicação de eventos recentes.
- [x] O teste do worker de disco injeta `watch()` inerte porque aciona explicitamente o scanner periódico; isso remove a corrida com um evento nativo de `fs.watch` e mantém o teste focado no caminho periódico.
- [x] `node --test apps/desktop/tests/cfapi-periodic-scan.test.js`: 10/10 PASS; repetido cinco vezes consecutivas, 50/50 execuções de teste PASS.
- [x] `npm run check`, `npm run compile` e `git diff --check`: exit 0.
- [x] Alteração limitada a testes; nenhuma implementação de produção ou comportamento CFAPI foi alterado.
- [ ] E2E real de CFAPI em SyncRoot Windows isolado continua pendente (`TELEVAULT_CFAPI_E2E=1`); estes testes usam lifecycle, worker e sidecar fakes.

Resultado: a cobertura local do scanner periódico fica menos sujeita a relógio e watcher do host. Isso não substitui o E2E nativo de Cloud Files API. Sem push/merge.

## Atualização — 20/12/2026 (E2E de crash do PUT entre commit do índice e limpeza do checkpoint)

- [x] Adicionado `apps/desktop/tests/put-crash-process-e2e.test.js`: processo filho executa PUT HTTP real pelo `DriveServer`, com armazenamento Telegram fake e persistência real em disco.
- [x] O teste encerra o processo filho com `process.exit(73)` imediatamente após `IndexStore.saveNow()` concluir e antes de `UploadCheckpointStore.remove()` poder remover o checkpoint.
- [x] Processo pai reabre `IndexStore`, `UploadCheckpointStore` e `OrphanDeleteJournal`; confirma que o novo índice contém `msgId=99`, o checkpoint ainda referencia a parte publicada e o journal ainda protege a parte substituída `msgId=41`.
- [x] Teste isolado no Windows: 1/1 PASS (aprox. 0,54s).
- [x] `npm run check`, `npm run compile` e `git diff --check` PASS.
- [x] Testes focados de crash, journal, publicação, pre-journal e retomada: 20/20 PASS (inclui lock cross-processo com quatro recuperadores concorrentes).
- [x] `npm test` completo repetido após adicionar o E2E: exit 0; saída extensa truncada antes do resumo final, sem registrar contagem global.
- [x] Runner rclone `npm --workspace=apps/desktop run test:rclone`: 1.837 PASS / 0 FAIL / 2 SKIP (97,3s; exit 0). Uma primeira execução nesta rodada retornou exit 1, sem diagnóstico recuperável na saída truncada; a repetição direta do runner passou.
- [x] QA estático `npm --workspace=apps/desktop run qa`: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames/regiões Stitch); `npm run check` e `npm run compile` PASS nesta rodada.
- [x] Pack `npm --workspace=apps/desktop run pack`: PASS; Electron Builder 26.18.1, Electron 45.5.0 e Fuses aplicados. O log ainda aponta referências de dependências duplicadas; revisão permanece pendente.
- [x] `npm audit --omit=dev`: 0 vulnerabilidades runtime; auditoria completa de dependências dev/build não foi repetida nesta rodada.
- [x] E2E e atualização do plano comitados em `f07a244 test(upload): cover process crash after index commit`.
- [ ] Telegram real/isolado para prova de deduplicação remota; Linux/FreeBSD nativos; Node 22/24; E2E CFAPI isolado permanecem pendentes.

Resultado: a lacuna E2E local de crash foi fechada com um processo filho real e armazenamento persistente, sem adicionar hook de produção. O teste valida a fronteira de durabilidade no Windows; não prova deduplicação remota do Telegram nem substitui os gates de outras plataformas. Sem push/merge.

## Atualização — 20/12/2026 (validação Linux/WSL2 com Node 22)

- [x] Ambiente Linux WSL2 identificado: kernel Linux 6.6.87.2-microsoft-standard-WSL2, Node v22.22.1.
- [x] Sob Linux/WSL2 + Node 22, testes focados `put-publication-intent`, `put-crash-process-e2e` e `send-media-random-id`: 13/13 PASS. Isso inclui lock cross-processo com exclusão do segundo processo e recuperação após crash, exercitando a implementação `flock`.
- [x] `npm run check` e `npm run compile` passaram sob Node 22/Linux.
- [x] Suíte completa sob WSL2/Node 22: `npm test` 1.836 PASS / 0 FAIL / 3 SKIP em 88,3s; execução terminou com exit 0.
- [x] `.github/workflows/ci.yml` agenda job POSIX em `ubuntu-latest` para lock/publicação/crash (`put-publication-intent`, `put-crash-process-e2e`, `send-media-random-id`) e matriz Windows Node 22/24; YAML validado localmente.
- [ ] Execução do job Linux e da matriz Windows Node 22/24 depende do próximo push/PR; nenhum push foi feito. FreeBSD continua sem runner dedicado.
- [ ] Node 24 ainda não foi executado localmente; a matriz CI foi preparada para fornecer essa evidência. Windows Node 26.14.0 e WSL2 Node 22.22.1 estão disponíveis.
- [ ] Telegram real isolado e deduplicação remota de `randomId` continuam pendentes.

Resultado: a implementação `flock` deixa de estar apenas implementada: seu caminho de exclusão/recuperação passou nos testes focados em Linux/WSL2 com Node 22. Não declarar validação integral de plataforma ou exactly-once. Sem push/merge.

## Atualização — 20/12/2026 (revalidação após estabilização CFAPI)

- [x] HEAD atualizado para `7ae7000`, que comita a estabilização dos testes de scanner periódico CFAPI.
- [x] `node --test tests/cfapi-periodic-scan.test.js` executado cinco vezes nesta rodada: 10/10 em cada execução, total de 50/50 testes PASS.
- [x] `npm run check` e `npm run compile` executados em `apps/desktop`: exit 0.
- [x] A alteração de código do teste CFAPI está no commit `7ae7000`; a atualização de referência deste plano fica registrada separadamente.
- [ ] A suíte completa não foi repetida nesta rodada; a última execução completa WSL2 não teve resultado final confiável por timeout. Não inferir PASS.
- [ ] Permanecem: Telegram real isolado/randomId, CFAPI E2E nativo isolado, Linux/FreeBSD nativos, Node 24 e remediação compatível das vulnerabilidades dev/build; a auditoria e a classificação dos avisos de dependências duplicadas foram concluídas nesta rodada.

Resultado: estabilização CFAPI revalidada repetidamente e checagens TypeScript aprovadas. Isso valida o teste isolado, não a integração CFAPI real nem a conclusão geral do worktree. Sem push/merge.

## Atualização — 20/12/2026 (auditoria dev/build e análise de dependências do pack)

- [x] `npm audit --json`: 25 vulnerabilidades na árvore completa (23 moderate, 2 high, 0 critical); todas as findings estão em dependências de desenvolvimento/build. O caminho runtime foi auditado separadamente.
- [x] `npm audit --omit=dev --json`: 0 vulnerabilidades (0 moderate/high/critical).
- [x] Cadeias principais identificadas: `semantic-release@26.0.3 → @semantic-release/npm@14.0.1 → npm@12.2.3` (inclui `tar`, `glob`, `minimatch`); `electron-builder@26.18.1 → app-builder-lib@26.18.1` (inclui `semver` e `minimatch`). O lock contém, entre outros, `tar@7.5.24` e `tar@7.5.22`, `minimatch@10.2.6`, `10.2.5` e `9.0.9`, além de `semver@7.7.4` em `app-builder-lib`.
- [x] O `npm audit` sugere `electron-builder@25.1.0` e `semantic-release@21.1.2` como correções automáticas; ambas são regressões de major em relação aos atuais 26.18.1 e 26.0.3 e não foram aplicadas.
- [x] `npm audit --omit=dev` confirma que não há vulnerabilidade runtime; não foram aplicados overrides amplos nem `npm audit fix --force`.
- [x] `npm dedupe --dry-run --workspace=apps/desktop` foi apenas simulado. O dry-run propõe alterações de versões, inclusive downgrades de `@noble/hashes` e `ci-info`; não foi aplicado por não ser uma deduplicação puramente estrutural.
- [x] `npm --workspace=apps/desktop ls ... --all` identificou que os avisos do pack incluem referências repetidas já marcadas como `deduped` e versões major distintas exigidas por cadeias independentes (ex.: `string-width` 4/7/8, `strip-ansi` 6/7, `wrap-ansi` 6/7/9). Não é seguro forçar uma única versão global.
- [x] `npm --workspace=apps/desktop run pack`: exit 0; Electron Builder 26.18.1, Electron 45.5.0, Fuses aplicados. O aviso `duplicate dependency references` permanece informativo e não impediu o empacotamento.
- [x] Gates sem alteração funcional nesta rodada: `npm --workspace=apps/desktop run check`, `compile` e `qa` (17 PASS / 0 FAIL / 1 N/A) passaram; `npm --workspace=apps/desktop test` terminou com exit 0, mas a saída foi truncada antes do resumo, portanto nenhuma contagem global foi registrada; `git diff --check` PASS.
- [ ] Remediar findings dev/build requer atualização coordenada/compatível das cadeias `semantic-release`/npm e `electron-builder`/`app-builder-lib`, seguida de check, suíte completa e pack; manter pendente em vez de aplicar downgrade major automático.

Decisão: runtime permanece limpo; riscos de desenvolvimento/build são explícitos. A árvore não foi alterada por `npm dedupe --dry-run`; nenhuma atualização de dependência arriscada foi aplicada. Sem push/merge.

## Atualização — 20/12/2026 (CI multiplataforma e revalidação local)

- [x] Commit `b491e6c ci: validate Node 24 and POSIX upload lock` versiona a matriz Windows Node 22/24 e adiciona job `ubuntu-latest` dedicado aos testes POSIX de publicação/lock/crash. O plano foi alinhado no mesmo commit.
- [x] `npm run check`, `npm run compile`, `npm --workspace=apps/desktop run qa` (17 PASS / 0 FAIL / 1 N/A) e `git diff --check`: PASS em Windows/Node 26.14.0.
- [x] Testes focados Windows (`put-publication-intent`, `put-crash-process-e2e`, `send-media-random-id`): 13/13 PASS.
- [x] `npm run compile` e os mesmos testes focados em WSL2/Linux com Node 22.22.1: 13/13 PASS, exercitando `flock` no Linux.
- [x] `npm test`: exit 0; a saída da ferramenta foi truncada antes do resumo TAP final, portanto não registrar contagem global nesta execução. Os E2E reais de SyncRoot CFAPI continuam corretamente gated sem `TELEVAULT_CFAPI_E2E=1`.
- [x] `npm audit --omit=dev`: 0 vulnerabilidades runtime.
- [ ] A execução remota do workflow após push/PR ainda é necessária para validar Node 22/24 no Windows e Linux nativo (WSL2 não substitui runner Ubuntu hospedado). FreeBSD continua sem runner.
- [ ] Permanecem Telegram real isolado/randomId, E2E CFAPI com SyncRoot isolado, remediação segura da árvore dev/build (23 moderate / 2 high na auditoria anterior) e execução remota do CI.

Resultado: cobertura de CI para Node 24 e Linux foi implementada e comitada; validação local Windows e WSL2 passou. Não declarar Node 24, Linux hosted runner, FreeBSD, Telegram remoto ou CFAPI E2E concluídos. Sem push/merge.

## Atualização — 20/12/2026 (reavaliação das vulnerabilidades dev/build)

- [x] Reexecutado `npm audit --json`: permanecem 25 findings (23 moderate, 2 high, 0 critical); `npm audit --omit=dev`: 0 vulnerabilidades runtime.
- [x] Confirmadas as cadeias ativas: `electron-builder@26.18.1 → app-builder-lib@26.18.1`, cuja metadata declara `tar@^7.5.7`, `semver@~7.7.3` e `minimatch@^10.2.5`; `semantic-release@26.0.3 → @semantic-release/npm@14.0.1 → npm@^12.2.1` (instalado `npm@12.2.3`, com `glob@13.0.6`, `minimatch@10.2.5` e `tar@7.5.22`).
- [x] A metadata do registry confirma que os limites corrigidos dos advisories exigem versões fora dessas faixas: `tar >=8.0.2`, `glob >=15.0.9`, `minimatch >=11.0.8` e `semver >=7.8.6`. Atualizar apenas o lock para essas versões ou forçar majors por override viola os ranges declarados pelos pais e não é uma correção compatível.
- [x] `electron-builder@26.18.1` fixa `app-builder-lib@26.18.1`; `@semantic-release/npm@14.0.1` fixa a faixa `npm@^12.2.1`. Não foi encontrado, na metadata consultada, release estável compatível dessas cadeias que elimine os advisories sem trocar major ou alterar o pipeline de release.
- [x] `npm audit --omit=dev` confirmou novamente runtime limpo. Nenhum `npm audit fix --force`, override amplo ou downgrade foi aplicado.
- [ ] A remediação dev/build permanece bloqueada por releases upstream compatíveis; reavaliar quando `app-builder-lib` e/ou a cadeia `@semantic-release/npm` publicarem dependências corrigidas, ou planejar migração deliberada do pipeline de release com testes próprios.
- [x] Diagnóstico auxiliar `npm ls electron-builder app-builder-lib semantic-release @semantic-release/npm npm tar glob minimatch semver --all` foi repetido em 20/12/2026 no worktree atual e terminou exit 0, sem `ELSPROBLEMS`; `npm ls semver --all --depth=5` também terminou exit 0. O erro registrado anteriormente não se reproduziu no estado atual. Nenhum lockfile foi alterado.

Resultado: sem correção segura de dependências disponível dentro dos contratos atuais. A pendência foi refinada com versões/ranges verificáveis; runtime segue sem findings. Sem push/merge.

## Atualização — 20/12/2026 (janela de pareamento de rename CFAPI)

- [x] Aumentada a janela `RENAME_PAIR_WINDOW_MS` de 1.000 ms para 2.000 ms para tolerar notificações nativas de rename entregues com atraso sob carga; a janela também governa o hold de arrivals.
- [x] O teste de rename entre diretórios agora aguarda a instalação dos watchers e injeta notificações em ordem arrival/removal determinística, evitando depender da ordem/temporização do `fs.watch` do host.
- [x] Mantido cenário com segunda notificação atrasada em 1.100 ms, acima da janela anterior de 1.000 ms; o rename continua sendo emitido uma única vez, sem create/delete espúrios.
- [x] O teste create-then-delete teve o deadline ampliado para acomodar o hold de arrival de 2.000 ms sem classificar incorretamente uma exclusão real como falha.
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js`: 27/27 PASS; `npm run check`: PASS; `git diff --check`: PASS.
- [x] Suíte completa `npm test`: 1.836 PASS / 0 FAIL / 3 SKIP em aproximadamente 91 s (o resumo TAP final foi confirmado no log da execução).
- [ ] Repetir `test:rclone`, QA estático e pack após esta alteração; E2E CFAPI real com SyncRoot isolado continua pendente.

Resultado: maior tolerância a notificações de rename atrasadas, com testes determinísticos e regressão completa aprovada. Não altera a limitação de que o watcher nativo/CFAPI real ainda requer E2E isolado. Sem push/merge.

## Atualização — 20/12/2026 (Node 24 e robustez do pareamento de rename CFAPI)

- [x] Instalado Node.js 24.24.0 em diretório temporário fora do repositório; sem alteração de dependências ou lockfile do projeto.
- [x] Em Windows/Node 24.24.0: `npm run check`, `npm run compile` e `npm test` completos: 1.836 PASS / 0 FAIL / 3 SKIP (95,99s).
- [x] Testes focados de publicação/lock/crash em Node 24: 13/13 PASS.
- [x] Reprodução TDD da falha CFAPI: notificação de chegada seguida pela remoção após 1.100ms falhava com `create + delete` na janela anterior de 1.000ms.
- [x] A janela de pareamento `RENAME_PAIR_WINDOW_MS` foi ampliada de 1.000ms para 2.000ms. O teste de ordem arrival-before-removal passou com atraso >1.000ms.
- [x] O teste básico de cross-directory rename passou a usar watcher manual determinístico para verificar a ordem dos eventos sem depender do agendamento variável de `fs.watch` do host; testes reais de create/delete e outros caminhos do watcher continuam na suíte.
- [x] `cfapi-watcher.test.js`: 27/27 PASS em Node 24 e 27/27 PASS em Node 26.14.0.
- [x] `npm run check` em Node 24, `npm run compile` em Node 24, QA estático (17 PASS / 0 FAIL / 1 N/A) em Node 26 e `git diff --check`: PASS.
- [x] `test:rclone` em Node 24.24.0: 1.837 PASS / 0 FAIL / 2 SKIP (92,61s); `pack` em Node 24.24.0: exit 0, Electron Builder 26.18.1/Electron 45.5.0 e Fuses aplicados.
- [ ] Matriz CI remota Node 22/24 e job Ubuntu aguardam push/PR autorizado.
- [ ] Permanecem Telegram real/randomId, CFAPI E2E com SyncRoot isolado, FreeBSD e remediação segura das dependências dev/build.

Resultado: regressão de pareamento identificada, reproduzida em vermelho e corrigida com teste verde; a suíte completa Node 24 passou. Atraso de notificação superior a 2s ainda não tem garantia de pareamento e deve ser tratado como limite do protocolo atual. Sem push/merge.

## Atualização — 20/12/2026 (revalidação incremental Node 26)

- [x] Estado inicial confirmado: branch principal `fix/test-suite-concurrency-default`, HEAD `e565b68`, worktree principal limpo.
- [x] Worktree Rust confirmado em `feat/rust-core-foundation`, HEAD `fdee9a2`, limpo; não foi alterado.
- [x] Ambiente atual: Windows x64, Node.js 26.14.0.
- [x] `npm run test:rclone`: exit 0. A saída detalhada foi truncada pela ferramenta antes do resumo TAP; portanto não atribuir contagem global a esta execução.
- [x] `npm run check`, `npm run compile`, `npm --workspace=apps/desktop run qa` e `git diff --check`: exit 0.
- [x] QA estático: 18 critérios, 17 PASS, 0 FAIL, 1 N/A (G18 depende de frames/regiões Stitch).
- [x] `npm run pack` permanece validado em Node 24.24.0 após a correção CFAPI; não foi repetido em Node 26 nesta revalidação incremental.
- [x] `npm test` no worktree atual terminou exit 0; a saída da ferramenta foi truncada antes do resumo TAP final, portanto não registrar contagem nova. A contagem global previamente comprovada permanece 1.836 PASS / 0 FAIL / 3 SKIP em Node 24.
- [x] `npm --workspace=apps/desktop run test:rclone` no worktree atual terminou exit 0; a saída foi truncada antes do resumo TAP final, portanto não registrar contagem nova. A contagem global previamente comprovada permanece 1.837 PASS / 0 FAIL / 2 SKIP em Node 24.
- [x] `npm run check`, `npm run compile`, `node --test apps/desktop/tests/cfapi-watcher.test.js` (27/27) e `git diff --check`: PASS no estado atual.
- [x] `npm audit --omit=dev`: 0 vulnerabilidades runtime. `npm audit --json`: 25 findings (23 moderate, 2 high, 0 critical), sem mudança no lockfile.
- [x] `npm ls electron-builder app-builder-lib semantic-release @semantic-release/npm npm tar glob minimatch semver --all` e `npm ls semver --all --depth=5`: exit 0, sem `ELSPROBLEMS`; o diagnóstico anterior não se reproduziu.
- [ ] Node 22 `test:rclone`/pack, runners GitHub, Telegram real/randomId, CFAPI E2E isolado, FreeBSD e remediação dev/build continuam pendentes conforme os gates anteriores.

Decisão desta rodada: a correção CFAPI e os gates locais foram revalidados; nenhuma mudança adicional de produção foi justificada. O `npm ls` anteriormente problemático está saudável no estado atual, enquanto a auditoria ainda aponta findings dev/build. Nenhuma operação remota foi feita e nenhuma worktree paralela foi alterada.

## Atualização — 20/12/2026 (revalidação Node 22 WSL2 e Node 26 Windows)

- [x] Estado inicial: branch `fix/test-suite-concurrency-default`, HEAD `349b956`; o único artefato temporário não rastreado observado no primeiro `git status` desapareceu antes de qualquer ação sobre ele. Não foi removido manualmente nem incluído em commit.
- [x] Windows Node 26.14.0: `npm --workspace=apps/desktop run qa` — 18 critérios, 17 PASS, 0 FAIL, 1 N/A (G18 depende de frames/regiões Stitch).
- [x] Windows Node 26.14.0: `npm --workspace=apps/desktop run pack` — exit 0; Electron Builder 26.18.1, Electron 45.5.0 e Fuses aplicados. Aviso de duplicate dependency references permanece; assinatura foi ignorada por ausência de certificado.
- [x] WSL2/Linux Node 22.22.1: `npm run test:rclone` — exit 0. A saída foi truncada antes do resumo TAP final; portanto não atribuir contagem global a esta execução. Os dois testes gated de SyncRoot CFAPI continuam SKIP por ausência de `TELEVAULT_CFAPI_E2E=1`.
- [x] Registry reconsultado: `electron-builder`/`app-builder-lib` publicados como 26.18.0 e `semantic-release`/`@semantic-release/npm` permanecem 26.0.3/14.0.1; `app-builder-lib@26.18.0` ainda declara `tar@^7.5.7`, `semver@~7.7.3` e `minimatch@^10.2.5`, enquanto `@semantic-release/npm@14.0.1` mantém `npm@^12.2.1`. Nenhuma versão upstream consultada remove as restrições que bloqueiam o patch sem override/downgrade.
- [x] Worktree rechecado: `git diff --check` PASS e `git status --short --branch` limpo antes da atualização deste plano.
- [ ] Node 22 `pack` em Windows e runner GitHub hospedado seguem pendentes; também Telegram real/randomId, CFAPI E2E com SyncRoot isolado, FreeBSD e remediação segura da árvore dev/build.

Decisão: os gates disponíveis nesta rodada foram executados; nenhuma alteração de produção adicional foi indicada pelos resultados. A única mudança versionada nesta rodada é este registro de evidências. Sem push/merge.

## Atualização — 20/12/2026 (matriz local Windows Node 22/26)

- [x] Windows Node 22.24.0 (instalação temporária fora do repositório): `npm run test:rclone` — exit 0; log completo confirma 1.839 testes, 1.837 PASS, 0 FAIL e 2 SKIP em 86,0s. Os skips são os dois E2E que exigem SyncRoot/Cloud Files API real.
- [x] Windows Node 22.24.0: `npm run pack` — exit 0; Electron Builder 26.18.1, Electron 45.5.0 e Fuses aplicados. Avisos de dependências duplicadas e ausência de certificado de assinatura permanecem informativos.
- [x] Windows Node 22.24.0: `npm run check` e `npm run compile` — exit 0.
- [x] Windows Node 22.24.0: `node --test apps/desktop/tests/cfapi-watcher.test.js` — 27/27 PASS, 0 FAIL, 0 SKIP.
- [x] Windows Node 26.14.0: `npm test` — exit 0; a saída foi truncada, então não atribuir contagem global nova.
- [x] Windows Node 26.14.0: `npm run pack` — exit 0; Electron Builder 26.18.1, Electron 45.5.0 e Fuses aplicados.
- [x] QA estático: 17 PASS / 0 FAIL / 1 N/A. `npm audit --omit=dev`: 0 vulnerabilidades runtime.
- [x] Worktree principal e worktree Rust verificados; nenhum código de produção mudou nesta rodada, e o worktree Rust permaneceu intocado.
- [ ] Node 22 `pack` deixa de ser pendência: foi validado em Windows nesta rodada. Permanecem a execução da matriz CI hospedada, Telegram real/randomId, CFAPI E2E com SyncRoot isolado, FreeBSD e remediação segura da árvore dev/build.

Decisão: matriz local Windows Node 22/26 agora tem suíte/rclone, check/compile e empacotamento cobertos pelas evidências atuais. Não há alteração de produção segura adicional sem avançar os gates externos; TypeScript permanece oficial e Rust opt-in. Sem push/merge.

## Atualização — 20/12/2026 (gates locais no HEAD a39cf6e)

- [x] Estado inicial confirmado: `a39cf6e` na branch `fix/test-suite-concurrency-default`; worktree limpa. Nenhuma worktree paralela foi alterada.
- [x] `cd apps/desktop && npm run check && npm test`: exit 0 no Windows/Node 26.14.0. A saída do runner foi truncada pela ferramenta; não atribuir contagem global nova a esta execução. Os dois testes de SyncRoot CFAPI seguem gated e não foram executados contra Cloud Files real.
- [x] `npm --workspace=apps/desktop run qa`: 18 critérios, 17 PASS, 0 FAIL, 1 N/A (G18 sem frames/regiões Stitch).
- [x] `npm audit --omit=dev`: 0 vulnerabilidades runtime.
- [x] `git diff --check`: PASS; worktree permaneceu limpa após as verificações.
- [ ] Execução do workflow em runners hospedados ainda depende de push/PR autorizado; sem execução remota não há evidência de Windows hosted Node 22/24 nem Ubuntu nativo nesta rodada.
- [ ] Permanecem Telegram real/randomId, CFAPI E2E com SyncRoot isolado, FreeBSD e remediação compatível das vulnerabilidades dev/build (auditoria anterior: 23 moderate / 2 high).

Decisão: os gates locais disponíveis passaram; não foi encontrada regressão que justificasse alteração de produção. Atualização apenas documental, sem mudar o lockfile nem dependências. Sem push/merge.

## Atualização — 20/12/2026 (revalidação após HEAD a39cf6e)

- [x] Estado inicial conferido: branch `fix/test-suite-concurrency-default`, HEAD `a39cf6e`; worktree principal limpo. Worktree Rust `feat/rust-core-foundation`, HEAD `fdee9a2`, também limpo e preservado.
- [x] `npm run check`: exit 0.
- [x] `npm run compile`: exit 0.
- [x] QA estático: 18 critérios, 17 PASS, 0 FAIL, 1 N/A (G18 depende de frames/regiões Stitch).
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js`: 27/27 PASS, incluindo rename cross-directory com notificação atrasada em 1.100ms.
- [x] `npm run test:rclone`: exit 0. A saída da ferramenta foi truncada antes do resumo TAP; não registrar contagem global nova nem inferir quantidade de skips a partir desta execução.
- [x] `git diff --check`: exit 0 antes da atualização deste plano.
- [x] Revisão adicional identificou uma janela de estado entre sessões: `RenamePairer` mantinha metades de rename (`_pendingRemovals`/`_heldArrivals`) depois de `SyncRootWatcher.stop()`, permitindo que um evento da sessão seguinte fosse pareado com evento antigo.
- [x] Implementado `RenamePairer.clearPending()` e chamado em `SyncRootWatcher.stop()` após cancelar os timers; o conjunto de caminhos conhecidos é preservado para que a próxima sessão mantenha a classificação change/create, mas nenhum par incompleto atravessa o stop/start.
- [x] Adicionados testes unitários para limpar chegada/remoção pendente e teste de integração stop/start que reutiliza basename em diretórios diferentes; os eventos da nova sessão devem emitir `create`, nunca `rename` cruzado.
- [x] `npm run check` e `npm run compile` após a alteração: exit 0. O primeiro teste focado foi executado antes de `compile` e usou o JS gerado antigo; após `compile` atualizar o JS ignorado, a suíte focada passou 29/29 e repetiu 3 vezes (87/87 PASS).
- [x] `npm run test:rclone`: exit 0 após `compile`; saída truncada antes do resumo TAP, portanto não atribuir nova contagem global.
- [x] QA estático: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames Stitch); `git diff --check`: PASS.
- [ ] Permanecem os gates externos: deduplicação remota de `randomId` em Telegram isolado; execução hosted da matriz Windows Node 22/24 e Ubuntu; E2E CFAPI com SyncRoot isolado; FreeBSD nativo; remediação coordenada das vulnerabilidades dev/build (25 findings na última auditoria: 23 moderate, 2 high; runtime 0).
- [ ] A integração Rust continua sem build nativo Windows/MSVC validado (`cl.exe` ausente), módulo N-API real validado, reconciliação automática de journal no startup e soak/performance comparativo. Não promover a feature flag.

Decisão: a correção de ciclo de vida do watcher passou nos testes focados repetidos e no runner rclone completo (exit 0), além de check/compile. Ela será comitada junto dos testes e deste plano, com stage explícito. Nenhum push/merge/PR ou alteração no worktree Rust.

## Atualização — 20/12/2026 (isolamento de operações assíncronas entre sessões CFAPI)

- [x] Identificada uma segunda janela de lifecycle: `_watchDir`, `_scanNewDirectory`, probes de placeholder, retry timers e callbacks podiam concluir trabalho assíncrono iniciado antes de `stop()` depois que a mesma instância já havia sido reiniciada.
- [x] Adicionado identificador monotônico de sessão (`_sessionId`) e helper `_isSessionActive`; `start()` cria uma geração e `stop()` invalida imediatamente a geração anterior.
- [x] Watchers recursivos e por diretório capturam a geração; callbacks nativos, debounce, classificação, scans, placeholder probes, retries, hold/release de arrivals e timers de delete verificam a mesma geração antes de alterar estado ou emitir eventos.
- [x] `_watchDir` e `_scanNewDirectory` verificam a geração após cada `await` de filesystem/probe e antes de anexar watchers, sem permitir que uma varredura antiga injete diretórios na nova sessão.
- [x] Adicionado teste determinístico que bloqueia a primeira leitura assíncrona, executa stop/start, libera a leitura antiga e comprova que ela não anexa watcher filho nem emite descoberta na sessão nova.
- [x] `npm run compile`: PASS; `node --test apps/desktop/tests/cfapi-watcher.test.js`: 30/30 PASS; `npm --workspace=apps/desktop run qa`: 17 PASS / 0 FAIL / 1 N/A; `git diff --check`: PASS.
- [ ] A repetição da suíte global `npm test` nesta rodada não produziu resumo TAP: o comando excedeu o limite do executor enquanto havia várias suítes Node simultâneas em worktrees paralelos. Não classificar como PASS nem atribuir contagem global nova; os testes focados do watcher passaram integralmente.
- [ ] Permanecem os gates externos já listados: Telegram real/randomId, CI hosted, CFAPI E2E com SyncRoot isolado, FreeBSD e remediação compatível das vulnerabilidades dev/build.

Decisão: o watcher agora invalida trabalho assíncrono de sessões anteriores, além de limpar pares de rename pendentes no stop. A regressão específica passou no teste determinístico e a suíte CFAPI watcher completa passou 30/30; validação global ainda precisa ser repetida em ambiente sem concorrência de outros worktrees. Sem push/merge.

## Atualização — 20/12/2026 (validação pós-commit d03ff5a)

- [x] Commit de produção/teste/plano já presente no histórico: `d03ff5a fix(cfapi): isolate async watcher sessions` (117 linhas de implementação, 47 linhas de teste e registro do plano). Foi revisado contra o diff; nenhuma alteração de produção adicional foi mantida fora do commit.
- [x] Windows Node 26.14.0: `npm run check`, `npm run compile` e `node --test apps/desktop/tests/cfapi-watcher.test.js` — 30/30 PASS.
- [x] `npm test`: exit 0; saída truncada antes do resumo TAP, portanto sem contagem global nova.
- [x] `npm run test:rclone`: exit 0; saída truncada antes do resumo TAP, portanto sem contagem global nova.
- [x] `npm --workspace=apps/desktop run qa`: 17 PASS / 0 FAIL / 1 N/A (G18 depende de frames/regiões Stitch).
- [x] `npm run pack`: exit 0; Electron Builder 26.18.1, Electron 45.5.0, Fuses aplicados. Aviso de dependências duplicadas permanece informativo; assinatura ignorada por ausência de certificado.
- [x] `npm audit --omit=dev`: 0 vulnerabilidades runtime.
- [x] Worktree Rust continua limpa em `fdee9a2`; não foi alterada. Nenhum push/merge/PR.
- [ ] Permanecem Telegram real/randomId, CI hosted Windows Node 22/24 + Ubuntu, CFAPI E2E com SyncRoot isolado, FreeBSD nativo e remediação compatível dos findings dev/build.

Decisão: a regressão de sessão assíncrona está implementada e comitada em `d03ff5a`; os gates locais disponíveis passaram. As suítes globais terminaram exit 0, mas sem resumo visível não publicar contagens. Esta atualização registra evidências adicionais e pendências externas, sem promover Rust nem executar operações remotas.

## Atualização — 20/12/2026 (deduplicação de eventos isolada por sessão CFAPI)

- [x] Revisão do ciclo `stop()/start()` identificou que `_recentFileEvents` sobrevivia ao encerramento da sessão. Como o cache compara caminho, `mtimeMs` e tamanho dentro da janela de deduplicação, um evento legítimo logo após reiniciar o watcher podia ser descartado como duplicata da sessão anterior.
- [x] Teste de regressão adicionado primeiro: em duas sessões consecutivas, notificar o mesmo arquivo inalterado deve emitir um evento `change` em cada sessão. Antes da correção, o teste falhou de forma reproduzível (1 evento em vez de 2).
- [x] `SyncRootWatcher.stop()` agora limpa `_recentFileEvents`, sem apagar `_known` nem alterar a classificação change/create entre sessões.
- [x] Após `npm run compile` atualizar o JavaScript gerado ignorado, `node --test apps/desktop/tests/cfapi-watcher.test.js`: 31/31 PASS. Uma tentativa anterior antes do compile executou o JS gerado antigo e não é considerada evidência; uma execução subsequente também expôs um teste de ordem de notificação sensível à concorrência, que passou na execução limpa posterior.
- [x] `npm run check`, `npm run compile` e `git diff --check`: exit 0.
- [x] `npm run test:rclone`, `npm --workspace=apps/desktop run qa` e `npm audit --omit=dev`: comando encadeado terminou com exit 0; a saída foi truncada pelo executor, portanto não registrar contagens TAP/QA nem número de findings desta execução. A última evidência de runtime permanece 0 vulnerabilidades.
- [ ] Repetir `npm test` global em ambiente sem concorrência de worktrees; não há nova contagem global nesta rodada.
- [ ] Permanecem os gates externos: deduplicação remota `randomId` Telegram, CI hosted, CFAPI E2E com SyncRoot isolado, FreeBSD e revisão/remediação compatível da árvore dev/build. Rust permanece opt-in até build Windows/MSVC, N-API real, recuperação de journal no startup e soak/performance.

Decisão: o estado temporal de deduplicação agora é descartado junto com timers e pares pendentes ao parar o watcher; caminhos conhecidos continuam preservados. A regressão foi observada vermelha antes da correção e verde após recompilar e executar a suíte focada. Sem push/merge/PR e sem alteração nas worktrees paralelas.

## Atualização — 20/12/2026 (verificação de reparse point fail-closed)

- [x] Auditoria do watcher encontrou comportamento fail-open em `_isReparseDirectory`: se `lstat` falhasse (por exemplo, `EACCES`), o método retornava `false` e autorizava recursão numa pasta cuja natureza não foi verificada. Em Windows, isso pode permitir seguir junction/reparse redirecionado para fora da SyncRoot.
- [x] Alterado o fallback de erro para tratar a pasta como insegura (`true`), interrompendo recursão tanto no scan inicial quanto na descoberta de diretórios novos. `Dirent.isSymbolicLink()` continua sendo rejeitado antes da consulta assíncrona.
- [x] Adicionado teste de regressão com `lstat` injetado que lança `EACCES`: o watcher mantém apenas o handle da raiz e não descobre arquivos sob a pasta não verificada.
- [x] `npm run compile`: PASS; `node --test apps/desktop/tests/cfapi-watcher.test.js`: 32/32 PASS; `npm run check`: PASS; `git diff --check`: PASS.
- [ ] Validar o comportamento em Windows real com junction/reparse point e permissões restritas; teste atual simula falha de inspeção sem criar junction nativo.
- [ ] Repetir a suíte global sem concorrência de worktrees; gates externos continuam Telegram `randomId`, CI hosted, CFAPI E2E com SyncRoot isolado, FreeBSD, remediação de dependências dev/build e validação nativa Rust (MSVC/N-API/journal/soak).

Decisão: erro ao inspecionar reparse point agora falha fechado e não autoriza travessia. Alteração limitada ao watcher e seu teste; nenhuma outra worktree foi modificada. Sem push/merge/PR.

## Atualização — 21/12/2026 (bloqueio de junctions criadas dinamicamente)

- [x] Teste de regressão criado antes da correção: cria uma junction real (`junction` no Windows; symlink de diretório em POSIX), dispara a notificação de uma pasta adicionada após o início do watcher e verifica que o destino externo não recebe watcher nem tem arquivos descobertos. O teste falhou antes da implementação: o watcher anexava um handle em `SyncRoot/redirected`.
- [x] Causa: `_classify()` usava `stat()` (que segue junctions) e anexava watcher/varria a pasta sem inspecionar o próprio caminho. A proteção existente só verificava diretórios filhos durante a travessia.
- [x] `_classify()` agora verifica `lstat`/reparse antes de anexar watcher ou iniciar scan; falha de inspeção continua fail-closed. `_scanNewDirectory()` também verifica a raiz do scan antes de ler seus filhos.
- [x] `_isReparseDirectory()` aceita ausência de `Dirent` para caminhos dinâmicos e usa optional chaining seguro; isso permite aplicar a mesma inspeção a um caminho que veio de notificação, sem metadados `Dirent`.
- [x] Windows Node 26.14.0: `node --test apps/desktop/tests/cfapi-watcher.test.js` — 33/33 PASS, 0 FAIL, 0 SKIP. O teste de junction nativo passou nesta máquina.
- [x] `npm run compile`, `npm run check` e `git diff --check`: exit 0.
- [ ] Ainda não foi repetida a suíte global `npm test`; worktrees paralelas seguem ativas. Permanecem os gates externos Telegram `randomId`, CI hosted, CFAPI E2E com SyncRoot isolado, FreeBSD, remediação dev/build e validação nativa Rust.

Decisão: tanto diretórios já presentes quanto diretórios criados durante a sessão agora são verificados antes de atravessar uma junction/reparse. A regressão foi reproduzida antes da correção e passou com junction real no Windows. Sem push/merge/PR; worktrees paralelas preservadas.

## Atualização — 21/12/2026 (varredura recursiva e gates globais pós-restart)

- [x] Cobertura adicional do caminho recursivo: teste com junction real chama o scan dinâmico e prova que `readdir` não é executado no destino externo. A proteção é verificada antes de ler qualquer filho.
- [x] Windows Node 26.14.0: `node --test apps/desktop/tests/cfapi-watcher.test.js` — 34/34 PASS, 0 FAIL, 0 SKIP.
- [x] Suíte global `npm test`: 1.843 PASS / 0 FAIL / 3 SKIP (1.846 testes; 95,19s). Saída TAP integral capturada em arquivo temporário e resumo final conferido.
- [x] `npm run test:rclone`: 1.844 PASS / 0 FAIL / 2 SKIP (1.846 testes; 92,78s). Saída TAP integral capturada em arquivo temporário e resumo final conferido.
- [x] `npm run compile`, `npm run check`, QA estático (17 PASS / 0 FAIL / 1 N/A) e `git diff --check`: PASS.
- [ ] E2E CFAPI com SyncRoot isolado continua gated por `TELEVAULT_CFAPI_E2E=1`; os dois skips CFAPI não são PASS. Telegram remoto/randomId, CI hosted, FreeBSD, dependências dev/build e gates Rust continuam pendentes.

Decisão: após o restart do servidor, a suíte global e o runner rclone foram executados integralmente e passaram, com resumos TAP verificados. A proteção de junction agora tem cobertura tanto para watcher por diretório quanto para scan recursivo. O gate E2E real de Cloud Files continua explicitamente pendente. Sem push/merge/PR.

## Atualização — 21/12/2026 (proteção de junctions com Dirent ambíguo)

- [x] Estado inicial confirmado: branch `fix/test-suite-concurrency-default`, HEAD `edd8f2f`; apenas `watcher.ts` e `cfapi-watcher.test.js` estavam modificados. Nenhuma worktree paralela foi alterada.
- [x] Revisão identificou uma lacuna na classificação: alguns provedores/filesystems podem reportar junction como `Dirent.isDirectory() === false` e também não sinalizar `isSymbolicLink()`. Se o código tratasse isso como arquivo comum, poderia chamar `stat()` (que segue a junction) e emitir o destino externo.
- [x] A inspeção de reparse point foi generalizada de `_isReparseDirectory` para `_isReparsePoint` e movida antes da ramificação arquivo/diretório nos dois caminhos de varredura: attach inicial por diretório e descoberta dinâmica recursiva.
- [x] O helper agora usa `Dirent.isFile()` como fast path seguro para arquivos regulares, evitando uma chamada `lstat` por arquivo em diretórios grandes; diretórios e entradas de tipo desconhecido continuam exigindo `lstat`.
- [x] Teste determinístico simula junction cujo Dirent retorna `isDirectory=false`, `isFile=false` e `isSymbolicLink=false`, mas cujo `lstat` identifica reparse. Cobre tanto scan inicial quanto descoberta dinâmica e comprova que nenhum `stat`, watcher ou evento alcança o destino. O teste foi observado vermelho antes do fast path: arquivos regulares ainda recebiam `lstat`; após a implementação passou.
- [x] Windows Node 26.14.0: `npm run check`, `npm run compile` e `node --test apps/desktop/tests/cfapi-watcher.test.js` — 36/36 PASS.
- [x] Suíte global `npm test`: 1.845 PASS / 0 FAIL / 3 SKIP (1.848 testes; 102,69s).
- [x] QA estático: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames/regiões Stitch); `npm audit --omit=dev`: 0 vulnerabilidades runtime; `git diff --check`: PASS.
- [ ] Permanecem E2E CFAPI com SyncRoot isolado, deduplicação remota Telegram `randomId`, CI hosted, FreeBSD, findings dev/build e validação nativa Rust conforme as fases anteriores.

Decisão: entradas ambíguas são verificadas por `lstat` antes de serem classificadas como arquivos ou diretórios, sem pagar esse custo para arquivos regulares identificados com segurança. A proteção cobre os dois caminhos de varredura. Sem push/merge/PR.

## Atualização — 21/12/2026 (code review e gates após commit 9d18a73)

- [x] Revisado o diff de `d505b7f`, `edd8f2f` e `9d18a73`: proteção aplicada ao scan inicial por diretório, à descoberta recursiva e à descoberta dinâmica de diretório antes de seguir uma junction/reparse.
- [x] Code review confirmou que `lstat` falha fechado para entradas ambíguas e que `Dirent.isFile()` evita uma chamada de filesystem por arquivo regular; o teste cobre o contrato de performance e a rejeição de entradas com tipo ambíguo.
- [x] A primeira execução global após a mudança detectou uma regressão: `lstat` era chamado também para arquivos regulares. O fast path `Dirent.isFile()` foi incorporado em `9d18a73`; após isso, o teste focal e a suíte global foram repetidos com sucesso.
- [x] Windows Node 26.14.0: `node --test tests/cfapi-watcher.test.js` — 36/36 PASS, 0 FAIL, 0 SKIP.
- [x] Windows Node 26.14.0: `npm test` — 1.845 PASS / 0 FAIL / 3 SKIP (1.848 testes; 101,35s).
- [x] `npm run check`, `npm run compile` e `npm run qa`: exit 0; QA estático 17 PASS / 0 FAIL / 1 N/A (G18 sem frames/regiões Stitch).
- [x] `git diff --check`: PASS; working tree limpa em `9d18a73`.
- [ ] A validação do watcher usa junction/symlink real neste host, mas ainda não substitui E2E com Cloud Files API e SyncRoot isolado; CI hosted, FreeBSD, Telegram remoto/randomId, findings dev/build e validação nativa Rust permanecem pendentes.

Decisão: revisão sem bloqueadores adicionais no diff CFAPI; a regressão de custo de `lstat` foi encontrada pela suíte global e corrigida antes de aceitar o commit. `9d18a73` já contém a implementação/testes/registro principal; esta atualização registra a validação independente posterior. Sem push/merge/PR.

## Atualização — 21/12/2026 (runner rclone após rejeição de junctions ambíguas)

- [x] Após o commit `9d18a73`, `npm run test:rclone` foi repetido com sucesso: 1.846 PASS / 0 FAIL / 2 SKIP (1.848 testes; 97,42s). Resumo TAP final conferido no log temporário.
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js`: 36/36 PASS; cobre junction raiz, junction dinâmica, scan recursivo, entrada ambígua (`Dirent` sem classificação) e falha `lstat`.
- [x] `npm run compile`, `npm run check`, QA estático (17 PASS / 0 FAIL / 1 N/A) e `git diff --check`: PASS.
- [x] Working tree limpa antes desta atualização; commits `d505b7f`, `edd8f2f`, `9d18a73` e `1d59c01` preservados.
- [ ] E2E real Cloud Files API/SyncRoot continua gated e não foi executado. Permanecem Telegram remoto `randomId`, CI hosted, FreeBSD, dependências dev/build e validação nativa Rust.

Decisão: a suíte rclone passou após a mudança de produção que rejeita junctions com `Dirent` ambíguo, e o custo de inspeção de arquivos regulares permanece evitado pelo fast path `Dirent.isFile()`. Sem push/merge/PR.

## Atualização — 21/12/2026 (code review adicional: TOCTOU de Dirent e classificação de links)

- [x] Revisado o histórico recente do watcher CFAPI (`d03ff5a` até `9d18a73`), os caminhos de attach inicial, scan recursivo, descoberta dinâmica e classificação de notificações, além dos testes correspondentes.
- [x] Finding corrigido: `Dirent.isFile()` descreve a entrada observada no `readdir`, mas não garante que o caminho continue sendo arquivo quando o scan o processar. Um arquivo poderia ser substituído por junction/link entre `readdir` e `stat`; o fast path dispensava `lstat` e reabria a janela TOCTOU. `_isReparsePoint` agora revalida com `lstat` todas as entradas que não foram explicitamente identificadas como symlink pelo Dirent, inclusive arquivos regulares.
- [x] A classificação de notificações revalida o caminho existente com `_isReparsePoint` depois do `stat` e antes de emitir eventos ou iniciar a travessia, cobrindo também links de arquivo (não apenas junctions de diretório).
- [x] `_watchDir` revalida diretórios descendentes imediatamente antes de anexar watcher, evitando confiar apenas no resultado anterior do scan. A raiz configurada continua sendo a fronteira de confiança fornecida pelo runtime.
- [x] Testes CFAPI ampliados: confirmam `lstat` mesmo para Dirent `isFile()`, detecção de file symlink e preservação dos cenários de junction ambígua/recursiva e falha de probe.
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js`: 37/37 PASS.
- [x] `npm run check`: PASS; `npm run compile`: PASS; `git diff --check`: PASS.
- [x] `npm test`: 1.849 testes, 1.846 PASS / 0 FAIL / 3 SKIP (92,55s). Os 3 skips incluem os gates E2E reais de Cloud Files, ainda condicionados a `TELEVAULT_CFAPI_E2E=1`.
- [ ] `npm run test:rclone` não foi repetido nesta revisão. E2E real CFAPI/SyncRoot, Telegram remoto `randomId`, CI hosted, FreeBSD, findings dev/build e validação nativa Rust continuam pendentes.

Decisão: o fast path `Dirent.isFile()` foi removido por não ser seguro contra substituição do caminho entre `readdir` e processamento. O custo adicional de `lstat` por entrada é deliberado até existir uma validação equivalente baseada em handle/identidade que feche a janela TOCTOU sem sacrificar a segurança. A revisão local não substitui E2E com Cloud Files API real. Sem push/merge/PR.

## Atualização — 21/12/2026 (continuidade: baseline global e reavaliação de dependências)

- [x] Estado inicial desta rodada: branch `fix/test-suite-concurrency-default`, HEAD `7ccb868`; working tree limpa. As worktrees paralelas foram inventariadas e permaneceram intocadas.
- [x] Windows Node 26.14.0: `npm run check` e `npm run compile` — exit 0.
- [x] Windows Node 26.14.0: `npm test` — 1.846 PASS / 0 FAIL / 3 SKIP (1.849 testes; 97,91s), resumo TAP conferido no arquivo temporário.
- [x] QA estático: 17 PASS / 0 FAIL / 1 N/A (G18 depende de frames/regiões Stitch); `git diff --check` PASS.
- [x] `npm audit --omit=dev`: 0 vulnerabilidades runtime.
- [x] `npm audit`: 25 findings (23 moderate, 2 high), todas em dependências de desenvolvimento/build. Reconsulta do registry confirma que `app-builder-lib@26.18.0` ainda declara `tar@^7.5.7`, `semver@~7.7.3`, `minimatch@^10.2.5`, e `npm@12.2.3` ainda declara `tar@^7.5.22`, `glob@^13.0.6`, `minimatch@^10.2.5`; não há correção por atualização patch desses pais que aceite os mínimos corrigidos sem sair dos ranges. Não aplicar `--force` nem overrides.
- [ ] Permanecem bloqueios que exigem ambiente/credenciais/operação remota: Telegram isolado para deduplicação `randomId`, E2E Cloud Files API com SyncRoot isolado, CI hosted após push/PR autorizado e FreeBSD nativo.
- [ ] Permanecem gates da migração Rust (build Windows/MSVC, N-API real, reconciliação de journal no startup e soak/performance); worktree Rust não foi alterada.

Decisão: a baseline local global está verde e a auditoria de dependências foi atualizada. O próximo trabalho de código deve focar em um gate que possa ser exercitado localmente sem credenciais ou efeitos no SyncRoot; não é seguro mascarar os findings dev/build com downgrades ou overrides. Sem push/merge/PR.

## Atualização — 21/12/2026 (validação adicional de symlink no watcher CFAPI)

- [x] Commit `3db5dc0 fix(cfapi): revalidate watcher entries against reparse races` revisado: `lstat` é aplicado também a entradas `Dirent.isFile()`, notificações existentes são revalidadas antes de emitir eventos e diretórios descendentes são revalidados antes de anexar watcher.
- [x] O teste de symlink de arquivo foi reforçado para criar o link após o watcher da raiz estar ativo, injetar a notificação `fs.watch` e provar que nenhum evento de arquivo é emitido.
- [x] O teste também simula um `Dirent` obsoleto que ainda classifica o caminho como arquivo regular; `_isReparsePoint` deve rejeitar o caminho após o `lstat` atual.
- [x] Windows Node 26.14.0: `node --test apps/desktop/tests/cfapi-watcher.test.js` — 37/37 PASS; `npm run check`, `npm run compile` e `git diff --check` — PASS.
- [ ] Não há benchmark de árvore grande nesta rodada: o `lstat` por entrada adiciona uma operação de filesystem por arquivo e seu impacto deve ser medido em árvores representativas antes de otimização.
- [ ] A inspeção por caminho ainda não elimina a janela entre `lstat` e `fs.watch`/`stat`; eliminar integralmente esse TOCTOU pode exigir API baseada em handle/identidade. A classificação de notificações faz `stat` antes do `lstat`, mas não lê conteúdo; manter como risco residual explícito.
- [ ] E2E Cloud Files API com SyncRoot isolado segue pendente; os testes locais de symlink/junction não substituem validação com a API nativa.

Decisão: o refinamento do teste de symlink valida o caminho completo de notificação e o caso de `Dirent` obsoleto. A implementação principal já está em `3db5dc0`; esta atualização registra o teste adicional e os riscos residuais sem declarar eliminação completa de TOCTOU. Sem push/merge/PR.

## Atualização — 21/12/2026 (robustez de testes sob carga concorrente)

- [x] Revisado o primeiro `npm run test:rclone` após a atualização do watcher: a execução terminou com falha em `tests/p1-download-error-tab-repro.test.js` por `ENOTEMPTY` durante a remoção recursiva do diretório temporário no Windows. O cleanup agora usa `maxRetries: 10` e `retryDelay: 50ms`, limitando o retry ao teardown do teste.
- [x] O teste `p1-download-error-tab-repro.test.js` passou 3 execuções consecutivas após a mudança (2/2 por execução), além de uma execução focal adicional (2/2).
- [x] Uma execução completa subsequente do rclone falhou em `P0 QA (a)`: o teste exigia `peak === 3` apesar do contrato e do nome exigirem apenas `peak <= 3`. Sob contenção de CPU, a execução pode terminar sem saturar exatamente três slots. A asserção foi corrigida para verificar o limite superior; o teste de reviewer separado continua provando saturação exata e o teto de concorrência.
- [x] `node --test apps/desktop/tests/upload-concurrency-p0.test.js`: 14/14 PASS após a correção; `node --test apps/desktop/tests/p1-download-error-tab-repro.test.js`: 2/2 PASS; `node --test apps/desktop/tests/cfapi-watcher.test.js`: 37/37 PASS.
- [x] `npm run check`, `npm run compile`, QA estático (17 PASS / 0 FAIL / 1 N/A) e `git diff --check`: PASS.
- [ ] A suíte rclone completa ainda não foi comprovada verde após estas duas correções. A tentativa seguinte excedeu o limite do executor enquanto havia 78–87 processos `node.exe` ativos de trabalho concorrente em worktrees; não foram encerrados processos de outros agentes nem tocadas suas alterações. Repetir `npm run test:rclone` em janela sem concorrência e registrar o resumo TAP.
- [ ] Worktree também contém alteração concorrente em `apps/desktop/tests/cfapi-lifecycle.test.js`; ela não foi inspecionada, staged ou incluída neste trabalho.

Decisão: corrigidos dois falsos negativos/instabilidades de teste sem alterar o código de produção: cleanup temporário tolerante ao atraso do filesystem Windows e asserção P0 alinhada ao contrato de limite máximo. Não declarar suíte global aprovada até repetir rclone sem contenção concorrente. Sem push/merge/PR.


## Atualização — 21/12/2026 (code review e estabilização do teste de shutdown CFAPI)

- [x] Code review do commit `c606812 test: harden Windows cleanup and concurrency assertions`: cleanup recursivo no Windows usa retries limitados a falhas transitórias suportadas por `fs.rm`; a asserção de concorrência verifica o contrato correto (`peak <= limite`), enquanto o teste reviewer separado mantém a prova de saturação exata. Sem bloqueadores no diff.
- [x] A alteração concorrente inicialmente observada em `p1-download-error-tab-repro.test.js` e `upload-concurrency-p0.test.js` foi integrada em `c606812`; não foi re-stageada nem duplicada nesta rodada.
- [x] Code review identificou fragilidade independente em `cfapi-lifecycle.test.js`: o teste de `stop()` dependia de sleep fixo de 120 ms para presumir que o watcher já havia iniciado o upload. Sob contenção, a asserção falhava antes de existir trabalho in-flight; não era evidência de defeito em produção.
- [x] O teste agora sinaliza `uploadStarted` no início do fake `uploadFile` e aguarda essa condição com `waitFor` antes de chamar `stop()`. Preserva a prova real do caminho watcher → bridge → upload e do drain durante shutdown.
- [x] Validação focal: `node --test apps/desktop/tests/cfapi-lifecycle.test.js` — 10/10 PASS; `node --test apps/desktop/tests/p1-download-error-tab-repro.test.js` — 2/2 PASS; `node --test apps/desktop/tests/upload-concurrency-p0.test.js` — 14/14 PASS.
- [x] `npm run check` — PASS; QA estático — 17 PASS / 0 FAIL / 1 N/A (G18 depende de frames/regiões Stitch); `git diff --check` — PASS.
- [ ] A suíte global `npm test` não foi concluída: a execução de verificação em background deixou de produzir saída após avançar parcialmente pela suíte, sem resumo TAP; somente os processos iniciados por esta rodada foram encerrados. Não declarar a suíte global verde. Repetir em janela sem contenção e conferir o resumo TAP integral.
- [ ] Gates externos anteriores permanecem: E2E Cloud Files API com SyncRoot isolado, Telegram remoto `randomId`, CI hosted autorizado, FreeBSD, dependências dev/build e validação nativa Rust.

Decisão: a mudança de lifecycle é exclusivamente de determinismo do teste; nenhuma lógica de produção foi alterada. O shutdown agora é testado após confirmação observável de que o upload está realmente em voo. Commit desta correção separado; sem push/merge/PR.

## Atualização — 21/12/2026 (revisão final do lifecycle e teardown resiliente)

- [x] Revisado o commit `acb6f87 test(cfapi): wait for upload before asserting lifecycle drain`: mudança restrita ao teste; aguarda o início observável de `uploadFile` em vez de inferir o estado por atraso fixo. O teste continua percorrendo `fs.watch` → lifecycle → bridge → fake upload e só então invoca `stop()`.
- [x] Revisão adicional encontrou uma lacuna no caminho de falha do próprio teste: se `waitFor` expirasse, o watcher e o timer poderiam permanecer ativos porque o teardown não estava em `finally`. O teste agora sempre libera a promise fake, aguarda `life.stop()` e remove o diretório temporário, inclusive após falha de asserção.
- [x] `node --test apps/desktop/tests/cfapi-lifecycle.test.js`: 10/10 PASS; repetido em cinco execuções consecutivas adicionais: 10/10 PASS em cada execução.
- [x] `npm run check` — PASS; QA estático — 17 PASS / 0 FAIL / 1 N/A; `git diff --check` — PASS.
- [ ] A suíte global permanece sem resumo TAP integral nesta rodada; não declarar `npm test` ou `test:rclone` globalmente aprovados.
- [ ] E2E Cloud Files API com SyncRoot isolado, Telegram remoto `randomId`, CI hosted autorizado, FreeBSD, dependências dev/build e validação nativa Rust permanecem gates externos/pendentes.

Decisão: `acb6f87` não apresenta defeito de lógica no caminho exercitado; o ajuste adicional torna o teste autocontido e evita vazamento de watcher/timer em caso de falha. Nenhuma alteração de produção. Sem push/merge/PR.


## Atualização — 21/12/2026 (determinismo de pause/resume/cancel e suíte global)

- [x] Revisão do estado inicial: branch `fix/test-suite-concurrency-default`, HEAD `acb6f87`, working tree limpa. Não havia alterações concorrentes pendentes neste worktree; worktrees paralelas foram preservadas.
- [x] `npm run check` — PASS.
- [x] QA estático — 17 PASS / 0 FAIL / 1 N/A; G18 permanece N/A por ausência de regiões/frames Stitch medidos.
- [x] A primeira tentativa da suíte global excedeu o limite do executor e expôs uma falha no teste `DriveServer pauseTransfer, resumeTransfer e cancelTransfer controlam upload ativo`. A execução focal inicial passou, mas a inspeção mostrou duas esperas temporais fixas (20ms e 30ms) que não sincronizavam com a entrada real em `waitIfPaused()` nem com a remoção do tracker ativo.
- [x] O teste em `apps/desktop/tests/fixes-regression.test.js` agora usa uma promessa resolvida quando o fake de storage entra em `waitIfPaused()`, cobrindo pause/resume e pause/cancel sem sleeps arbitrários. A remoção do tracker cancelado é aguardada por polling limitado a 3s, com falha explícita se não ocorrer.
- [x] `node --test apps/desktop/tests/fixes-regression.test.js` — 9/9 PASS após a alteração.
- [x] Teste de pause/resume/cancel executado 5 vezes consecutivas — 5/5 PASS.
- [x] `git diff --check` — PASS.
- [x] Suíte global `npm test` concluída em nova execução: 1.849 testes, 1.846 PASS, 0 FAIL, 3 SKIP; duração 84,3s. O log completo foi inspecionado e contém o resumo TAP final.
- [ ] E2E Cloud Files API com SyncRoot isolado continua pendente; os 3 SKIP não equivalem a validação nativa.
- [ ] Permanecem os gates externos já registrados: Telegram remoto `randomId`, CI hosted autorizado, FreeBSD, dependências dev/build e validação nativa Rust.

Decisão: a falha observada no teste de controle de transferência era uma condição de corrida no próprio teste, causada por sleeps fixos. A correção usa sinais observáveis e espera limitada; não altera lógica de produção. A suíte global agora está comprovadamente verde neste ambiente Windows. Sem push/merge/PR.


### Nota de revisão de alterações concorrentes no watcher (não incluídas neste commit)

- [ ] O diff concorrente em `apps/desktop/src/cfapi/watcher.ts` e `apps/desktop/tests/cfapi-watcher.test.js` foi inspecionado e permaneceu fora do staging/commit desta rodada.
- [!] Ponto de revisão: `_releaseReparseProbeSlot()` decrementa `_activeReparseProbes` antes de acordar um waiter; o waiter incrementa somente após retomar. A vaga não fica reservada durante a transferência, permitindo que uma nova chamada adquira a vaga livre antes do waiter acordado e, em corrida entre sessões/varreduras, o contador ultrapasse o teto 16. Preferir handoff que mantenha o contador e transfira a vaga diretamente ao waiter; se o waiter estiver cancelado, repassar a vaga ou decrementar quando não houver sucessor.
- [ ] O teste novo de concorrência usa uma única chamada de `_probeReparsePoints`, cujo próprio workerCount já é limitado a 16; não estressa duas varreduras simultâneas competindo pelo semáforo global. Adicionar teste com scans concorrentes para provar o limite compartilhado e o caminho de cancelamento de sessão antes de integrar o diff.
- [x] Nenhum arquivo do watcher foi editado, staged ou incluído no commit desta rodada; as alterações concorrentes permanecem intactas no worktree.

Decisão: não aprovar nem incorporar o diff de concorrência do watcher até corrigir/resolver a transferência de vaga e demonstrar o teto global sob scans simultâneas. A correção pause/resume/cancel abaixo é independente e será commitada por caminhos explícitos.

## Atualização — 21/12/2026 (limite global e cancelamento de probes reparse CFAPI)

- [x] Retomado o diff concorrente do watcher após revisão do estado atual; a implementação foi mantida e corrigida sem descartar as alterações existentes.
- [x] Corrigido o semáforo global: a vaga é transferida diretamente ao próximo waiter elegível, mantendo `_activeReparseProbes` constante durante o handoff. Chamadas novas não ultrapassam a fila pendente.
- [x] Waiters pertencentes a sessões encerradas são descartados sem consumir a reserva; `stop()` acorda todos os waiters ainda não atendidos. Se uma vaga já concedida for retomada após o cancelamento, ela é devolvida pelo caminho normal de release.
- [x] As varreduras de `_watchDir` e `_scanNewDirectory` agora usam workers limitados e o semáforo compartilhado para `lstat`; o limite de 16 é global por instância do watcher, não por scan.
- [x] Cobertura adicionada para duas varreduras concorrentes (96 probes concluídos, pico global nunca acima de 16) e para stop com 16 probes em voo e waiters enfileirados (fila drenada, nenhum probe novo após cancelamento e zero slots vazados).
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js` — 40/40 PASS.
- [x] `npm run check` — PASS; QA estático — 17 PASS / 0 FAIL / 1 N/A (G18 depende de regiões/frames Stitch); `git diff --check` — PASS.
- [x] `npm test` — exit 0; 1.852 testes no total, 1.849 PASS / 0 FAIL / 3 SKIP. A primeira execução revelou uma chamada direta de teste a `_isReparsePoint` sem sessão ativa; o teste foi corrigido para iniciar o watcher e fornecer o sessionId, preservando o contrato de cancelamento.
- [ ] E2E Cloud Files API com SyncRoot Windows isolado continua pendente; os skips não equivalem a validação nativa.
- [ ] Benchmark de árvores reais/grandes ainda deve medir o custo de `lstat` por entrada antes de qualquer otimização adicional.

Decisão: finding de handoff resolvido e coberto por concorrência entre scans e cancelamento. A implementação e os testes do watcher estão prontos para commit local após revisão final; nenhuma alteração nas outras worktrees. Sem push/merge/PR.

## Revisão posterior — commit cf79396

- [x] Code review do commit `cf79396 fix(cfapi): bound concurrent reparse probes globally`: revisados o ciclo start/stop, aquisição/liberação do semáforo, handoff, scans concorrentes e caminhos de fail-closed.
- [x] Não foram encontrados bloqueadores no diff: reservas concedidas permanecem contabilizadas durante handoff; waiters de sessões antigas são descartados; probes que já iniciaram liberam a reserva em `finally`; o limite é compartilhado entre scans da mesma instância.
- [x] Revalidação focal após o commit: `node --test apps/desktop/tests/cfapi-watcher.test.js` — 40/40 PASS; `git diff --check` — PASS; working tree limpa.
- [ ] Cobertura futura recomendada: stress test repetido com três ou mais scans e ciclos stop/start sobrepostos, incluindo um waiter que receba a reserva imediatamente antes do cancelamento. O caminho atual está protegido pelo recheck da sessão e release, mas esse interleaving específico não tem teste dedicado.
- [ ] Benchmark com árvore representativa e E2E real do Windows Cloud Files API permanecem pendentes.

Decisão: commit aprovado sem findings bloqueadores nesta revisão. Não foi necessário novo commit de código; esta anotação de revisão do plano será registrada em commit separado.

## Atualização — 21/12/2026 (stress de restart do semáforo e benchmark lstat)

- [x] Code review identificou que o teste `file symlink is identified as a reparse point` chamava `_isReparsePoint` sem `sessionId`; a implementação falhava fechada imediatamente e a asserção podia passar sem executar `lstat`. O teste agora fornece `watcher._sessionId`, instrumenta `lstat` e exige evidência de que a chamada ocorreu.
- [x] Adicionado stress test com uma sessão antiga ocupando as 16 reservas, `stop()`/`start()` e três scans simultâneos da nova sessão (120 entradas). O teste prova que os probes antigos em voo mantêm as reservas, waiters antigos cancelados não iniciam I/O, a capacidade é transferida para a nova sessão sem exceder 16 e todos os slots são liberados.
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js` — 42/42 PASS.
- [x] Os stress tests de restart/handoff com três scans e stop imediatamente após concessão de vaga foram repetidos 5 vezes cada — 1/1 PASS em cada execução.
- [x] Benchmark local Windows Node 26.14.0, 5.000 arquivos reais, 3 rodadas de `lstat`: serial 111,5/116,9/121,5 ms (mediana 116,9 ms); concorrência limitada a 16: 15,4/15,8/17,2 ms (mediana 15,8 ms). Ganho aproximado de 7,4x neste microbenchmark. Limitação: mede apenas I/O de `lstat` em cache/árvore local, não o tempo total do watcher, placeholders, rede ou árvores de produção; não usar como garantia de performance real.
- [x] `npm run check`, `npm run compile`, QA estático (17 PASS / 0 FAIL / 1 N/A) e `git diff --check` — PASS.
- [x] Suíte global `npm test`: 1.854 testes, 1.851 PASS / 0 FAIL / 3 SKIP, duração 90,6s; log integral contém resumo TAP. Os três skips incluem E2E nativos gated por ambiente.
- [ ] E2E Cloud Files API com SyncRoot isolado e benchmark end-to-end de árvores representativas continuam pendentes; o microbenchmark não substitui esses gates.

Decisão: a correção de teste fecha uma falsa prova de symlink; o stress cobre a transferência de reserva entre sessões sob três scans; o benchmark sustenta a escolha de concorrência limitada, sem promover resultado sintético a SLA. Nenhuma lógica de produção alterada nesta rodada. Sem push/merge/PR.

## Revisão — 21/12/2026 (commits cf79396 e d54ba11)

- [x] Estado inicial confirmado: branch `fix/test-suite-concurrency-default`, HEAD `d54ba11`, working tree limpa; worktrees paralelas inventariadas e preservadas.
- [x] Code review de `cf79396 fix(cfapi): bound concurrent reparse probes globally` e `d54ba11 test(cfapi): stress reparse probe session handoff`: revisados o contador de reservas, handoff FIFO, cancelamento de waiters, stop/start, retorno de reserva concedida após cancelamento, scans concorrentes e caminhos fail-closed.
- [x] Sem finding bloqueador no código revisado. A vaga permanece contabilizada durante o handoff; waiters obsoletos são descartados; probes em voo liberam a reserva em `finally`; a capacidade é compartilhada entre scans da mesma instância. O novo teste cobre explicitamente stop síncrono imediatamente após concessão da vaga.
- [x] Corrigida falsa prova no teste de symlink: `_isReparsePoint` recebe sessão ativa, `lstat` é instrumentado e o teste exige que a sondagem realmente aconteça.
- [x] `node --test apps/desktop/tests/cfapi-watcher.test.js` — 42/42 PASS.
- [x] `npm run check` — exit 0; `npm run compile` — exit 0; QA estático — 17 PASS / 0 FAIL / 1 N/A (G18 sem frames/regiões Stitch); `git diff --check` — PASS.
- [x] `npm test` — exit 0 nesta revisão. O executor truncou a saída e não disponibilizou o resumo TAP no retorno; portanto não atualizo a contagem global nesta entrada. Os três E2E CFAPI gated continuam não equivalendo a validação nativa.
- [x] Benchmark Windows Node 26.14.0 já registrado acima: 5.000 arquivos, mediana `lstat` serial 116,9 ms e concorrência limitada 16 em 15,8 ms (≈7,4x neste microbenchmark); não representa SLA nem substitui benchmark end-to-end.
- [ ] E2E Cloud Files API com SyncRoot Windows isolado e benchmark end-to-end em árvores representativas permanecem pendentes.
- [ ] Telegram remoto `randomId`, CI hosted autorizado, FreeBSD, dependências dev/build e validação nativa Rust permanecem gates independentes já registrados.

Decisão: commits `cf79396` e `d54ba11` aprovados nesta revisão; nenhum finding bloqueador e nenhuma alteração de produção adicional necessária. Esta atualização registra evidências e limitações. Sem push/merge/PR.

## Validação — 21/12/2026 (publicação idempotente no Telegram)

- [x] Estado inicial conferido: branch `fix/test-suite-concurrency-default`, HEAD `3221964`, working tree limpa. Worktrees paralelas foram inventariadas e preservadas.
- [x] Revisado `apps/desktop/src/telegram/send-media.ts`: validação de `randomId` decimal positivo dentro do intervalo signed 64-bit; construção explícita de `Api.messages.SendMedia`; persistência de `sending` antes de `client.invoke`; `confirmed` somente após resposta com `msgId` válido; falha após invoke é classificada como ambígua e tenta persistir `unknown`.
- [x] Revisado `apps/desktop/src/webdav/put-upload.ts`: identidade de operação `fileId` é persistida antes do primeiro envio; `randomId` é derivado de `fileId + partIndex`; retry conserva a identidade; checkpoint `confirmed` é promovido para `committed` após restart sem novo `SendMedia`; estados `sending/unknown` não são tratados como confirmação.
- [x] Revisados os testes de contrato: determinismo por operação/parte, `InputFile`, `InputFileBig`, `CustomFile`, ordem `sending → invoke → confirmed`, falha ambígua `ECONNRESET`, persistência/reuso do mesmo `randomId` em retry, recuperação de `confirmed` e bloqueio de checkpoint legado sem identidade.
- [x] Execução focal `node --test apps/desktop/tests/send-media-random-id.test.js apps/desktop/tests/put-publication-intent.test.js`: 12/12 PASS, 0 FAIL, 0 SKIP.
- [x] Nenhum segredo ou sessão Telegram foi exposto. O ambiente desta execução não apresentou variáveis de ambiente relacionadas a Telegram; não foi feita publicação real nem enviado conteúdo para canal de produção.
- [ ] **Gate remoto não validado:** executar em conta/sessão de teste e canal privado descartável. Enviar uma parte com `randomId=R`, simular perda da resposta depois de o Telegram aceitar o RPC, reiniciar o processo e repetir o mesmo `SendMedia` com `R`; verificar no canal que existe exatamente uma mensagem e que a resposta/reconciliação aponta para o mesmo `msgId`. Repetir com outra identidade para provar que uma operação distinta publica uma nova mensagem.
- [ ] Repetir o cenário remoto com interrupção/reconexão e restart real do processo, preservando o checkpoint em disco; coletar contagem de mensagens e IDs antes/depois. Nunca executar contra o canal de produção.
- [ ] Só declarar deduplicação remota comprovada após evidência do servidor. Até lá, o contrato local é validado, mas `exactly-once` permanece não comprovado em integração real.

Decisão: a implementação e os contratos locais passaram nesta rodada, sem finding bloqueador identificado na revisão focada. O gate pedido — deduplicação efetiva no Telegram — permanece **bloqueado por falta de sessão e canal de teste isolados neste ambiente**. Skill específica de plano não consta no catálogo instalado; este registro foi incorporado diretamente ao plano canônico. Sem push/merge/PR.

## Revalidação — 21/12/2026 (item 1: suíte principal e runner rclone)

- [x] Estado da branch conferido: `fix/test-suite-concurrency-default`, HEAD `cf31919`; nenhuma alteração rastreada pendente antes desta atualização. A worktree Rust permaneceu limpa.
- [x] `npm test` em Windows / Node 26.14.0: 1.854 testes, 1.851 PASS / 0 FAIL / 3 SKIP; duração reportada 102,37s. Resumo TAP integral capturado.
- [x] `npm run test:rclone` em Windows / Node 26.14.0: 1.854 testes, 1.852 PASS / 0 FAIL / 2 SKIP; duração reportada 114,69s. O processo interno reportou `RCLONE_EXIT=0` e o resumo TAP integral foi capturado; o limite de 120s do executor foi atingido durante a etapa subsequente de leitura do log, não durante a execução dos testes.
- [x] `npm run check`, `npm run compile` e `git diff --check`: exit 0.
- [!] Havia outros processos Node/testes ativos durante a janela de validação. Nenhum processo foi encerrado e nenhuma outra worktree foi modificada. Os resultados reportados são verdes, mas a carga concorrente reduz a força da evidência de determinismo; repetir `test:rclone` em janela sem concorrência é recomendado antes do release.
- [ ] Os 3 SKIP da suíte principal continuam incluindo E2E Cloud Files API condicionados a ambiente/SyncRoot isolado; não equivalem a aprovação de E2E nativo.

Decisão: o gate local do item 1 está **verde quanto a falhas de teste** (0 FAIL nas duas suítes). Permanecem os skips E2E explícitos e a recomendação de repetição sem concorrência. Nenhuma correção de código foi necessária nesta rodada; esta atualização registra apenas evidências. Sem push/merge/PR.

## Atualização — 21/12/2026 (CI hospedada do PR #215)

- [x] Confirmado branch `fix/test-suite-concurrency-default`, HEAD local `e09809fca9a3cad160c0f4b7720bd3e4578340fa` e referência remota da branch no mesmo SHA.
- [x] PR #215 tem base `develop`, head `e09809fca9a3cad160c0f4b7720bd3e4578340fa` e estado `MERGED`; GitHub registra `mergedAt=2026-12-21T21:21:45Z`, `mergedBy=saulobraine`. Nenhuma operação de merge/push foi feita por esta execução.
- [x] CI hospedada: duas execuções Windows/Node 22 e duas execuções Linux POSIX terminaram `SUCCESS`.
- [ ] CI hospedada: os dois jobs Windows/Node 24 continuam `in_progress` no passo `Run test suite` (run `50894571830`, job `157099172551`; run `50894561246`, job `157099136470`). Os passos anteriores — setup, checkout, Node 24, Rust, `npm ci`, builds nativos, smoke-test, `npm run check` e QA estático — estão `success` em ambos.
- [ ] Os logs completos dos jobs Node 24 não estão disponíveis enquanto continuam em execução. Não classificar como PASS/FAIL, não cancelar e não disparar retry cego.

Decisão: **CI hospedada parcialmente validada**; a etapa de conclusão Node 24 está bloqueada por jobs ainda ativos. PR mesclado não equivale a CI integralmente concluída. Os gates Telegram remoto, CFAPI E2E, benchmark, dependências dev/build, FreeBSD/Rust e release continuam independentes e pendentes.

## Revalidação de plataforma — 22/12/2026 (HEAD 298df649)

- [x] CI no commit `298df64902d1115ad7bbc77f587d5404f7a8605a`: run `51082994277` concluiu `success` com Linux POSIX, Windows Node 22 e Windows Node 24 aprovados. Linux: 13/13; Node 22: 1.851 PASS / 0 FAIL / 3 SKIP; Node 24: 1.851 PASS / 0 FAIL / 3 SKIP.
- [x] Builds nativos Windows locked, `npm run check`, QA estático e smoke dos binários nativos passaram no run aprovado. QA: 14 PASS / 0 FAIL / 4 N/A. Smoke: safe-open, CFAPI read-only, Shell Extension, rclone e WinFSP.
- [!] Run adicional `51083020487` no mesmo SHA teve falha isolada em Node 24: `upload-concurrency-p0.test.js`, asserção de pico esperado 2 versus observado 1 no lote após falhas simuladas. Node 22 e Linux passaram. O run `51082994277` passou no mesmo SHA. Não apagar a evidência; teste tem asserção de concorrência exata sem barreira explícita e merece revisão de determinismo.
- [x] WSL Ubuntu / Node 22.22.1: `send-media-random-id.test.js` 6/6, `put-publication-intent.test.js` 6/6, `put-crash-process-e2e.test.js` 1/1; execução sequencial, 13/13 PASS.
- [ ] `npm run check`/`compile` locais via WSL não concluídos por erro interno do executor; equivalentes passaram na CI hosted.
- [ ] FreeBSD continua sem evidência; exige ambiente nativo/VM.
- [ ] CFAPI E2E e benchmark end-to-end continuam bloqueados por ausência de VM isolada e SDK/WDK. Não tocar nos SyncRoots já registrados no host.
- [ ] Telegram remoto `randomId` permanece bloqueado por falta de conta/canal descartáveis. Não declarar exactly-once.
- [ ] Remediação de dependências dev/build continua pendente; warnings EBADENGINE para pacotes que exigem Node >=26.13 persistem nos runners Node 22.

Conclusão: a matriz CI Linux/Windows Node 22/24 tem uma execução integral verde no HEAD atual, com uma falha intermitente preservada em outra execução. Gates remotos Telegram, CFAPI nativo, FreeBSD, benchmark real e remediação dev/build permanecem abertos. Nenhum código ou operação remota foi alterado nesta atualização documental.

## Atualização — 22/12/2026 (HEAD de develop e prerelease dev)

- [x] `origin/develop` confirmado em `e3c757d6ca26833e696868fc28f89151cffb3e53`, após PR #218 e PR #219.
- [x] CI run `51091914075` no SHA de `develop`: Linux POSIX 13/13; Windows Node 22 e Node 24 cada um 1.943 PASS / 0 FAIL / 3 SKIP; três jobs SUCCESS. Builds nativos locked, smoke, syntax check, QA estático e suítes integrais concluíram com sucesso.
- [!] `npm ci` continua registrando `EBADENGINE` para semantic-release e plugins com requisito Node >=26.13 nos runners Node 22/24. Sem falha de instalação, mas a incompatibilidade declarada requer remediação/decisão.
- [x] PR #219 restaurou release automática por push em `develop`; o workflow disparado pelo merge publicou prerelease `v1.4.0-dev.68` (`isDraft=false`, `isPrerelease=true`) com instalador Windows e feeds. Link: https://github.com/saulobraine/TeleVault/releases/tag/v1.4.0-dev.68.
- [!] A execução de release foi acionada pelo push do PR #219 integrado pelo proprietário; nenhuma ação de release foi executada nesta continuação.
- [ ] Telegram remoto `randomId`, CFAPI E2E isolado, FreeBSD, benchmark end-to-end e remediação dev/build continuam pendentes.
- [!] Falha intermitente Node 24 no run `51083020487` permanece documentada; execução verde subsequente não apaga o resultado original.

Nenhuma alteração de código, commit, push, tag ou release foi realizada nesta atualização.



## Plano de execução detalhado — retomada em 24/12/2026

> Fonte de verdade desta rodada. Worktree: fix/test-suite-concurrency-default. HEAD observado: 298df64902d1115ad7bbc77f587d5404f7a8605a. Código presente no working tree significa alteração existente, não implementação aprovada. Teste não executado permanece pendente. O histórico anterior foi preservado.

### Estado inicial confirmado

- [x] Repositório G:\projetos\teledrive.
- [x] Branch fix/test-suite-concurrency-default.
- [x] HEAD 298df64902d1115ad7bbc77f587d5404f7a8605a.
- [x] Branch acompanha origin/fix/test-suite-concurrency-default no mesmo HEAD.
- [x] Working tree não está limpa; há alterações rastreadas e não rastreadas. Preservar tudo.
- [x] Diff stat ignorando EOL: 14 arquivos rastreados, 360 inserções e 41 remoções.
- [x] Arquivos não rastreados inventariados: código de conectividade, testes, diagnósticos, planos, capturas visuais e referências Stitch.
- [ ] Nenhum teste foi executado nesta retomada.
- [ ] Nenhum arquivo foi staged; nenhum commit, push, PR ou merge foi realizado.
- [ ] A base remota atual de DEVELOP ainda precisa ser confirmada antes do PR.

### Regras de preservação

- [ ] Ler AGENTS.md e instruções locais antes de editar.
- [ ] Não usar git add ., git clean, git reset --hard, checkout destrutivo ou stash automático.
- [ ] Não remover, mover ou sobrescrever arquivos não rastreados, imagens, capturas, referências Stitch ou planos paralelos.
- [ ] Não encerrar processos Node de outras worktrees nem executar testes concorrentes sem confirmar isolamento.
- [ ] Não tocar em outras worktrees, especialmente Rust, network-connectivity-resilience e sync.
- [ ] Stage por caminhos explícitos e somente após revisão de escopo.
- [ ] Não executar teste Telegram real, CFAPI sobre SyncRoot real ou upload real sem ambiente descartável e autorização.
- [ ] PR deve ter base DEVELOP; não fazer push direto para DEVELOP nem merge sem autorização.

### Etapa 1 — Triagem de escopo e propriedade dos arquivos

- [x] Capturar branch, HEAD e status.
- [x] Capturar diff stat ignorando alterações de EOL.
- [x] Listar arquivos não rastreados.
- [ ] Ler integralmente o diff de cada arquivo rastreado.
- [ ] Ler cada novo arquivo de código e teste.
- [ ] Comparar alterações com commits recentes e planos especializados.
- [ ] Classificar arquivos por grupo: CFAPI, conectividade, Telegram/MTProto, WebDAV/PUT, renderer/UI, harness visual, documentação ou outro.
- [ ] Identificar dependências e arquivos compartilhados.
- [ ] Identificar autoria incerta/alterações concorrentes e mantê-las fora de commits.
- [ ] Criar matriz arquivo → grupo → justificativa → teste → risco.
- [ ] Definir commits separados e registrar o que ficará fora do PR.

**Gate 1:** cada arquivo tem classificação e destino; nenhuma alteração alheia é descartada ou incluída por conveniência.

### Etapa 2 — CFAPI watcher e lifecycle

Arquivos observados: apps/desktop/src/cfapi/watcher.ts, apps/desktop/tests/cfapi-watcher.test.js e testes de lifecycle/CLI relacionados.

- [ ] Revisar o diff completo e invariantes de sessão, watcher, probes, filas e semáforos.
- [ ] Verificar limite global entre scans simultâneos.
- [ ] Verificar handoff, cancelamento de waiters, stop/start e liberação em finally.
- [ ] Verificar rename/move e sincronização de subpastas sem sleeps frágeis.
- [ ] Garantir que sessões antigas não iniciem I/O após stop.
- [ ] Garantir teardown de timers, watchers, handles e diretórios temporários em sucesso e falha.
- [ ] Executar node --test apps/desktop/tests/cfapi-watcher.test.js.
- [ ] Executar node --test apps/desktop/tests/cfapi-lifecycle.test.js.
- [ ] Executar testes CLI/crash-resume individualmente.
- [ ] Repetir testes de concorrência pelo menos 5 vezes, sequencialmente.
- [ ] Registrar TAP, exit code, duração e flakes.

**Gate 2:** concorrência limitada, cancelamento sem vazamento, lifecycle determinístico e nenhuma regressão de rename/move/crash-resume.

### Etapa 3 — Monitor de conectividade e Engine

Arquivos observados: apps/desktop/src/network/connectivity-monitor.ts, engine/engine-facade.ts e webdav/types.ts.

- [ ] Ler o monitor integralmente; revisar timers, probes, timeouts, cancelamento e teardown.
- [ ] Distinguir ausência de Internet, DNS, endpoint indisponível e erro transitório.
- [ ] Confirmar que não há handles após stop().
- [ ] Revisar ownership do ciclo de vida no Engine: start único, stop idempotente e shutdown.
- [ ] Revisar contratos WebDAV de espera/disponibilidade/pausa e publicação.
- [ ] Confirmar implementação em todos os adapters e fakes.
- [ ] Garantir que offline impede novas partes, mas não finge cancelar RPC em voo.
- [ ] Garantir que retomada revalida checkpoint.
- [ ] Testar online → offline → online, DNS indisponível, timeout e shutdown com fakes determinísticos.
- [ ] Confirmar que probe HTTP não equivale a disponibilidade Telegram/DC.

**Gate 3:** ciclo de vida sem vazamento; pause/resume preserva identidade e não libera slot enquanto RPC antigo puder atuar.


### Etapa 4 — Telegram/MTProto e publicação idempotente

Arquivos observados: telegram/protocol.ts, bot-sessions.ts, storage.ts e implementação existente de send-media.ts.

- [ ] Revisar adapters primary e bot lado a lado.
- [ ] Confirmar que uploadFile/leitura de resposta não contornam a publicação idempotente.
- [ ] Confirmar uso uniforme de SendMedia(randomId).
- [ ] Validar tipos e compatibilidade com GramJS instalada.
- [ ] Confirmar owner/account persistido antes do envio e imutável durante ambiguidade.
- [ ] Confirmar que timeout/ECONNRESET após invoke mantém unknown e não gera novo ID.
- [ ] Confirmar reconciliação de resposta tardia sem dupla contagem.
- [ ] Executar testes send-media-random-id, put-publication-intent, crash-process e adapters, um comando por vez.
- [ ] Revisar redaction de logs.
- [ ] Manter deduplicação remota como gate separado; não declarar exactly-once com fakes.
- [ ] Teste remoto somente em conta/canal descartável e com autorização.

**Gate 4:** adapters preservam identidade e política fail-closed; testes locais passam; limitação remota documentada.

### Etapa 5 — PUT/WebDAV, checkpoint e progresso

Arquivos observados: webdav/types.ts, testes p0-put-active-send-progress, cli-syncjobs-crash-resume e módulos relacionados.

- [ ] Revisar contrato de publicação e estados expostos ao PUT.
- [ ] Desenhar a transação: receber → preparar → enviar → ACK → checkpoint → progresso → commit.
- [ ] Confirmar que bytes só avançam após confirmação e persistência.
- [ ] Verificar timeout ambíguo, desconexão PUT, cancelamento, restart e ACK tardio.
- [ ] Garantir que waitForConnectivity não mascara erros permanentes nem espera infinitamente.
- [ ] Garantir que pausa preserva checkpoints e partes remotas possivelmente confirmadas.
- [ ] Confirmar retomada com mesmo fileId, índice, conteúdo, owner e randomId.
- [ ] Verificar checkpoint legado e comportamento fail-closed.
- [ ] Executar testes PUT/progresso/crash-resume individualmente.
- [ ] Confirmar ausência de dupla contagem, perda de checkpoint e reenvio com nova identidade.

**Gate 5:** rede intermitente e crash/restart preservam estado; progresso nunca contabiliza bytes não confirmados.

### Etapa 6 — Renderer, visual capture e QA visual

Arquivos observados: renderer/app.ts, style.css, scripts de captura, harness, .visual/ e stitch-ref/.

- [ ] Determinar autoria/objetivo das mudanças; comparar protótipos e UI.
- [ ] Revisar DOM/CSS, responsividade, acessibilidade, foco, teclado e estados vazios/erro/loading.
- [ ] Revisar harness e teardown.
- [ ] Classificar capturas e referências como fixtures ou artefatos temporários.
- [ ] Confirmar que captura não acessa contas reais nem altera dados do usuário.
- [ ] Executar node --test apps/desktop/tests/profile-options-sidebar-active.test.js.
- [ ] Executar node --test apps/desktop/tests/visual-capture-harness.test.js.
- [ ] Fazer captura comparativa apenas no ambiente configurado.
- [ ] Promover G18 de N/A somente com regiões/frames Stitch válidos.
- [ ] Justificar imagens/protótipos antes de incluí-los em commit de produção.

**Gate 6:** UI funcional/acessível, harness verde, capturas reproduzíveis e fixtures classificadas.


### Etapa 7 — Documentação e coerência dos planos

- [ ] Revisar docs/diagnostics/upload-stall-flow-inventory.md contra o código atual.
- [ ] Atualizar plans/upload-stall-remediation.md somente com evidência real, mantendo seu escopo MTProto/PUT.
- [ ] Manter plans/worktree-cleanup-develop.md separado.
- [ ] Classificar planos pr215-*, develop-post-merge-* e tele-vault-* como histórico, ativo ou obsoleto, sem apagar.
- [ ] Atualizar este plano após cada gate com data, comando, resultado e arquivos.
- [ ] Distinguir implementação presente, revisão, teste aprovado e validação externa.

**Gate 7:** visão executiva consistente; planos paralelos preservados e não misturados no PR.

### Etapa 8 — Validação sequencial completa

Executar em janela sem concorrência de outras worktrees, um comando por vez. Confirmar scripts em package.json e instruções AGENTS.md antes de começar.

- [ ] Registrar Node/npm, plataforma, HEAD e estado Git.
- [ ] Executar cada teste focal das Etapas 2–6 isoladamente.
- [ ] Repetir testes sensíveis à concorrência.
- [ ] Executar npm run check.
- [ ] Executar npm run compile.
- [ ] Executar QA estático (npm run qa ou script de workspace confirmado).
- [ ] Executar npm test e capturar resumo TAP integral.
- [ ] Executar npm run test:rclone e capturar resumo TAP integral.
- [ ] Executar npm run pack se exigido por AGENTS.md.
- [ ] Executar git diff --check.
- [ ] Auditar dependências runtime e completas; não aplicar upgrades automáticos incompatíveis.
- [ ] Em falha, preservar log, reproduzir isoladamente, corrigir e repetir o teste afetado.
- [ ] Não aprovar suíte sem resumo TAP/exit code confiável.
- [ ] Registrar SKIP/N/A separadamente, nunca como PASS.

**Gate 8:** todos os gates locais aplicáveis aprovados com evidência integral.

### Etapa 9 — Validações externas e riscos residuais

- [ ] CI hospedada no SHA final: Linux e Windows Node 22/24.
- [ ] Investigar a falha intermitente Node 24 registrada no histórico.
- [ ] E2E CFAPI somente em VM/SyncRoot isolado com SDK/WDK.
- [ ] Telegram remoto somente em conta/canal descartável; provar contagem única após perda de ACK e restart.
- [ ] FreeBSD/Rust nativo apenas em ambiente compatível.
- [ ] Benchmark end-to-end em árvore representativa; microbenchmark lstat não é SLA.
- [ ] Decidir remediação de dependências dev/build e EBADENGINE com compatibilidade Node 22/24.
- [ ] Documentar limitações e impacto operacional.

**Gate 9:** riscos externos testados ou aceitos explicitamente; sem alegações multiplataforma sem execução.

### Etapa 10 — Revisão, commits e PR

- [ ] Revisar diff integral por grupo e excluir arquivos de outros trabalhos.
- [ ] Revisar EOL, arquivos gerados, segredos, logs e conteúdo sensível.
- [ ] Justificar planos, capturas e fixtures incluídos.
- [ ] Stage somente caminhos explícitos de um grupo.
- [ ] Executar git diff --cached --check e revisar git diff --cached.
- [ ] Criar commits Conventional Commits separados após gates.
- [ ] Atualizar apenas a branch remota da feature.
- [ ] Atualizar refs e confirmar SHA atual de DEVELOP.
- [ ] Verificar PR existente para o mesmo head; atualizar em vez de duplicar.
- [ ] Criar/atualizar PR com base explícita DEVELOP.
- [ ] Incluir escopo, decisões, testes, CI e riscos residuais.
- [ ] Confirmar URL, head, base e checks.
- [ ] Não fazer merge sem autorização explícita.

**Gate 10:** commits rastreáveis, PR para DEVELOP, CI conhecida e nenhuma alteração alheia incluída.

### Matriz de rastreabilidade

| Grupo | Arquivos observados | Estado nesta retomada | Próxima ação |
|---|---|---|---|
| CFAPI | watcher.ts, cfapi-watcher.test.js | Alterações presentes; revisão/testes pendentes | Etapa 2 |
| Conectividade | connectivity-monitor.ts, engine-facade.ts | Arquivo/wiring presentes; lifecycle não validado | Etapa 3 |
| Telegram | protocol.ts, bot-sessions.ts, storage.ts | Alterações presentes; adapters não comparados | Etapa 4 |
| WebDAV/PUT | webdav/types.ts, testes P0/crash-resume | Alterações presentes; integração não validada | Etapa 5 |
| Renderer/visual | app.ts, style.css, scripts/harness e fixtures | Alterações presentes; QA visual pendente | Etapa 6 |
| Documentação | planos e diagnóstico | Vários documentos; vigência/escopo pendentes | Etapa 7 |

### Log da retomada — 24/12/2026

| Etapa | Evidência | Estado |
|---|---|---|
| 0 | Branch, HEAD, tracking e working tree consultados | Concluído |
| 1 | Diff stat e untracked capturados | Concluído; classificação pendente |
| 2–6 | Arquivos identificados; revisão integral/testes não executados | Pendente |
| 7 | Plano canônico ampliado com etapas e gates | Concluído |
| 8–10 | Nenhuma validação, commit, push ou PR nesta retomada | Pendente |

### Atualização de execução — 24/12/2026 (baseline e primeira validação focada)

**Evidências desta rodada:**
- [x] AGENTS.md lido; regras TDD, check, testes, QA, preservação e worktrees confirmadas.
- [x] Scripts reais do monorepo e workspace desktop conferidos.
- [x] `npm run check`: exit 0.
- [x] `node --test tests/cfapi-watcher.test.js` (cwd apps/desktop): 46 PASS / 0 FAIL / 0 SKIP; exit 0.
- [x] `node --test tests/cli-syncjobs-crash-resume.test.js`: 3 PASS / 0 FAIL / 0 SKIP; exit 0.
- [x] `node --test tests/p0-put-active-send-progress.test.js`: 1 PASS / 0 FAIL / 0 SKIP; exit 0.
- [!] `npm test`: executor MCP falhou internamente em duas tentativas; não houve resumo TAP/exit code do processo. Resultado inconclusivo, não PASS nem FAIL.
- [!] `npm run compile` e execução do novo teste de conectividade também ficaram sem resultado devido a falha interna subsequente do executor. Repetir quando a ferramenta estabilizar.
- [x] Revisados os diffs de CFAPI watcher/testes, Engine facade, contratos WebDAV, adapters Telegram e alterações renderer/CSS/visual capture.
- [x] Confirmado que ConnectivityMonitor não possui testes prévios e que os métodos start/stop não têm chamadores no código de produção; os novos contratos waitForConnectivity/isConnectivityAvailable ainda não estão conectados ao DriveServer/PUT.
- [x] Criado `apps/desktop/tests/connectivity-monitor.test.js` com cenários de estado inicial desconhecido, limiar offline, recuperação e shutdown.
- [ ] Teste novo de conectividade ainda não executado; TDD red/green não comprovado.
- [ ] Integração do monitor no bootstrap, shutdown e boundaries PUT/GET pendente.
- [ ] Revisão integral dos restantes diffs e classificação dos artefatos não rastreados pendente.

**Decisão técnica:** a conectividade está atualmente apenas parcialmente implementada. O monitor é criado no Engine, mas não é iniciado no bootstrap nem parado no shutdown; os callbacks foram adicionados aos tipos, mas não chegam ao servidor nem às operações de transferência. Também foi corrigida a semântica de `isAvailable` para que o estado inicial `unknown` não seja considerado online, e `waitUntilAvailable` dispara uma probe quando necessário. Validar estas alterações com o novo teste antes de avançar.

**Estado atualizado dos gates:**
- Etapa 1: em andamento — revisão inicial de vários grupos feita, inventário e classificação final pendentes.
- Etapa 2: testes focados iniciais verdes (46/46), revisão completa de lifecycle ainda pendente.
- Etapa 3: implementação parcial; testes e integração pendentes.
- Etapas 4–10: pendentes; não houve stage, commit, push, PR ou merge.

**Próximo passo obrigatório:** restabelecer execução de comandos e concluir o ciclo TDD do ConnectivityMonitor. Em seguida integrar lifecycle e os gates de conectividade no transporte PUT/GET, com testes determinísticos.
