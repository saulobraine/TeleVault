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
Último commit confirmado: `93715b5` (despacho do TransferExecutor real pela N-API).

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
