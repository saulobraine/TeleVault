# Etapa 10 — Persistência durável, journal e checkpoints

**Status:** Parcial. O journal e o store de partes existem; durabilidade Windows e rotação por idade permanecem pendentes.
**Objetivo:** sobreviver a concorrência entre processos, encerramento abrupto e corrupção de cauda sem aceitar silenciosamente corrupção de dados válidos.

## Escopo técnico

- Journal append-only de snapshots.
- Frames com magic, tamanho, payload e checksum.
- Escrita completa e sync.
- Locks interprocessos advisory.
- Compactação/rotação atômica.
- Store de partes com substituição e validação de identidade.
- Semântica específica de filesystem Windows.

## Checklist de implementação

- [x] Definir frame `TVCP` com tamanho little-endian, JSON e SHA-256.
- [x] Usar `write_all` e `sync_all`.
- [x] Ignorar somente frame final incompleto.
- [x] Rejeitar corrupção em frame completo.
- [x] Remover cauda incompleta antes de nova gravação.
- [x] Impor limite de 16 MiB por snapshot.
- [x] Impor limite de 256 MiB por journal.
- [x] Implementar lock lateral advisory com `fs2`.
- [x] Usar lock exclusivo para save e compartilhado para load.
- [x] Proteger abertura/criação contra concorrência de compactação.
- [x] Implementar compactação via arquivo temporário no mesmo diretório.
- [x] Implementar rotação automática por tamanho (padrão 64 MiB).
- [x] Sincronizar diretório pai em POSIX.
- [x] Implementar store de checkpoint de partes com identidade compatível com TypeScript.
- [x] Persistir checkpoint de partes com arquivo temporário, substituição e `sync_all`.

## Checklist de testes

- [x] Testar concorrência entre instâncias.
- [x] Testar concorrência entre processos independentes.
- [x] Validar que frames não se intercalam nem se perdem.
- [x] Testar cauda final incompleta no cabeçalho (teste existente).
- [x] Testar cauda interrompida no payload e no checksum; a reabertura recupera o último snapshot íntegro e a próxima gravação trunca a cauda antes de anexar (`transfer_checkpoint_store::journal_recovers_and_truncates_each_kind_of_incomplete_final_frame`).
- [x] Rejeitar corrupção de frame completo.
- [x] Testar compactação e rotação por tamanho.
- [ ] Testar queda de energia/recuperação em Windows.
- [ ] Validar atomic replace no filesystem suportado (NTFS e cenários relevantes).
- [ ] Validar persistência da entrada do diretório no Windows.
- [ ] Definir e implementar política de rotação por idade, se necessária operacionalmente.
- [ ] Documentar comportamento em filesystem de rede/removível e excluir suportes não seguros.

## Critérios de aceite

- Corrupção completa nunca é tratada como cauda incompleta.
- Locks são respeitados por todos os escritores/leitores do protocolo.
- Após crash, o último estado íntegro é recuperável sem misturar snapshots.
- A durabilidade Windows é demonstrada por testes no ambiente-alvo.
- SHA-256 é tratado como checksum de corrupção, não como autenticação contra adulteração.

## Bloqueios

- [!] A biblioteca padrão não oferece directory fsync equivalente no Windows; a garantia real de durabilidade precisa ser caracterizada e testada.
- [!] Não declarar durabilidade de produção com base apenas em testes POSIX.

## Plano detalhado de fechamento

### A. Inventário e invariantes
- [x] Inventariar writers/readers do journal e do store de partes nos caminhos TS, core Rust e N-API; call sites de produção registrados na auditoria de 2026-12-24.
- [~] Confirmar protocolo de ownership/lock por modo: journal Rust usa lock lateral advisory; store esparso Rust usa lock por identidade; store TS legacy não possui lock interprocessos. Os testes cobrem que Rust-owned não cria tracker TS concorrente, mas lifecycle multiprocesso e exclusão por modo ainda precisam de prova adicional.
- [x] Documentar a ordem atual observada: Rust append = lock exclusivo → scan/validação → truncar cauda inválida incompleta → append frame → `sync_all` → sync do diretório em Unix → unlock; replace = lock exclusivo → temp no mesmo diretório → write → `sync_all` → persist/replace → sync do diretório em Unix → unlock. Windows omite sync do diretório.
- [ ] Definir política final de corrupção: cauda incompleta recuperável; frame completo inválido é erro explícito e preserva evidência/quarentena.
- [ ] Definir política de limite, compactação, retenção e espaço em disco insuficiente.

