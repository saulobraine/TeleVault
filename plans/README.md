# Plano de migração progressiva do TeleVault para Rust

Este diretório é a fonte operacional do plano. Cada etapa possui especificação própria e checklist cumulativo. Atualize os checklists durante a execução, não apenas ao concluir uma etapa.

## Regras de execução

1. **TDD obrigatório:** teste vermelho pelo motivo correto → implementação mínima → teste verde → refatoração.
2. **TypeScript/Electron permanece como fonte oficial** até aprovação explícita dos gates de paridade e operação.
3. Não habilitar flags experimentais por padrão nem redirecionar fluxos de produção antecipadamente.
4. Preservar contratos de dados, wire formats, criptografia, comportamento Telegram e recuperação sem perda de dados.
5. Cada item marcado como concluído deve apontar para teste, comando, commit ou evidência verificável.
6. Falha de gate mantém a etapa aberta; não compensar falhas com relaxamento de testes.
7. Atualizar este índice e o arquivo da etapa sempre que houver progresso, bloqueio ou mudança de escopo.

## Legenda

- [x] Implementado e validado com evidência disponível.
- [ ] Pendente.
- [~] Implementado parcialmente ou aguardando validação externa/ambiente específico.
- [!] Bloqueado por dependência ou risco não resolvido.

## Sequência

| Etapa | Arquivo | Situação atual |
|---|---|---|
| 01 — Fundação e lifecycle | [01-foundation-lifecycle.md](01-foundation-lifecycle.md) | Implementada |
| 02 — Paridade criptográfica | [02-crypto-parity.md](02-crypto-parity.md) | Implementada |
| 03 — Índice criptografado TVLT1 | [03-tvlt1-index.md](03-tvlt1-index.md) | Implementada |
| 04 — Exportação/importação TVKEY1 | [04-tvkey1-key-export.md](04-tvkey1-key-export.md) | Implementada |
| 05 — Bridge nativa N-API | [05-napi-bridge.md](05-napi-bridge.md) | Implementada; gate real deve permanecer comprovado |
| 06 — Shadow mode de índices | [06-index-shadow-mode.md](06-index-shadow-mode.md) | Implementado; soak/gate real pendente |
| 07 — Dual-read de índices | [07-index-dual-read.md](07-index-dual-read.md) | Implementado; soak/gate real pendente |
| 08 — Dual-write de índices | [08-index-dual-write.md](08-index-dual-write.md) | Implementado; soak/gate real pendente |
| 09 — Domínio e executor de transferências | [09-transfer-domain-executor.md](09-transfer-domain-executor.md) | Implementado em grande parte; integração operacional pendente |
| 10 — Persistência e checkpoints duráveis | [10-durable-checkpoints.md](10-durable-checkpoints.md) | Parcial; Windows e rotação por idade pendentes |
| 11 — Recuperação e reconciliação | [11-recovery-reconciliation.md](11-recovery-reconciliation.md) | Parcial; reconciliação autoritativa/startup pendentes |
| 12 — Adaptador GramJS/Telegram | [12-gramjs-adapter.md](12-gramjs-adapter.md) | Parcial; upload GramJS integrado ao executor por feature flag; MSVC, startup recovery, Telegram real e soak pendentes |
| 13 — Integração Windows/MSVC | [13-windows-msvc-validation.md](13-windows-msvc-validation.md) | Pendente de validação completa |
| 14 — Cutover controlado | [14-controlled-cutover.md](14-controlled-cutover.md) | Bloqueado até aprovação das etapas anteriores |
| 15 — Despacho real do executor N-API | [15-native-executor-dispatch.md](15-native-executor-dispatch.md) | Parcial; integração GramJS opt-in concluída, smoke MSVC, startup recovery e soak pendentes |

## Gates globais para declarar a migração estabilizada

