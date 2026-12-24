# Plano 16 — Integração do PR #236 e conclusão da fundação Rust

**Status:** ABERTO. PR draft, divergente de `develop`, com gates de integração, recuperação, Windows/MSVC e operação real pendentes.

**Branch:** `feat/rust-core-foundation`
**PR:** https://github.com/saulobraine/TeleVault/pull/236
**Base existente:** `develop` (não há ref remota `DEVELOP` na verificação).
**Última fotografia:** 2026-12-24; HEAD `a12b033194bdaf40bfdfa43c293a8892917ffb1b` (após validação sequencial desta execução).

Este plano complementa `plans/README.md` e as etapas 01–15. Os planos 10–15 continuam sendo a especificação técnica detalhada; este documento organiza a conclusão. Não autoriza merge, rebase, resolução de conflitos, ativação de flags, release ou remoção do fallback TypeScript.

## Regras de execução e evidência

- [x] Preservar alterações locais existentes; não descartar nem incorporar trabalho de outras worktrees.
- [x] Confirmar worktree, branch, HEAD, PR e branch-base efetiva.
- [x] Ler `AGENTS.md` integralmente.
- [x] Revisar os diffs locais dos três arquivos modificados.
- [ ] Antes de alterar lógica, ler integralmente arquivo-alvo e testes; seguir TDD vermelho → verde → refatorar.
- [x] Executar testes em sequência, um por vez, registrando comando, exit code e resumo.
- [x] Distinguir PASS, FAIL, BLOCKED, SKIP e N/A. Timeout/erro do executor não é PASS nem FAIL do teste.
- [ ] Não marcar item por intenção, código existente, teste preparado ou resultado histórico.
- [ ] Atualizar este plano e o plano do domínio após cada subetapa.
- [ ] Fazer stage somente de paths explicitamente revisados; nunca usar `git add .` ou `git add -A`.
- [ ] Commit, push, integração e merge exigem autorização explícita correspondente.

## Fotografia atual

### Git e PR
- [x] Worktree: `worktrees/rust-core-refactor`.
- [x] Branch: `feat/rust-core-foundation`.
- [x] HEAD validado: `a12b033194bdaf40bfdfa43c293a8892917ffb1b`.
- [x] `origin/develop`: `bf1f7c2c7a417439dbb221d4ab44804f96d93dc5`.
- [x] Merge-base: `47afecc23963db8aa5135ed38fe69ff017d0176b`.
- [x] Divergência: 185 commits exclusivos de `develop`, 60 exclusivos da branch.
- [x] PR #236: OPEN, DRAFT, base `develop`, head `feat/rust-core-foundation`, `mergeStateStatus=DIRTY`.
- [x] Verificação anterior identificou 81 paths alterados e conflitos textuais em `.github/workflows/ci.yml` e `.github/workflows/release.yml`.
- [ ] Recalcular divergência, paths e conflitos antes de integrar; números acima são fotografia, não estado permanente.
- [ ] Revisar semanticamente todos os overlaps com mudanças recentes de `develop`, inclusive sem conflito textual.

### Alterações locais preservadas
- [x] As alterações iniciais em `crates/core/tests/transfer_checkpoint_store.rs`, `plans/10-durable-checkpoints.md` e `plans/README.md` foram preservadas e estão no commit `a12b033`.
- [x] `git status --porcelain=v1` foi verificado após os testes; a única alteração local remanescente é este plano 16, editado para registrar a execução atual.
- [ ] Revalidar o diff deste plano antes de commit ou integração.
- [ ] Confirmar ownership/intenção antes de mover ou incluir alterações em commit.
- [ ] Não presumir que a atualização local deste plano faz parte do PR: permanece não commitada.