### B. Testes de interrupção
- [x] Cobrir cauda incompleta em header, payload e checksum, recuperação do último frame íntegro e truncamento antes do próximo append.
- [ ] Injetar falha após criação de arquivo temporário.
- [ ] Injetar falha durante escrita parcial.
- [ ] Injetar falha após payload antes do checksum.
- [ ] Injetar falha após frame completo antes de sync.
- [ ] Injetar falha após sync antes de publicar novo estado.
- [ ] Injetar falha durante compactação e substituição.
- [x] Verificar que `save` e `compact` recusam journal com frame completo corrompido após snapshot válido e preservam os bytes originais (`save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis`; teste direcionado aprovado em 2026-12-24).
- [ ] Verificar que reabertura nunca combina snapshots nem descarta frame completo corrompido em todos os pontos de falha injetados.

### C. Windows/NTFS
- [ ] Executar testes em Windows x64/NTFS com build MSVC.
- [ ] Validar ReplaceFile/rename e comportamento quando destino existe/está aberto.
- [ ] Validar locks entre dois processos, encerramento forçado e reabertura.
- [ ] Medir e documentar garantias reais de flush de arquivo e metadados do diretório.
- [ ] Testar disco cheio, permissão negada, antivírus/handle aberto e caminho longo.
- [ ] Definir explicitamente suporte ou rejeição a volumes de rede/removíveis.

### D. Operação e aceite
- [ ] Definir se rotação por idade é requisito; se sim, implementar com lock e testes; se não, registrar justificativa.
- [ ] Documentar limites, recuperação manual e diagnóstico sem expor dados sensíveis.
- [ ] Anexar comandos, runner, logs e resultados ao plano/CI.
- [ ] Só marcar etapa 10 concluída após gates POSIX e Windows aplicáveis aprovados.

## Auditoria inicial do código — 2026-12-24

### Inventário confirmado até aqui

- [x] Journal agregado Rust: `crates/core/src/checkpoint_store.rs` (`TransferCheckpointStore::{open, save, load, compact, scan, replace_journal}`).
- [x] Checkpoint esparso Telegram Rust: `crates/core/src/upload_part_checkpoint.rs` (`UploadPartCheckpointStore::{save, load, remove}` e `UploadPartCheckpointTracker::{mark_completed, flush, finish}`).
- [x] Orquestração Rust: `crates/core/src/transfer_executor.rs`; a confirmação de parte configura `flush_part_interval = 1` e aguarda persistência do checkpoint esparso e do journal agregado.
- [x] Fronteira N-API: `crates/node/src/lib.rs`; `reportPartConfirmed` aguarda `report_part_confirmed_async` antes de resolver para JavaScript.
- [x] Compatibilidade TypeScript: `apps/desktop/src/telegram/upload-part-checkpoint.ts`; `storage.ts` instancia o store e `upload.ts` cria o tracker do caminho TypeScript.
- [x] Matriz de call sites fechada por `git grep`: `TransferCheckpointStore` é construído na fronteira N-API (`crates/node/src/lib.rs`) e consumido pelo `TransferExecutor`; testes cobrem abertura, save/load/compact/rotação e concorrência. `UploadPartCheckpointStore` é injetado pelo mesmo construtor N-API e consumido pelo executor; no adaptador TS, `storage.ts` instancia o store e `upload.ts` seleciona `prepareResume`/tracker legacy ou `reportPartConfirmed` no modo Rust. Nenhum outro writer de produção foi encontrado para o journal Rust.

### Achados que alteram o plano de validação

- [x] O journal Rust chama `write_all` + `sync_all` para append e `sync_all` do temporário antes do replace; em Unix também sincroniza o diretório pai.
- [x] `sync_parent_directory` no Windows é atualmente no-op. Portanto, `sync_all` do arquivo não prova, por si só, que a entrada de diretório/rename sobreviverá a perda de energia.
- [x] O store esparso Rust também sincroniza o arquivo temporário e faz replace, mas sua sincronização do diretório é Unix-only.
- [x] O store TypeScript usa arquivo temporário + `rename`, porém não chama `FileHandle.sync()`/`fsync` e não possui lock interprocessos próprio. O caminho TypeScript não pode ser tratado como equivalente em durabilidade ao store Rust.
- [x] O store TypeScript converte erro de leitura/JSON inválido em `null`; a política fail-closed versus descarte de checkpoint inválido precisa ser explicitamente reconciliada com a política Rust, que retorna erro para corrupção inválida.
- [x] O executor Rust instancia o tracker com intervalo de flush de uma parte; `reportPartConfirmed` aguarda a gravação, logo o batching temporal não deve ser presumido como janela de confirmação nesse caminho.
- [x] Confirmar os call sites de produção e a separação dos caminhos: `upload.ts` cria tracker TypeScript para o modo legacy e usa `executor.reportPartConfirmed` para o modo Rust; testes de integração existentes verificam que o modo Rust não cria tracker TypeScript concorrente.
- [ ] Registrar a condição exata de ativação/fallback e validar em teste de integração que nenhuma falha depois do início do callback Rust volta ao writer TS.
- [ ] Caracterizar comportamento de `NamedTempFile::persist` quando o destino existe e está aberto no Windows/NTFS, incluindo antivírus e handles concorrentes.
- [ ] Decidir se o store TypeScript será explicitamente classificado como legacy/fallback não durável, ou se precisa receber melhorias separadas antes de qualquer uso como caminho recuperável.
- [ ] Definir contrato de erro para corrupção: preservar arquivo/quarentena e sinalizar intervenção; não transformar silenciosamente corrupção em ausência de checkpoint.