- [ ] Paridade funcional demonstrada contra o backend TypeScript.
- [ ] Nenhuma perda, corrupção ou regressão de dados em cenários normais, falhas e reinicializações.
- [ ] Recuperação baseada em confirmação autoritativa do transporte, nunca apenas em checkpoint local.
- [ ] Build e smoke N-API reais em Windows x64/MSVC.
- [ ] Testes de integração Telegram preservando BotPool, DC pool, FloodWait, retries e fallback.
- [ ] Testes de concorrência, stress e soak concluídos.
- [ ] Comparação de desempenho com baseline TypeScript e análise de regressões.
- [ ] Plano de rollback por capacidade validado.
- [ ] TypeScript só é removido de uma capacidade após período de estabilidade e aprovação explícita.

## Estado de execução

Última referência documental: `docs/architecture/rust-core-foundation.md`.
Último HEAD confirmado nesta atualização: `fdee9a2a247189e1b186bfbd50665dfc525be4b9` (`feat(telegram): integrate opt-in Rust transfer executor`). A referência `93715b5` abaixo é histórica e não representa o HEAD atual.

## Atualização de execução — 2026-12-19

- [x] Interoperabilidade TVLT1/TVLZ1 Rust ↔ TypeScript aprovada.
- [x] Interoperabilidade TVKEY1 direto/protegido Rust ↔ TypeScript aprovada.
- [x] `cargo fmt --all -- --check` aprovado.
- [x] `cargo test -p televault-core --locked` aprovado; todos os grupos de testes passaram.
- [x] `cargo clippy -p televault-core --all-targets --locked -- -D warnings` aprovado.
- [x] `npm run check` aprovado.
- [x] Testes direcionados de controle Telegram, confirmação de partes e modos de índice: 20 aprovados; três testes de execução real foram ignorados porque dependem do binário N-API.
- [x] Teste de concorrência do executor estabilizado com barreira; cinco execuções consecutivas passaram.
- [x] Controle de transferência Rust opcional espelhado ao fluxo WebDAV/GramJS, com fallback TypeScript e flag desligada por padrão.
- [x] `NativeTransferQueue` N-API com FIFO, transições, snapshot e journal opcional; mutações persistem antes de confirmar estado em memória; restauração após reabertura coberta por teste.
- [~] `NativeTransportBridge` N-API inicial com `ThreadsafeFunction`, Promise, serialização/backpressure e envelopes JSON validados; 8 testes do crate N-API aprovados. Smoke real de callback está preparado, mas bloqueado pela ausência de `cl.exe`; ainda não despacha `TransferExecutor` nem confirma partes Telegram.
- [x] CI/release configurados para preparar MSVC x64; CI já inclui build e smoke do módulo N-API.
- [!] Build/smoke N-API real não executável nesta máquina: `cl.exe` e Visual Studio Build Tools ausentes. O runner Windows/MSVC precisa fornecer a evidência.
- [~] Suíte completa `npm test` excedeu o limite de execução local; testes focados passaram. Manter a suíte completa como gate obrigatório no CI.

## Revalidação — 2026-12-19 (sessão atual)

- [x] `cargo test -p televault-core --locked` aprovado novamente: todos os grupos, incluindo executor (23 testes), recuperação, checkpoints e interop.
- [x] `TransferExecutor::enqueue` adicionado com persistência do snapshot candidato antes da publicação; teste comprova restauração do item enfileirado pelo mesmo journal.
- [x] `cargo test -p televault-node --locked` aprovado: 8 testes.
- [x] `cargo clippy -p televault-node --all-targets --locked -- -D warnings` aprovado.
- [x] `cargo fmt --all -- --check` aprovado.
- [x] `npm run check` aprovado (TypeScript main e renderer).
- [x] `npm run compile` aprovado.
- [x] `git diff --check` aprovado.
- [x] Criada a especificação `15-native-executor-dispatch.md` para impedir que a bridge request/response seja confundida com o executor real e para separar o primeiro despacho genérico do gate de progresso Telegram.
- [ ] Build/smoke N-API real continua sem evidência nesta sessão; não foi declarado aprovado.
- [ ] `npm test` completo, stress/soak, integração GramJS e validação MSVC permanecem gates abertos.

## Atualização de execução — 2026-12-19 (executor N-API)