### Evidência de testes já disponível
- [x] `cargo fmt --all -- --check` aprovado nesta execução: exit code 0.
- [x] `cargo test --workspace --locked` aprovado nesta execução: exit code 0; todos os alvos do workspace concluídos sem falhas.
- [x] `cargo clippy --workspace --all-targets --locked -- -D warnings` aprovado nesta execução: exit code 0.
- [x] `npm run check` aprovado nesta execução: exit code 0.
- [x] `npm --workspace=apps/desktop run qa` aprovado nesta execução: 14 PASS, 4 N/A, 0 FAIL.
- [x] Teste direcionado `save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis`: 1 PASS, 0 FAIL nesta execução; o target `transfer_checkpoint_store` completo também passou com 13 testes no workspace.
- [~] Oito testes unitários individuais haviam passado em execução histórica; não foram repetidos individualmente nesta rodada. O workspace integral foi executado com sucesso.
- [x] `npm test` reexecutado integralmente nesta execução: exit code 0; 1.814 testes, 1.808 PASS, 0 FAIL, 6 SKIP; duração reportada pelo runner de 207,45 s. A tentativa histórica sem exit code continua sem valor de aprovação.
- [!] Build/smoke N-API real permanece bloqueado pela ausência de `cl.exe`/Visual Studio Build Tools no ambiente previamente verificado.
- [ ] Reexecutar gates na revisão final e obter logs/exit codes reproduzíveis após qualquer mudança funcional ou integração.
- [x] Executar os testes do crate `televault-node` e doctests do core dentro de `cargo test --workspace --locked` (9 testes N-API + 0 doctests; ambos sem falhas).
- [ ] Executar testes do addon N-API real; permanecem condicionados ao build Windows/MSVC.
- [x] Não usar resultados de commits anteriores como substitutos da validação do HEAD final.

---

## Etapa 0 — Preservação, ownership e baseline

**Objetivo:** estabelecer uma base segura antes de alterar código ou integrar a branch.

- [x] Confirmar worktree, branch e HEAD.
- [x] Confirmar estado do PR e branch-base efetiva.
- [x] Identificar alterações locais não commitadas.
- [x] Ler `AGENTS.md` integralmente.
- [x] Revisar diffs locais dos três arquivos modificados.
- [ ] Confirmar ownership de cada alteração local e de arquivos compartilhados com outras worktrees.
- [ ] Registrar hashes/status das worktrees que compartilham arquivos, sem alterá-las.
- [ ] Confirmar ausência de outros agentes/processos escrevendo nos arquivos-alvo.
- [ ] Criar inventário atualizado de arquivos exclusivos, overlaps e conflitos.
- [x] Executar `git diff --check` e registrar exit code após consolidar o plano (exit code 0).
- [x] Estabelecer baseline de testes do HEAD atual antes de mudanças funcionais (nenhum código de produção alterado nesta rodada).

**Saída:** inventário rastreável, ownership claro e nenhuma alteração local perdida/incluída por acidente.

## Etapa 1 — Reconciliar branch com DEVELOP sem perda de trabalho

**Objetivo:** reduzir divergência e resolver conflitos preservando a intenção das duas linhas de desenvolvimento.

### 1.1 Preparação e estratégia
- [ ] Atualizar referências remotas sem alterar arquivos de trabalho.
- [ ] Recalcular merge-base, commits exclusivos e arquivos alterados.
- [ ] Agrupar commits exclusivos da branch por domínio.
- [ ] Identificar commits exclusivos de `develop` que alteram contratos compartilhados.
- [ ] Comparar os 81 paths anteriormente observados com o conjunto atual.
- [ ] Classificar overlaps: textual, semântico, independente ou obsoleto.
- [ ] Definir estratégia merge/rebase conforme topologia e política do repositório.
- [ ] Apresentar plano de integração e riscos antes de executar.
- [ ] Não iniciar merge/rebase sem autorização explícita.