### Execução de testes de corrupção — 2026-12-24

- [x] Adicionado `save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis`: cria dois snapshots, corrompe o checksum do segundo frame completo e comprova que `save` e `compact` falham sem modificar/remover o conteúdo corrompido.
- [x] Teste direcionado: `cargo test -p televault-core --test transfer_checkpoint_store save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis --locked` — 1 aprovado, 0 falhas.
- [x] Gates Rust: `cargo fmt --all -- --check`, `cargo test --workspace --locked` e `cargo clippy --workspace --all-targets --locked -- -D warnings` — todos aprovados; workspace integral concluído com exit code 0.
- [x] `npm run check` — aprovado (exit code 0).
- [x] `npm --workspace=apps/desktop run qa` — aprovado: 18 critérios estáticos, 14 PASS, 4 N/A visuais/paridade, 0 FAIL.
- [x] `npm test` reexecutado integralmente em 2026-12-24 via job silencioso: exit code 0; 1.814 testes, 1.808 PASS, 0 FAIL, 6 SKIP; runner reportou 207,45 s. A tentativa histórica `unknown_after_restart` permanece sem valor de aprovação, mas foi substituída por esta execução completa.
- [x] `git diff --check` — aprovado após as alterações atuais.
- [x] Evidência: o comportamento fail-closed já existia; o teste amplia a cobertura de um frame isolado para corrupção após um snapshot válido. Não foi necessária mudança em código de produção.
- [ ] Fault injection nas fronteiras de escrita, sync e publicação ainda não foi implementada; exige uma seam de IO pequena e testável, sem simular falha via permissões ou ambiente.

### Próxima sequência executável (B1)

1. Fechar mapa de call sites do journal agregado e do checkpoint esparso; registrar o dono exclusivo por modo.
2. Extrair pequenas interfaces de filesystem/replace/flush somente se necessárias para injetar falhas, sem introduzir abstração especulativa.
3. Criar testes determinísticos para falha antes/depois de `write_all`, `sync_all`, `persist` e sync do diretório; cada teste deve provar o estado recuperável após reabertura.
4. Separar testes portáveis do core de testes Windows reais. Não simular NTFS com filesystem temporário POSIX.
5. Implementar apenas correções demonstradas por testes vermelhos; manter o formato TVCP e o wire shape `UploadPartCheckpoint v1` compatíveis.
6. Rodar gates Rust focados e completos, `npm run check` e `npm test`; registrar duração e resultado.
7. Atualizar este arquivo e `plans/README.md` após cada subetapa, sem marcar garantias Windows antes do runner MSVC/NTFS.

### Revalidação sequencial — 2026-12-24

- [x] `cargo fmt --all -- --check` — PASS, exit 0.
- [x] `cargo test -p televault-core --test transfer_checkpoint_store save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis --locked` — PASS, 1 teste, 0 falhas.
- [x] `cargo test --workspace --locked` — PASS, exit 0; os 13 testes do target `transfer_checkpoint_store` passaram, assim como os demais alvos do workspace.
- [x] `cargo clippy --workspace --all-targets --locked -- -D warnings` — PASS, exit 0.
- [x] `npm run check` — PASS, exit 0.
- [x] `npm test` — PASS, exit 0; 1.814 testes, 1.808 PASS, 0 FAIL, 6 SKIP.
- [x] `npm --workspace=apps/desktop run qa` — PASS estático, 14 PASS, 4 N/A, 0 FAIL.
- [x] `git diff --check` — PASS, exit 0 após atualizar os planos.
- [ ] Fault injection nas fronteiras de escrita/sync/replace não foi executada nem implementada nesta rodada.
- [ ] Windows/MSVC/NTFS, ReplaceFile, durabilidade de metadados de diretório e cenários de disco cheio continuam pendentes.
