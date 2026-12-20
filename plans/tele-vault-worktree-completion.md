# Plano de conclusão do worktree — TeleVault

Data: 2026-12-20
Branch: `fix/test-suite-concurrency-default`
HEAD de referência: `9de377b` (base limpa desta rodada)
Estado: Em execução; journal por parte e lock multi-processo implementados. Lock Windows validado por teste entre processos; implementação Linux/FreeBSD adicionada, ainda sem execução nativa nesta rodada. Suíte completa inconclusiva por timeout; validação remota Telegram segue pendente.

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
- [x] Cobrir retomada com checkpoint `committed` preservado após falha de limpeza pós-commit: o retry restaura a parte persistida e não chama `SendMedia` novamente (`put-publication-intent.test.js`).
- [ ] E2E de processo completo interrompido entre `IndexStore.putFile` persistido e remoção do checkpoint; o teste acima cobre a fronteira de retomada no uploader, mas não simula encerramento abrupto do processo nem persistência/reload do índice.
Aceite parcial: estados e recuperação do `msgId` confirmado estão implementados; crash entre commit do índice e remoção do checkpoint, lock multi-processo e prova remota do `randomId` permanecem pendentes.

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
- [ ] Coordenar lock entre processos distintos; o lock atual é deliberadamente process-local.
- [ ] Validar deduplicação remota em sessão/canal Telegram isolado; sem isso, não declarar exactly-once.
Aceite parcial: mesmo ID em retries/restarts simulados e exclusão concorrente same-process; confirmação remota e coordenação entre processos ainda pendentes.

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
- [ ] Concorrência entre processos distintos permanece pendente (lock process-local). Não adicionar remoção automática de lock órfão sem primitiva atômica contra PID reuse/TOCTOU; falhar fechado é preferível a permitir dois publicadores.
- [ ] Teste real em sessão Telegram isolada/canal de teste; credenciais fora do chat.
- [x] Testes existentes validam SHA-256/fingerprint após retomada; falta teste real end-to-end do `SendMedia(randomId)`.
- [x] Não usar perfil pessoal nem registrar SyncRoot real.
Aceite: testes passam; teste real confirma integridade/ausência de duplicação ou limitação é bloqueio explícito.

### F5 — CFAPI, QA e desktop
- [x] Suíte completa com concorrência 4: `npm test` exit 0 nesta rodada; saída não preservou contagem final. Última contagem anterior: 1.832 PASS / 0 FAIL / 3 SKIP.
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
- [x] Rodar `npm run check` (PASS), `npm run compile` (PASS), `npm test` (exit 0; contagem não revalidada), `put-publication-intent.test.js` (5/5), QA estático (17 PASS / 0 FAIL / 1 N/A) e `git diff --check` (PASS). Pack não foi reexecutado nesta rodada. Smoke Telegram/CFAPI real continua pendente.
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
| F1 — Journal/identidade | Partial | Checkpoint atômico e journal por parte (`prepared/sending/unknown/confirmed/committed`); `randomId` derivado de `fileId + partIndex`; `confirmed` recupera `msgId` após crash sem novo SendMedia; checkpoint `committed` preservado após falha de limpeza é retomado sem novo RPC (teste focado 5/5). Lock do mesmo caminho no processo evita corrida local. Checkpoint corrompido falha fechado; checkpoint legado incompleto bloqueia retry. Falta lock entre processos e E2E de encerramento abrupto com reload do índice persistido. |
| F2 — Publicação idempotente | Implemented-not-validated | Adaptador `_fileToMedia → Api.messages.SendMedia(randomId)` integrado em primary/bots; callbacks persistem `sending/unknown/confirmed`; IDs inválidos rejeitados; resultado ambíguo preserva testemunha. Testes `send-media-random-id` (6/6), `put-publication-intent` (5/5 nesta rodada: retry, confirmed-crash recovery, committed-checkpoint recovery e concorrência), `index-backup-publication-id` (2/2), `p0-send-media-transient-error-text` (6/6), `p0-upload-ambiguous-owner` (2/2), `bot-pool-preferred-owner` (3/3). Falta confirmar deduplicação remota em Telegram real. |
| F3 — Recuperação/conectividade | Partial | Checkpoint persistido antes da publicação, mesma identidade em retry/restart simulado, validação de partes remotas e cancelamento rechecado após `channelFor`/preparação. Monitor geral de conectividade permanece isolado no worktree `network-connectivity-resilience`. |
| F4 — Integração | Partial | `npm test` exit 0 nesta rodada (contagem final não capturada); `send-media-random-id` cobre InputFile/InputFileBig/CustomFile e ordem dos estados; `put-publication-intent` 5/5 cobre retry, confirmed-crash recovery, committed-checkpoint recovery e concorrência same-process. Falta teste com Telegram real isolado e lock multi-processo. |
| F5 — CFAPI/QA | Partial | `npm test` exit 0; QA nesta rodada: 17 PASS / 0 FAIL / 1 N/A (G18 sem frames Stitch). E2E CFAPI continua SKIP por exigir `TELEVAULT_CFAPI_E2E=1` e SyncRoot Windows isolado; smoke rclone/WebDAV pendente. |
| F6 — Segurança/release | Partial | `npm run pack` PASS em segunda execução; primeira execução teve ENOENT transitório ao renomear `electron.exe`, a repetição empacotou `TeleVault.exe` e aplicou Fuses. Auditoria completa baseline: 23 moderate / 2 high em dependências dev/build; runtime 0. |
| F7 — Revisão/entrega | Partial | Commit `8000f91` (`test(upload): cover committed checkpoint recovery`) registra o teste e o plano atualizado. Branch `fix/test-suite-concurrency-default`. `npm run check`, `npm run compile`, `npm test` (exit 0), QA (17/0/1 N/A), teste focado (5/5) e `git diff --check` aprovados. Pack não reexecutado. Sem push/merge; validação remota Telegram/CFAPI e lock multi-processo continuam fora do aceite desta rodada. |