### 1.2 Workflows e configuração
- [ ] Resolver `.github/workflows/ci.yml` preservando jobs, matrizes, cache, permissões e gates válidos.
- [ ] Resolver `.github/workflows/release.yml` sem remover gates de segurança, assinatura, pack ou publicação.
- [ ] Conferir eventos push, pull_request, tags e releases.
- [ ] Conferir versões Rust, Node, MSVC e dependências.
- [ ] Validar sintaxe e execução em CI; YAML parseado sozinho não basta.
- [ ] Garantir cobertura de core, crate N-API, addon nativo, smoke e empacotamento.

### 1.3 Código compartilhado
- [ ] Revisar `apps/desktop/package.json` e scripts/dependências Rust.
- [ ] Revisar `Cargo.lock` e compatibilidade das versões resolvidas.
- [ ] Revisar `apps/desktop/src/crypto/index-cipher.ts` e interoperabilidade.
- [ ] Revisar `apps/desktop/src/telegram/protocol.ts`, `upload.ts` e identidade/contexto.
- [ ] Revisar `apps/desktop/src/webdav/put-upload.ts` e preservar o caminho TypeScript.
- [ ] Revisar overlaps com NCR, Sync/CFAPI e raiz.
- [ ] Confirmar que nenhuma lógica de conectividade, retry, cancelamento, checkpoint ou upload foi descartada.
- [ ] Confirmar que não há duas fontes de verdade para estado, progresso ou persistência.
- [ ] Revisar diffs por intenção funcional, não só resolução textual.

### 1.4 Validação pós-integração
- [ ] `git diff --check`.
- [ ] `cargo fmt --all -- --check`.
- [ ] `cargo check --workspace --locked`.
- [ ] Testes Rust por pacote/target, um a um.
- [ ] Clippy do workspace com warnings como erros.
- [ ] `npm run check`.
- [ ] Testes desktop direcionados por domínio.
- [ ] `npm test` completo com exit code final.
- [ ] QA estático.
- [ ] Comparar contratos/comportamento pré e pós-integração.
- [ ] Registrar conflitos e decisões neste plano.

**Saída:** branch integrada sem perda de comportamento, conflitos semânticos documentados e gates aplicáveis executados.

## Etapa 2 — Persistência e checkpoints duráveis (plano 10)

**Objetivo:** provar que journal agregado e checkpoints esparsos sobrevivem a falhas sem perda, duplicação ou falsa confirmação.

### 2.1 Contratos e ownership
- [ ] Mapear call sites de journal agregado e checkpoint esparso.
- [ ] Definir writer exclusivo por identidade/modo.
- [ ] Documentar identidade: transferência, arquivo, destino, owner, DC e demais campos de retomada.
- [ ] Documentar invariantes de append, checksum, snapshot, compactação, truncamento e recovery.
- [ ] Definir corrupção como fail-closed, preservando bytes e sinalizando intervenção.
- [ ] Definir limites de tamanho, partes, espaço em disco e crescimento do journal.

### 2.2 Fault injection determinística
- [ ] Criar seam mínima de IO injetável, sem abstração genérica prematura.
- [ ] Testar falha antes do frame.
- [ ] Testar escrita parcial de header.
- [ ] Testar escrita parcial de payload.
- [ ] Testar escrita parcial de checksum.
- [ ] Testar falha após frame completo e antes do sync.
- [ ] Testar falha durante sync.
- [ ] Testar falha após sync e antes de publicar estado em memória.
- [ ] Testar falha durante compactação.
- [ ] Testar falha ao criar arquivo temporário.
- [ ] Testar falha durante replace/rename.
- [ ] Testar falha após replace e antes do sync do diretório pai.
- [ ] Em cada cenário, reabrir store e provar snapshot/frames válidos.
- [ ] Provar que nenhum estado é confirmado antes da durabilidade exigida.
- [ ] Provar que gravação após recovery não concatena dados inválidos.