- [x] Implementado `NativeTransferExecutor`, fachada N-API que instancia e despacha o `televault_core::TransferExecutor` real por callback JavaScript Promise.
- [x] O request de transporte usa envelope versionado `schemaVersion: 1` e inclui o `TransferRecord`; respostas mantêm validação estrita e classificação retryable/permanent.
- [x] Enqueue, execução, snapshot e controle operam sobre o mesmo estado/journal do executor Rust.
- [x] Removida a API experimental `NativeTransferQueue` independente para eliminar a segunda máquina de estados N-API.
- [x] Lease em processo impede dois executores simultâneos no mesmo journal; `close()` libera a lease e recusa fechamento durante execução ativa.
- [x] Smoke Node ampliado para sucesso, retry, reopen, lease exclusiva e pausa na fronteira do callback; script validado sintaticamente, mas não executado contra módulo nativo real.
- [x] `cargo test -p televault-node --locked` aprovado: 7 testes; `cargo clippy -p televault-node --all-targets --locked -- -D warnings` aprovado.
- [x] `cargo test -p televault-core --locked` aprovado; `cargo clippy -p televault-core --all-targets --locked -- -D warnings` aprovado.
- [x] `cargo fmt --all -- --check`, `npm run check`, `npm run compile`, `node --check scripts/test-rust-native.cjs` e `git diff --check` aprovados.
- [!] Build/smoke real N-API segue bloqueado: `where cl.exe` não encontrou MSVC nesta máquina.
- [x] Streaming de progresso agregado, confirmação esparsa N-API e contexto Telegram tipado/versionado foram implementados; integração de produção GramJS permanece pendente.
- [ ] Concorrência/multiplexação por transferência, cancelamento cooperativo GramJS e integração final MTProto permanecem pendentes.

## Atualização de execução — 2026-12-20 (contexto Telegram e confirmação esparsa N-API)

- [x] `TransferProtocolContext` e `PartCheckpointTarget` serializáveis com nomes camelCase e rejeição de campos desconhecidos.
- [x] `runNext(protocolContextJson?)` aceita envelope `schemaVersion: 1`, limite de 64 KiB e rejeita versões/contextos inválidos.
- [x] `NativeTransferExecutor` aceita diretório opcional para checkpoint esparso; contexto Telegram exige store configurado antes de reivindicar a transferência.
- [x] `reportPartConfirmed(id, partIndex)` aceita índice zero-based seguro (inclusive zero) e resolve somente após persistência durável do checkpoint esparso e do journal agregado.
- [x] O core encaminha `resumedParts` carregadas e validadas para o callback JavaScript; conclusão exige todas as partes confirmadas.
- [x] Smoke Node ampliado para partes fora de ordem, parte final curta, contexto Telegram, acknowledgment e remoção do checkpoint; `node --check` aprovado. Smoke real ainda não executado sem binário N-API.
- [x] Teste adicional garante que contexto Telegram sem store de partes é rejeitado antes de iniciar o transporte.
- [x] `cargo fmt --all -- --check`, `cargo test --workspace --locked`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `npm run check`, `npm run compile` e `git diff --check` aprovados.
- [!] `npm run rust:build:native` tentou novamente e falhou porque `cl.exe`/MSVC não está instalado; smoke real N-API continua pendente.
- [x] Commit criado: `680c42f feat(napi): expose durable Telegram part confirmations`.
- [x] Criado `TelegramUploadPlan` imutável compartilhado pelo fluxo TypeScript e Rust, preservando o cálculo de `fileId`, part size, total de partes, hash do prefixo, owner e DC.
- [x] `TelegramStorage.uploadFile` ganhou integração experimental `TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR=1`, limitada a uploads grandes com checkpoint configurado.
- [x] O caminho Rust injeta `resumedParts`, desabilita o tracker TypeScript e aguarda `reportPartConfirmed` após o RPC GramJS; Rust é o único escritor do checkpoint.
- [x] O callback só retorna sucesso após `_uploadParts` e `_sendMedia`; erro GramJS original é preservado e não há fallback genérico para `sendFile` após início do callback nativo.
- [x] Journal separado por identidade de checkpoint e lock local para serializar somente uploads com a mesma identidade.
- [x] Testes direcionados: plano determinístico, fallback pré-RPC quando o módulo está ausente, confirmação durável, resumedParts, ausência de writer TypeScript concorrente, falha de upload/mídia e lock de identidade.
- [ ] Build/smoke N-API real Windows x64/MSVC, teste Telegram real, reconciliação de journal no startup, matriz de falhas e soak continuam obrigatórios. Feature flag permanece desligada.