Estados permitidos: Completed, Partial, Blocked, Implemented-not-validated, Planned.

**Próxima etapa:** validar `randomId` em sessão/canal Telegram isolado (sem credenciais no chat), executar suíte completa com tempo suficiente e testar crash entre commit do índice e remoção do checkpoint. O lock multi-processo foi implementado; falta exercitar a implementação Linux/FreeBSD em runner nativo.

## Atualização — 20/12/2026 (lock de publicação multi-processo)

Estado desta rodada: **Implemented-not-validated / bloqueado para commit**.

- [x] Implementada API assíncrona `UploadCheckpointStore.acquireOperationLock` e integração no ciclo de vida do PUT; o lock é liberado no `finally`.
- [x] Adicionado teste com dois processos: o segundo processo é recusado com `EUPLOADINPROGRESS`; após encerrar abruptamente o processo proprietário, um novo processo consegue recuperar o lock.
- [x] Validações executadas: `npm run check` PASS; `npm run compile` PASS; `node --test apps/desktop/tests/put-publication-intent.test.js` PASS (6/6); `git diff --check` PASS.
- [ ] Não executar commit ainda: a recuperação de lock órfão atual usa PID + timestamp e renomeia o lock canônico após leitura/verificação. A janela entre a última verificação e o `rename` permite que dois recuperadores concorrentes disputem o lock; um recuperador atrasado pode renomear um lock recém-adquirido por outro processo. A checagem de PID também não é prova de identidade do processo devido a possível reutilização de PID.
- [ ] Substituir o protocolo de arquivo/PID por primitiva kernel mantida por processo auxiliar (Windows named mutex; POSIX `flock`) ou mecanismo equivalente com aquisição/liberação atômica e recuperação automática pelo SO.
- [ ] Adicionar teste de concorrência entre múltiplos recuperadores e teste de encerramento do processo auxiliar; executar a suíte completa depois da correção.
- [ ] Revalidar o diff integral e só então criar commit com stage explícito dos três arquivos WebDAV.

O worktree Rust permanece separado e inalterado. Nenhum push foi realizado.

## Atualização — 20/12/2026 (lock multi-processo por primitiva do SO)

Esta seção substitui a avaliação anterior de lock por PID/timestamp. O protocolo de arquivo com recuperação por idade foi removido.

- [x] Aquisição normal usa criação atômica por hard-link de um token exclusivo; o token contém PID, nonce aleatório e timestamp para detectar owner encerrado.
- [x] Windows: a recuperação de lock órfão é serializada por named mutex `Local\\TeleVaultUploadRecovery_<sha256>` mantido por processo PowerShell.
- [x] Linux/FreeBSD: a recuperação de lock órfão é serializada por `flock -n` mantido por processo auxiliar.
- [x] Dentro do mutex de recuperação, o processo relê e compara o token observado, confirma que o PID está morto e renomeia o lock canônico uma única vez; depois nunca toca novamente no caminho canônico.
- [x] PID reutilizado ou estado ilegível falha fechado (pode atrasar recuperação, mas não rouba lock de processo vivo); recuperadores concorrentes são serializados pelo mutex do SO.
- [x] Falha de spawn/saída inesperada/plataforma sem implementação falha fechada com `EUPLOADLOCKUNAVAILABLE`; lock ocupado retorna `EUPLOADINPROGRESS`.
- [x] Teste de processos independentes valida exclusão, bloqueio do segundo owner, recuperação após crash e quatro recuperadores concorrentes com exatamente um novo owner.
- [x] Teste de concorrência same-process continua validando falha fechada antes de qualquer publicação.
- [x] EOL normalizado para LF nos arquivos editados; diff revisado sem churn de arquivo inteiro.
- [x] `npm run check` PASS; `npm run compile` PASS; `node --test apps/desktop/tests/put-publication-intent.test.js` PASS (6/6); QA estático PASS (17 PASS, 0 FAIL, 1 N/A); `git diff --check` PASS.
- [ ] `npm test` excedeu o timeout de 1.800s; houve grande quantidade de testes passando na saída, mas sem resumo final. Resultado global permanece inconclusivo, não PASS. Resultado global permanece **inconclusivo**, não PASS.
- [ ] Telegram real com sessão/canal isolado e deduplicação remota de `randomId` continuam pendentes.
- [ ] E2E CFAPI gated e smoke rclone/WebDAV continuam pendentes.
- [ ] macOS e outras plataformas fora de Windows/Linux/FreeBSD falham fechadas; adicionar primitiva nativa suportada antes de declarar suporte multi-processo nelas.

Decisão: implementação e testes focados estão aprovados para commit; a suíte completa e integrações reais continuam como gates de conclusão do worktree. Não promover exactly-once sem prova remota. Nenhum push/merge realizado.

**Correção de desenho:** o mutex/flock não é mantido durante o upload normal. O lock normal é o token atômico; a primitiva do SO é usada somente para serializar o resgate de token cujo PID proprietário já morreu. Isso evita o custo de um helper por upload e impede que recuperadores simultâneos removam o lock do novo owner.