### 2.3 Windows/NTFS e concorrência
- [ ] Definir garantias de sync de arquivo/diretório no Windows.
- [ ] Testar atomic replace e arquivo aberto/locked.
- [ ] Testar dois processos escrevendo a mesma identidade.
- [ ] Testar crash/restart durante compactação.
- [ ] Validar permissões, locks transitórios, antivírus e disco cheio.
- [ ] Documentar filesystem suportado e limitações de rede/removível.
- [ ] Definir retenção/rotação por idade ou justificar ausência.
- [ ] Testar rotação concorrente com append/reopen.
- [ ] Comparar store TS/Rust e classificar TS como legacy/fallback se aplicável.
- [ ] Executar matriz Windows x64/NTFS com MSVC.

**Evidência existente:** testes de caudas incompletas e preservação de frame completo corrompido após snapshot íntegro. Fault injection completa e NTFS continuam pendentes.

**Saída:** matriz de falhas verde, durabilidade documentada por plataforma e nenhuma confirmação antes da persistência.

## Etapa 3 — Recuperação e reconciliação (plano 11)

**Objetivo:** recuperação no startup segura e idempotente perante estado local/remoto divergente.

- [ ] Definir estados persistidos e transições válidas.
- [ ] Definir Coordinator único para startup recovery, leases e reconciliação.
- [ ] Definir ownership por processo, executor e identidade.
- [ ] Implementar lease interprocessos ou provar mecanismo equivalente.
- [ ] Recuperar journals/checkpoints antes de aceitar novos trabalhos.
- [ ] Validar compatibilidade entre snapshot, journal agregado e checkpoint esparso.
- [ ] Tratar arquivo ausente, truncado, corrompido e identidade divergente.
- [ ] Consultar estado remoto Telegram; checkpoint local não prova confirmação remota.
- [ ] Definir reconciliação de partes locais/remotas.
- [ ] Tratar parte enviada remotamente mas não persistida localmente.
- [ ] Tratar parte persistida localmente mas ausente remotamente.
- [ ] Resolver `sendMedia` ambíguo sem duplicar mensagem.
- [ ] Persistir identificadores de idempotência antes do RPC.
- [ ] Garantir retries com identidade remota correta.
- [ ] Testar restart em cada transição crítica.
- [ ] Testar dois processos e perda/expiração de lease.
- [ ] Testar relógio incorreto, timeout e falha de rede durante reconciliação.
- [ ] Gerar relatório de divergência sanitizado.
- [ ] Provar idempotência de múltiplas execuções de recovery.

**Saída:** startup recovery determinístico, leases corretas e reconciliação que não perde nem duplica dados.

## Etapa 4 — Adaptador GramJS e semântica MTProto real (plano 12)

**Objetivo:** validar transporte real e erros sem acoplar o core ao GramJS.

- [ ] Auditar contratos atuais do adaptador e matriz de erros.
- [ ] Validar DC, migração de DC e persistência do contexto.
- [ ] Validar FloodWait e política de espera sem retry agressivo.
- [ ] Validar timeout, ECONNRESET, desconexão e reconexão.
- [ ] Validar sessão expirada/revogada e autenticação.
- [ ] Validar uploads pequenos/grandes, parte final curta e limites.
- [ ] Validar SaveFilePart/SaveBigFilePart e confirmação fora de ordem.
- [ ] Validar retomada com partes esparsas/checkpoint antigo.
- [ ] Validar cancelamento durante envio de parte.
- [ ] Validar pausa/resume sem confirmar partes incompletas.
- [ ] Validar falha durante `_sendMedia` e resultado ambíguo.
- [ ] Validar fallback BotPool apenas em pontos seguros, sem duplicar upload.
- [ ] Preservar e classificar erro original GramJS.
- [ ] Impedir fallback genérico inseguro após início do callback nativo.
- [ ] Comparar resultado com fluxo TypeScript de referência.
- [ ] Executar testes com canal/conta Telegram de teste e tamanhos variados.
- [ ] Registrar IDs/partes/métricas sem conteúdo ou segredos.
- [ ] Repetir testes de idempotência por classe de falha.

**Saída:** paridade demonstrada com MTProto real, inclusive falhas e retomada.