## Atualização de execução — 2026-12-20 (integração GramJS opt-in)

- [x] `apps/desktop/src/telegram/upload-plan.ts` centraliza partição e identidade de upload; TS/Rust compartilham `fileId`, `partSize`, `totalParts`, prefix hash, owner e DC.
- [x] `_uploadParts` recebe plano imutável, partes retomadas e modo de ownership. No modo Rust, não instancia nem grava `UploadPartCheckpointStore` TypeScript.
- [x] `uploadViaNativeExecutor` integra `NativeTransferExecutor` ao fluxo GramJS para arquivos grandes com checkpoint; a feature flag `TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR` é opt-in e desligada por padrão.
- [x] O callback executa `_uploadParts`, aguarda cada `reportPartConfirmed` após sucesso do RPC e só retorna sucesso depois de `_sendMedia` confirmar a mensagem.
- [x] O erro original do GramJS é preservado para o fallback de bot; falhas após início do callback nativo não caem no fallback genérico de `sendFile`.
- [x] Journal persistente por identidade e lock assíncrono local impedem dois writers concorrentes para o mesmo checkpoint sem serializar identidades diferentes.
- [x] Testes focados passaram: 42/42 incluindo plano determinístico, integração N-API fake, retomada esparsa, ownership exclusivo, falhas de upload/mídia, fallback pré-RPC, BotPool, checkpoints e concorrência.
- [!] `npm test` foi iniciado, executou grande parte da suíte, mas excedeu o timeout de 240s sem resumo final; resultado global inconclusivo, não marcar como aprovado.
- [!] `npm run rust:build:native` repetido em 20/12 falhou novamente por ausência de `cl.exe`/MSVC no `zstd-sys`; smoke N-API real não executado.
- [ ] Ainda falta Telegram de teste, falhas reais de DC/FloodWait/sessão/cancelamento, recuperação do journal no startup, reconciliação de `sendMedia` ambíguo e soak. Não habilitar em produção.

## Plano detalhado de conclusão — execução incremental

Este roteiro coordena as etapas 10–15. Os checklists específicos continuam sendo a fonte de detalhe técnico; este roteiro define ordem, dependências e evidências para encerrar o worktree. Não marcar itens por intenção ou pela mera existência de código: somente após executar e registrar evidência.

### Fase A — Baseline e integridade do worktree

- [x] Identificar worktree `worktrees/rust-core-refactor`.
- [x] Confirmar branch `feat/rust-core-foundation`.
- [x] Confirmar worktree limpa antes desta atualização documental (`git status --short --branch`).
- [x] Confirmar HEAD `fdee9a2a247189e1b186bfbd50665dfc525be4b9`.
- [x] Ler `AGENTS.md` e planos 09–15 antes de atualizar o roteiro.
- [x] `npm run check` no estado-base aprovado (exit code 0; job `3a958910ec23`).
- [!] `npm test` primeira execução terminou com exit code 1 (job `dd877012e8c7`, 240,74s): 1.814 testes, 1.807 passaram, 1 falhou, 6 ignorados. Falha: `tests/cfapi-watcher.test.js:141` — rename entre diretórios foi observado como `create` + `delete`, sem evento `rename`.
- [x] Reexecução isolada do teste falho: 5/5 execuções aprovadas (job `345cb65ada76`, exit code 0). Isso sugere flakiness/interferência de execução concorrente, mas não elimina a falha da suíte completa.
- [x] Segunda execução integral de `npm test` aprovada (job `4624fcaddeae`, exit code 0, 265,13s): 1.814 testes, 1.808 passaram, 0 falharam, 6 ignorados. A primeira execução teve uma falha isolada de watcher que passou em 5/5 execuções isoladas e não se repetiu na suíte completa; manter observação de flakiness.
- [x] `cargo fmt --all -- --check` aprovado (exit code 0; job `baf5148fe4bf`).
- [x] `cargo check --workspace --locked` aprovado (exit code 0; job `67e689fb10b0`).
- [x] `cargo test --workspace --locked` aprovado: todos os testes dos crates core/node passaram (exit code 0; job `b30e51e5a7bc`).
- [x] `cargo clippy --workspace --all-targets --locked -- -D warnings` aprovado (exit code 0; job `80ff6c072856`).
- [x] Ambiente registrado: Windows 11 Pro; rustc 1.99.1 / Cargo 1.99.1; host `x86_64-pc-windows-gnu`; Node v24.22.3; npm 11.19.1; targets GNU e MSVC instalados.
- [!] `where.exe cl` não encontrou `cl.exe`; Visual Studio Build Tools/MSVC ausentes. O target MSVC instalado não substitui o linker/toolchain.
- [x] Nenhuma mudança de lógica iniciada antes do fechamento do baseline.

