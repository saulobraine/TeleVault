# Plano de conclusão do worktree — TeleVault

Data: 2026-12-20  
Branch: `fix/test-suite-concurrency-default`  
HEAD de referência: `6afe73b`  
Estado: Planejado; nenhuma implementação iniciada por este plano.

## Objetivo

Concluir o worktree com segurança de upload Telegram/MTProto, retomada após falhas, integração, qualidade e empacotamento. Código sem validação será marcado como **Implemented-not-validated**, nunca como concluído.

## Diagnóstico inicial
- [x] Branch/HEAD confirmados; working tree limpa.
- [x] Commits recentes cobrem cancelamento, timeouts ambíguos, fingerprint integral, identidade do arquivo aberto e verificação de checkpoint.
- [x] GramJS instalado: `telegram@2.26.22`.
- [x] `AGENTS.md` lido: gates `npm run check`, `npm test`, `npm run qa`.
- [x] `src/telegram/upload.ts` e `node_modules/telegram/client/uploads.js` inspecionados.
- [x] GramJS `sendFile` cria `messages.SendMedia` internamente e não expõe `randomId` em sua API pública.
- [x] Há fallback em `uploadFile` que chama `sendFile` diretamente; deve usar a mesma política.
- [x] Confirmar refs/worktrees/stashes e executar baseline atual; há muitas worktrees auxiliares ativas, todas mantidas intocadas.
- [x] Mapear caminhos principais e fallback: `_sendMedia` usa `client.sendFile`; caminho de upload sequencial após falha paralela chama `sendFile` diretamente; bot pode cair para primary em `BOT_ADMIN_ERR`.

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

Separar upload de bytes (partes MTProto, fingerprint, checkpoint) de publicação da mídia (RPC `messages.SendMedia` com identidade idempotente persistida).

Fluxo: `UploadParts → ValidateCheckpoint → PrepareMedia → PersistPublicationIntent → SendMedia(randomId estável) → PersistRemoteMessage → CommitIndex → ClearJournal`.

Não presumir que `randomId` pode ser passado a `sendFile`. Avaliar camada explícita com TL, `UploadMedia` e `SendMedia`, cobrindo `InputFile`/`InputFileBig`, caption, peer e owner. Confirmar tipos `long` e semântica de deduplicação do Telegram. Se exactly-once não puder ser provado, manter estado `unknown`, reconciliar ou bloquear reenvio; não prometer garantia inexistente. Journal atômico/versionado, sem segredos ou chaves em claro.
## Fases

### F0 — Baseline e inventário
- [x] `git status --short --branch`, `git log -10`, `git worktree list`, `git stash list` (inventário concluído; vários worktrees paralelos identificados).
- [x] Executar `npm run check`, `npm test`, `npm --workspace=apps/desktop run qa` (check PASS; 1.811 PASS / 0 FAIL / 3 SKIP; QA 17 PASS / 0 FAIL / 1 N/A).
- [x] Executar `npm audit --omit=dev` e `npm audit --json`; runtime: 0 vulnerabilidades; árvore completa: 23 moderadas e 2 altas (npm/tar).
- [x] Registrar PASS/FAIL/SKIP e duração: testes 84,8s; QA estático aprovado. `_sendMedia` (linha 417), `sendFile` (linhas 433 e 542), fallback/owner inspecionados; há envio direto fora do método comum, ponto crítico para F2.
Aceite: baseline reproduzível e inventário completo.

### F1 — Journal de publicação
- [ ] Definir estados `prepared`, `sending`, `confirmed`, `unknown`, `committed`.
- [ ] Definir chave estável por operação/conta/peer/arquivo e serialização MTProto `long`.
- [ ] Persistir intenção e ID antes do RPC.
- [ ] Escrita atômica, schema/versionamento, recuperação de corrupção e limpeza após commit confirmado.
- [ ] Migração para operações antigas; testes de contrato e crash/restart.
Aceite: journal sobrevive a crash e não gera nova identidade; corrupção não dispara retry.

### F2 — Publicação idempotente
- [ ] Adaptador explícito `UploadMedia → SendMedia` com ID persistido, após validar seam GramJS.
- [ ] Reutilizar identidade na recuperação.
- [ ] Cobrir `InputFile`, `InputFileBig`, documento, caption, peer e owner bot/primary.
- [ ] Eliminar bypass no fallback direto `sendFile`.
- [ ] Classificar sucesso confirmado, rejeição explícita/retry seguro e resultado ambíguo.
- [ ] Resultado ambíguo: reconciliar ou manter `unknown`; nunca criar novo ID.
- [ ] Não trocar de conta após resultado ambíguo.
- [ ] Testar timeout após aceitação remota, resposta perdida, restart e retry.
Aceite: nenhum retry automático com ID novo; principal e fallback usam a mesma política.