## Etapa 5 — Build Windows x64/MSVC e addon N-API real (plano 13)

- [ ] Disponibilizar runner Windows x64 com Visual Studio Build Tools/MSVC.
- [ ] Confirmar SDK Windows, linker, `cl.exe` e toolchain Rust.
- [ ] Confirmar target e configuração N-API.
- [ ] Executar `npm run rust:build:native`.
- [ ] Executar `npm run rust:test:native`.
- [ ] Executar smoke Node contra o binário gerado.
- [ ] Validar exports e loader TypeScript.
- [ ] Validar construct, enqueue, runNext, snapshot, pause, resume, cancel e close.
- [ ] Validar callback Promise real e propagação de exceções.
- [ ] Validar backpressure/acknowledgment no addon real.
- [ ] Validar journal/checkpoint em NTFS.
- [ ] Validar pack/asar e resolução do binário no Electron empacotado.
- [ ] Validar x64, versão Node/Electron e ABI.
- [ ] Validar ausência/falha de carregamento do addon e fallback seguro.
- [ ] Guardar logs, hashes do artefato e toolchain.

**Saída:** build, smoke, integração Electron e empacotamento aprovados em Windows x64/MSVC.

## Etapa 6 — Despacho N-API, lifecycle e concorrência (plano 15)

- [ ] Auditar exports N-API e loader contra artefato real.
- [ ] Validar associação persistente TransferRecord/contexto de protocolo.
- [ ] Validar close durante callback e liberação de lease em todos os caminhos.
- [ ] Definir controle por transferência versus lote.
- [ ] Testar callback lento, produtor rápido e fila cheia.
- [ ] Provar acknowledgment somente após persistência durável.
- [ ] Provar ausência de perda/reordenação indevida de confirmações.
- [ ] Testar múltiplas identidades em paralelo e mesma identidade serializada.
- [ ] Testar fairness/starvation e limites de memória.
- [ ] Testar cancel/close aguardando backpressure.
- [ ] Injetar falhas antes/depois callback e acknowledgment.
- [ ] Reabrir journal com addon real e validar recovery.
- [ ] Integrar Coordinator da etapa 3 antes de retomar transferências.
- [ ] Validar crash entre confirmação remota e persistência local.
- [ ] Validar envio final ambíguo.
- [ ] Executar soak com transferências simultâneas/longas.
- [ ] Comparar métricas e resultados com TypeScript.

**Saída:** addon real sem divergência de estado, perda de progresso, starvation ou retomada insegura.

## Etapa 7 — Fechar suíte de testes e regressões

- [ ] Executar individualmente todos os unit tests listados no binário `televault-core`.
- [ ] Executar individualmente testes de integração de `televault-core`.
- [x] Executar doctests de `televault-core` (0 doctests definidos; harness concluiu com sucesso).
- [x] Executar testes de `televault-node` (9 PASS, 0 FAIL).
- [ ] Executar testes do addon N-API.
- [ ] Executar testes TS focados em crypto, upload Telegram, checkpoints, WebDAV e fallback.
- [ ] Reexecutar isoladamente qualquer teste intermitente.
- [x] Executar `cargo fmt --all -- --check` (exit code 0).
- [ ] Executar `cargo check --workspace --locked`.
- [x] Executar `cargo test --workspace --locked` (exit code 0; todos os alvos concluídos sem falhas).
- [x] Executar `cargo clippy --workspace --all-targets --locked -- -D warnings` (exit code 0).
- [x] Executar `npm run check` (exit code 0).
- [x] Executar `npm test` integralmente com exit code final (1.814 testes; 1.808 PASS, 0 FAIL, 6 SKIP; exit code 0).
- [x] Executar QA estático (14 PASS, 4 N/A, 0 FAIL; exit code 0).
- [ ] Executar pack e smoke nativo.
- [ ] Executar stress/soak.
- [x] Registrar totais por suíte, skips, bloqueios e duração no registro abaixo.
- [ ] Corrigir cada falha com teste de regressão, sem enfraquecer expectativas válidas.
- [ ] Reexecutar conjunto afetado após cada correção.
- [ ] Reexecutar gates completos após a última alteração.