### Fase B — Durabilidade e recuperação local (etapas 10 e 11)

**B1. Fechar o contrato de persistência (etapa 10)**
- [x] Identificar os módulos centrais do journal Rust, checkpoint esparso Rust, tracker do executor e fronteira N-API.
- [x] Identificar o store TypeScript compatível e os pontos de instanciação em `storage.ts`/`upload.ts`.
- [x] Registrar a diferença de durabilidade: Rust usa `sync_all` e lock interprocessos; TypeScript usa temp+rename sem sync explícito nem lock próprio.
- [x] Registrar a limitação Windows: sync do diretório pai é no-op nos dois stores Rust.
- [x] Fechar matriz de call sites: N-API cria os dois stores; `TransferExecutor` é o writer operacional; TS `storage.ts` instancia o store legado e `upload.ts` escolhe tracker TS ou confirmação N-API conforme ownership. Testes existentes cobrem que Rust-owned não cria tracker TS concorrente.
- [ ] Documentar/validar condição exata de ativação, fallback pré-RPC e proibição de fallback TS após callback Rust iniciado; fechar lifecycle de abertura/limpeza do journal agregado.
- [x] Documentar invariantes atuais do journal e do checkpoint esparso, incluindo frame TVCP, checksum SHA-256, limites, lock lateral, ordem de sync e diferenças POSIX/Windows; lacunas e política desejada seguem explicitadas no plano 10.
- [x] Adicionar teste de regressão para caudas incompletas em cabeçalho, payload e checksum; `cargo fmt --all -- --check` e `cargo test -p televault-core --test transfer_checkpoint_store --locked` aprovados (12/12; job `326f71d55485`).
- [x] Revalidar workspace após a alteração: `cargo test --workspace --locked`, `cargo clippy --workspace --all-targets --locked -- -D warnings` e `cargo fmt --all -- --check` aprovados (job `ec86743de048`, exit code 0).
- [x] Cobrir recuperação/truncamento de cauda interrompida em header, payload e checksum, preservando snapshot anterior e permitindo próxima gravação.
- [~] Iniciada a matriz de falhas: teste direcionado comprova que `save` e `compact` preservam frame completo corrompido após snapshot válido; fault injection real das janelas de IO continua pendente.
- [x] Demonstrar rejeição e preservação de corrupção completa em journal com snapshot anterior (`save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis`; 1/1 aprovado).
- [x] Gates pós-alteração: `cargo fmt --all -- --check`, `cargo test --workspace --locked`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `npm run check` e `git diff --check` aprovados.
- [~] `npm test` executou a maior parte da suíte, mas o job perdeu o estado após reinicialização do executor antes de registrar exit code; repetir antes de declarar gate aprovado.
- [ ] Demonstrar recuperação do último frame íntegro em cada ponto de falha injetado.
- [ ] Validar substituição atômica, locks, flush e persistência de metadados em NTFS/Windows x64.
- [ ] Definir rotação por idade somente se requisito operacional justificar; documentar retenção/limites e testar concorrência com rotação.
- [ ] Documentar explicitamente filesystem suportado e comportamento não garantido em rede/removível.