### F3 — Recuperação e conectividade
- [ ] Revisar retries de partes e publicação separadamente.
- [ ] Confirmar que timeout ambíguo interrompe fila.
- [ ] Confirmar fingerprint integral e vínculo ao mesmo arquivo aberto.
- [ ] Testar queda de rede, DNS indisponível, reconexão, latência, perda de resposta e restart.
- [ ] Validar partes remotas antes de confiar no checkpoint.
- [ ] Definir backoff, cancelamento, pausa/retomada sem busy-loop.
- [ ] Avaliar probe HTTPS/DNS como sinal de Internet, sem confundir com disponibilidade MTProto.
- [ ] Se monitor de conectividade pertencer a outro worktree, mantê-lo fora deste escopo.
Aceite: retomada previsível, sem sucesso falso ou reenvio cego; logs diagnosticáveis.

### F4 — Integração e testes
- [ ] Testes unitários determinísticos para journal, estados e adaptador.
- [ ] Integração com GramJS fake/transport seam; restart com diretório persistente.
- [ ] Concorrência: duas tentativas da mesma operação não publicam duas vezes.
- [ ] Teste real em sessão Telegram isolada/canal de teste; credenciais fora do chat.
- [ ] Validar SHA-256 após upload e retomada.
- [ ] Não usar perfil pessoal nem registrar SyncRoot real.
Aceite: testes passam; teste real confirma integridade/ausência de duplicação ou limitação é bloqueio explícito.

### F5 — CFAPI, QA e desktop
- [ ] Suíte completa com concorrência 4; investigar flakes.
- [ ] Dois E2E CFAPI somente com isolamento e pré-requisitos confirmados.
- [ ] Smoke rclone/WebDAV dedicado.
- [ ] G18 só PASS com frames/regiões Stitch reais; sem referência, N/A.
- [ ] Investigar warnings de listeners/localStorage com regressões.
- [ ] Revisar dependências duplicadas no pack.
Aceite: gates sem falhas; E2E seguro ou bloqueio documentado; nenhum PASS sem evidência.

### F6 — Segurança e release
- [ ] Investigar patches estáveis para `tar`, `semver`, `glob`, `minimatch` e semantic-release.
- [ ] Preservar Node 22/24; não adotar ferramentas que exijam Node 26 sem decisão.
- [ ] Não usar Electron Builder alpha em release.
- [ ] `npm audit --omit=dev` com zero vulnerabilidades.
- [ ] `npm run pack`; validar artefato Windows x64.
- [ ] Documentar vulnerabilidades dev/build remanescentes e motivo.
Aceite: build reproduzível, runtime limpo e riscos restantes explícitos.

### F7 — Revisão e entrega
- [ ] Revisar diff integral, arquivos gerados, EOL e ignorados.
- [ ] Rodar check, suíte, QA, auditorias, smoke tests aplicáveis, pack e `git diff --check`.
- [ ] Atualizar este plano com evidências e estado de cada requisito.
- [ ] Commits Conventional Commits pequenos após gates; stage explícito.
- [ ] Confirmar status, branch, HEAD e histórico.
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
| F1 — Journal | Partial | Contrato arquitetural definido; journal ainda não implementado. Operação precisa receber `operationId` durável do chamador: PUT tem identidade natural `fileId + partIndex`; backup do índice pode usar `revision`. Sem isso, gerar ID dentro de `uploadFile` não sobrevive a crash/retry. |
| F2 — Publicação idempotente | Partial | Fallback sequencial agora passa por `_sendMedia` (mesma fila/gate, classificação de resultado ambíguo e progresso); testes `upload-parts.test.js` (11/11) e `p0-upload-owner-peer-early.test.js` (2/2). Ainda falta journal e `randomId` durável comum a owner/primary. |
| F3 — Recuperação/conectividade | Partial | Checkpoint de partes e falha ambígua já existentes; fallback sequencial protegido por `_sendMedia`. Testes de rede/restart e integração com journal de publicação pendentes. Monitor geral de conectividade permanece isolado no worktree `network-connectivity-resilience`. |
| F4 — Integração | Planned | Pendente |
| F5 — CFAPI/QA | Planned | Pendente |
| F6 — Segurança/release | Planned | Pendente |
| F7 — Revisão/entrega | Planned | Pendente |

Estados permitidos: Completed, Partial, Blocked, Implemented-not-validated, Planned.

**Próxima etapa:** F1 — mapear `uploadFile` callers e derivar `operationId` estável de cada operação (PUT, backup de índice, sync/CLI), então implementar journal versionado e atômico antes de qualquer RPC `SendMedia`. Não gerar identidade dentro de `uploadFile` sem vínculo durável ao chamador.