**Saída:** matriz completa, sem falhas abertas e bloqueios externos aceitos/removidos explicitamente.

## Etapa 8 — Segurança, dependências, observabilidade e desempenho

- [ ] Revisar dependências Rust/Node e advisories aplicáveis.
- [ ] Avaliar vulnerabilidades transitivas sem upgrades forçados.
- [ ] Auditar validação de envelopes, limites e parsing.
- [ ] Auditar logs para tokens, sessões, chaves e conteúdo.
- [ ] Confirmar zeroização e ciclo de vida de segredos.
- [ ] Confirmar telemetria sem conteúdo sensível.
- [ ] Definir métricas de falha, retry, latência, throughput, CPU, memória e disco.
- [ ] Estabelecer baseline TypeScript reproduzível.
- [ ] Comparar throughput/latência Rust e TS com mesmos arquivos, rede e hardware.
- [ ] Investigar regressões de memória, CPU, disco e tempo de recovery.
- [ ] Documentar limites operacionais e suporte.

**Saída:** riscos mitigados, observabilidade suficiente e desempenho comparado em condições equivalentes.

## Etapa 9 — Cutover controlado e decisão de release (plano 14)

- [ ] Aprovar etapas 01–13 ou documentar exceções, risco e aceite.
- [ ] Manter flags desligadas por padrão até aprovação.
- [ ] Definir flag e critério de entrada/saída por capacidade.
- [ ] Definir grupo piloto, elegibilidade, volume e janela.
- [ ] Definir limites de erro e gatilhos de parada.
- [ ] Validar fallback TypeScript antes do piloto.
- [ ] Executar rollback deliberado em ambiente controlado.
- [ ] Confirmar integridade de journals/checkpoints após rollback.
- [ ] Pilotar uma capacidade por vez.
- [ ] Comparar métricas antes/depois.
- [ ] Interromper promoção diante de divergência, perda, corrupção, duplicação ou conclusão falsa.
- [ ] Ampliar gradualmente após aprovação documentada.
- [ ] Manter fallback durante a janela de estabilidade.
- [ ] Não remover fallback sem plano separado e autorização explícita.
- [ ] Tauri não faz parte deste cutover.

**Saída:** decisão explícita de promover, manter opt-in ou bloquear cada capacidade.

## Etapa 10 — Prontidão do PR #236 e encerramento da worktree

- [ ] Reconciliar branch com `develop` e validar overlaps.
- [ ] Garantir CI verde no HEAD final.
- [ ] Atualizar descrição do PR com arquitetura, riscos, testes e limitações.
- [ ] Resolver comentários de review e registrar decisões.
- [ ] Confirmar base `develop`.
- [ ] Retirar draft somente após gates/revisão concluídos.
- [ ] Confirmar ausência de arquivos locais ou de outros agentes incluídos indevidamente.
- [ ] Solicitar autorização específica antes do merge.
- [ ] Após merge autorizado, confirmar commit integrado em `develop`.
- [ ] Avaliar remoção da worktree somente após confirmar ausência de trabalho exclusivo.
- [ ] Preservar planos, logs e evidências de release.

**Saída:** PR revisado e integrado somente mediante autorização; worktree removida apenas com autorização após verificação.

## Ordem recomendada

1. Etapa 0 — preservação e baseline.
2. Etapa 1 — preparar e autorizar reconciliação com `develop`.
3. Etapa 2 — durabilidade/fault injection.
4. Etapa 3 — startup recovery/reconciliação remota.
5. Etapas 4, 5 e 6 — GramJS real, MSVC e N-API real.
6. Etapa 7 — suíte integral após as mudanças.
7. Etapa 8 — segurança, telemetria e benchmark.
8. Etapa 9 — cutover controlado.
9. Etapa 10 — revisão final do PR e encerramento.