**B2. Implementar recuperação e reconciliação autoritativa (etapa 11)**
- [ ] Definir estados recuperáveis e transições para Queued, Running, Paused, Failed, Cancelled e Completed.
- [ ] Definir contratos de reconciliação por direção e protocolo; para Telegram upload, a fonte remota deve ser uma resposta autoritativa do protocolo, nunca o journal local.
- [ ] Criar interface injetável de `RecoveryCoordinator` e adaptador remoto, mantendo core sem dependência de GramJS.
- [ ] Enumerar journals/checkpoints elegíveis e validar schema, versão, identidade completa, owner, DC, fileId, part size, totalParts e hash de prefixo.
- [ ] Consultar estado remoto com timeout, retry limitado e classificação de falhas; falha de consulta deve bloquear retomada automática, nunca assumir sucesso.
- [ ] Calcular conjunto seguro de partes confirmadas a partir de evidência remota autoritativa; tratar ausência de informação como não confirmado.
- [ ] Aplicar rollback de progresso local quando remoto confirmar menos; nunca promover parte apenas por existir no checkpoint.
- [ ] Persistir o estado reconciliado e confirmar durabilidade antes de liberar qualquer worker.
- [ ] Tornar a operação idempotente em reexecução, inclusive após crash entre consulta, reconciliação e persistência.
- [ ] Implementar lease/lock de recuperação por identidade para impedir dois processos de recuperar e enviar a mesma transferência.
- [ ] Definir comportamento para objeto remoto ausente/expirado, sessão revogada, DC indisponível, FloodWait, credenciais inválidas e identidade incompatível.
- [ ] Expor estados e motivos sanitizados: discovered, validating, reconciling, ready, deferred, failed; nunca registrar chaves, conteúdo, tokens ou dados sensíveis.
- [ ] Testar crash após confirmação remota antes do checkpoint, após checkpoint antes da próxima parte, durante persistência reconciliada e após lease adquirida.

**B3. Critérios de saída da fase B**
- [ ] Repetir startup N vezes sem duplicar transferência nem perder confirmação.
- [ ] Provar divergência local/remota com rollback e sem avanço indevido.
- [ ] Provar que falha de consulta remota não inicia worker nem marca Completed.
- [ ] Provar recuperação concorrente multiprocesso com um único owner.
- [ ] Todos os testes de persistência e recuperação passam em ambiente suportado.

### Fase C — Adaptador Telegram/GramJS (etapas 12 e 15)

- [ ] Auditar o caminho de upload opt-in e contratos entre `TelegramStorage`, plano imutável, N-API e core.
- [ ] Confirmar que GramJS continua único responsável por MTProto; Rust não reimplementa RPC/protocolo.
- [ ] Integrar `RecoveryCoordinator` ao ciclo de vida de `uploadFile` antes de reivindicar/enfileirar partes.
- [ ] Confirmar ownership único do checkpoint em todos os caminhos (Rust-owned ou TypeScript-owned, nunca ambos).
- [ ] Confirmar que `reportPartConfirmed` só ocorre depois de resposta bem-sucedida de `SaveFilePart`/`SaveBigFilePart`.
- [ ] Resolver a semântica de envio final ambíguo: timeout após Telegram aceitar mídia, mas antes de resposta local; não repetir cegamente nem marcar Completed sem prova.
- [ ] Definir associação estável entre contexto de protocolo e ID da transferência; não depender de contexto posicional em fila global/multiplexação.
- [ ] Definir e testar limite de concorrência, backpressure, fairness e ausência de starvation em múltiplas transferências.
- [ ] Validar pause/resume/cancel durante I/O em andamento, incluindo não confirmar parte não aceita.
- [ ] Validar FloodWait, retry de parte, timeout, troca/falha de DC, sessão revogada, reconexão e fallback de bot.
- [ ] Validar preservação de BotPool, DC pool, rate-limit e fallback `sendFile` sem fallback após erro de journal/nativo.
- [ ] Executar smoke N-API real e integração Telegram de teste em Windows x64/MSVC.
- [ ] Comparar saída, erros, partes, mensagem final e telemetria com o caminho TypeScript para os mesmos cenários.