Testes independentes só podem ser paralelizados quando não compartilham arquivos/recursos e quando os resultados não misturam branches. Não integrar Git em paralelo com alterações de outras worktrees nos mesmos arquivos.

## Registro de execução — 2026-12-24

- [x] Plano detalhado criado com etapas 0–10, checklists, dependências e critérios de saída.
- [x] Estado do PR, branch, HEAD, merge-base e divergência registrados.
- [x] Alterações locais existentes inspecionadas e preservadas.
- [x] Conflitos conhecidos em CI/release registrados, sem tentativa de resolução.
- [x] Nenhum código de produção alterado nesta atualização.
- [x] Nenhum commit, push, merge ou rebase executado nesta atualização.
- [x] Baseline de testes concluído sequencialmente, sem abrir janela local; fault injection e integração continuam pendentes.


## Atualização de validação e publicação — 2026-12-24 (histórico anterior)

- [x] `npm test` reexecutado integralmente em segundo plano, sem janela local: exit code 0; 1.814 testes, 1.808 PASS, 0 FAIL, 6 SKIP; duração aproximada de 252 s.
- [x] O resultado acima substitui a tentativa anterior sem exit code; a suíte completa está agora aprovada neste HEAD com as alterações locais.
- [x] `git diff --check` aprovado após remover o BOM acidental de `plans/README.md`.
- [!] O remoto `origin` possui `develop`, mas não possui `DEVELOP` (verificação `git ls-remote --heads origin DEVELOP develop`). O PR #236 existente está aberto como draft e aponta para `develop`.
- [ ] Publicação do commit e atualização do PR dependem da resolução da divergência de nome da branch-base; não criar alias `DEVELOP` sem confirmar que esse é o branch oficial pretendido.

## Execução sequencial silenciosa de testes — 2026-12-24

Os comandos abaixo foram iniciados via jobs em segundo plano do executor TeleVault; nenhum CMD/PowerShell foi aberto no desktop. A primeira tentativa de `npm run check` não foi considerada parte da sequência porque seu término ainda não estava confirmado quando a suíte seguinte foi iniciada; por isso, o check foi repetido isoladamente ao final. A sequência abaixo contém somente execuções com conclusão confirmada antes da próxima.

| Ordem | Comando | Resultado | Duração reportada |
|---:|---|---|---:|
| 1 | `npm test` | PASS — exit 0; 1.814 testes, 1.808 PASS, 0 FAIL, 6 SKIP | 216,83 s (runner: 207,45 s) |
| 2 | `cargo fmt --all -- --check` | PASS — exit 0 | 14,10 s |
| 3 | `cargo test -p televault-core --test transfer_checkpoint_store save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis --locked` | PASS — 1 PASS, 0 FAIL | 17,66 s |
| 4 | `cargo test --workspace --locked` | PASS — exit 0; todos os alvos, incluindo `televault-node` (9 PASS) e doctests (0 definidos) | 50,59 s |
| 5 | `cargo clippy --workspace --all-targets --locked -- -D warnings` | PASS — exit 0 | 5,70 s |
| 6 | `npm --workspace=apps/desktop run qa` | PASS — 14 PASS, 4 N/A, 0 FAIL | 2,58 s |
| 7 | `npm run check` (reexecução isolada) | PASS — exit 0 | 23,28 s |
| 8 | `git diff --check` | PASS — exit 0 | — |

**Classificação dos skips:** 6 testes da suíte JS foram SKIP conforme motivos informados pelo runner. Não foram convertidos em PASS. O build/smoke do addon N-API real e os testes Windows/MSVC continuam pendentes.

**Escopo:** nenhuma alteração de código de produção nesta rodada. O baseline valida o HEAD `a12b033`; a edição deste registro é a única alteração local planejada após os testes. `cargo check --workspace --locked`, fault injection, integração com `develop` e demais gates do plano seguem pendentes.