### Fase D — Windows x64/MSVC e pacote Electron (etapa 13)

- [ ] Executar validação em runner Windows x64 com Visual Studio Build Tools e Windows SDK documentados.
- [ ] Registrar `rustc -Vv`, `cargo -V`, target MSVC, linker, Node, npm e ABI/N-API.
- [ ] Executar todos os gates Rust do workspace com `--locked` e `-D warnings` no runner.
- [ ] Executar `npm run rust:build:native` e confirmar artefato recém-gerado.
- [ ] Executar `npm run rust:test:native` contra esse artefato, sem reutilizar binário antigo.
- [ ] Registrar hash, arquitetura, dependências e localização do binário N-API.
- [ ] Executar `npm run check`, `npm test` e `npm run qa`; preservar relatórios completos.
- [ ] Construir `pack` e `dist`, inspecionar `extraResources/vendor` e dependências nativas.
- [ ] Instalar em máquina limpa e testar loader, execução, ausência/incompatibilidade de binário e fallback seguro.
- [ ] Validar persistência, locks, replace e recuperação em NTFS sob encerramento forçado/reboot controlado.

### Fase E — Stress, soak e paridade

- [ ] Definir matriz de tamanhos (pequeno, fronteira de parte, grande, limite de partes) e condições de rede.
- [ ] Definir cenários de concorrência (mesma identidade, identidades distintas, múltiplos processos).
- [ ] Executar stress de journal/checkpoint, backpressure, cancelamento, retries e recuperação.
- [ ] Executar soak com duração, volume, taxa de erro e critérios de parada definidos antes do teste.
- [ ] Comparar Rust opt-in com TypeScript baseline: integridade, throughput, latência, CPU, memória, disco e erros.
- [ ] Investigar toda divergência e adicionar teste de regressão antes de repetir a matriz.
- [ ] Validar logs/telemetria sanitizados e correlação por ID não sensível.

### Fase F — Cutover, rollback e encerramento (etapa 14)

- [ ] Aprovar formalmente etapas 01–13 ou documentar exceção, risco, mitigação e responsável.
- [ ] Manter todas as flags Rust desligadas por padrão até aprovação.
- [ ] Definir grupo piloto, elegibilidade, janela, métricas, limites e critério de interrupção.
- [ ] Executar piloto com fallback TypeScript disponível e rollback exercitado.
- [ ] Confirmar integridade após rollback e ausência de migração destrutiva.
- [ ] Ampliar somente após janela de soak sem regressões e aprovação registrada.
- [ ] Não remover fallback TypeScript no mesmo release da promoção.
- [ ] Atualizar documentação de operação, troubleshooting, suporte e matriz de compatibilidade.
- [ ] Rodar gates finais, revisar `git diff`, `git diff --check` e status.
- [ ] Criar commit Conventional Commit com motivação e evidências.
- [ ] Criar/atualizar PR com base obrigatória `DEVELOP`; não usar `main`.
- [ ] Registrar link/ID do PR, commit, CI e decisão de merge; não remover worktree até autorização explícita.

### Auditoria de persistência — 2026-12-24

- [x] Worktree/branch/status revalidados; as sete alterações documentais anteriores continuam presentes.
- [x] Lidos integralmente os módulos centrais `checkpoint_store.rs` e `upload_part_checkpoint.rs`, testes `transfer_checkpoint_store.rs`, store TS `upload-part-checkpoint.ts` e regras `AGENTS.md`.
- [x] Confirmada a cadeia de confirmação Rust: executor configura flush por parte; N-API aguarda ack persistido; confirmação só retorna após checkpoint esparso e journal agregado.
- [x] Identificada lacuna de durabilidade Windows: sync do diretório pai é no-op; `cl.exe` ausente impede validação local MSVC/NTFS.
- [x] Registrada diferença do store TS: temp+rename sem sync explícito e sem lock interprocessos próprio; parser de load converte erro em `null`.
- [ ] Fechar call sites restantes e ownership completo antes de desenhar mudanças funcionais.
- [ ] Não houve alteração funcional nesta auditoria; nenhuma garantia nova foi declarada.

### Estado desta atualização — 2026-12-23

- [x] Plano mestre atualizado com sequência, dependências, critérios de saída e evidências exigidas.
- [x] Etapa 10 ampliada com inventário, invariantes, falhas de gravação e matriz Windows/NTFS.
- [x] Etapa 11 ampliada com contrato do coordinator, lease, reconciliação, idempotência e cenários de crash.
- [x] Etapa 12 ampliada com matriz de falhas GramJS/Telegram, recuperação e validação real.
- [x] Etapa 13 ampliada com preparação do runner, gates Rust/N-API, empacotamento Electron e durabilidade NTFS.
- [x] Etapa 14 ampliada com aprovação, piloto, rollback, ampliação e pós-release.
- [x] Etapa 15 ampliada com lifecycle N-API, backpressure, concorrência e crash recovery.
- [x] HEAD/branch conferidos antes da atualização documental; as alterações permanecem apenas nos planos.
- [x] Baseline TypeScript/Rust executado: `npm run check`, `cargo fmt`, `cargo check`, `cargo test` e `cargo clippy` aprovados; `npm test` aprovado na segunda execução integral (1.808/1.814, 6 ignorados). Primeira execução revelou uma falha intermitente no watcher CFAPI, reexecutada isoladamente 5/5 e não reproduzida na suíte seguinte.
- [x] Nenhuma implementação funcional foi alterada nesta atualização.
- [x] Revisar diff documental completo; `git diff --check` aprovado (exit code 0).
- [x] Confirmar status Git: somente os 7 arquivos de planos estão modificados; nenhuma alteração funcional.
- [!] Fase A ainda não fecha o gate Windows/MSVC: `cl.exe` ausente. Fase B pode iniciar em seguida, mantendo NTFS/MSVC como validação externa obrigatória.

### Continuação da Fase B — 2026-12-24

- [x] Novo teste de regressão cobre corrupção de frame completo após snapshot íntegro; `save` e `compact` recusam a operação e preservam o journal para diagnóstico.
- [x] `cargo fmt --all -- --check`, `cargo test --workspace --locked` e `cargo clippy --workspace --all-targets --locked -- -D warnings` aprovados após o teste novo.
- [x] `npm run check` e `npm --workspace=apps/desktop run qa` aprovados; QA estático: 14 PASS, 4 N/A visuais/paridade, 0 FAIL. `git diff --check` aprovado.
- [~] `npm test` executou a maior parte da suíte, inclusive cenários de upload pesado e recuperação, mas o job perdeu o estado no executor antes do exit code final; reexecução necessária.
- [ ] Fault injection determinística nas operações de append/sync/replace continua como próxima implementação. Não foi criada abstração de IO prematura nem alterado código de produção.
- [!] Validação MSVC/NTFS permanece bloqueada pela ausência de `cl.exe` neste ambiente.
- [ ] Sem commit ou PR nesta atualização.


## Plano de integração e conclusão do PR #236

- [x] Criado o roteiro detalhado em [16-pr236-integration-and-closeout.md](16-pr236-integration-and-closeout.md), com etapas 0–10, checklists, critérios de saída, dependências, fotografia Git/PR e evidências conhecidas.
- [x] Preservadas as alterações locais em `crates/core/tests/transfer_checkpoint_store.rs`, `plans/10-durable-checkpoints.md` e neste arquivo.
- [x] Registrado que o PR #236 permanece draft/OPEN e DIRTY, base `develop`; divergência verificada: 185 commits exclusivos de develop e 60 exclusivos da branch.
- [x] Registrados conflitos conhecidos em CI/release e a necessidade de revisão semântica dos overlaps.
- [x] Nenhuma integração Git, alteração de produção, commit ou push executado nesta atualização.
- [ ] Próximo passo: revisar ownership/baseline e preparar plano autorizado de reconciliação com `develop`.
