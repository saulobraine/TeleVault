# Subetapa 15 — Despacho real do TransferExecutor pela N-API

**Status:** Parcial. A fachada N-API agora despacha o `TransferExecutor` real para transferências genéricas; smoke nativo e integração Telegram incremental permanecem pendentes.

## Objetivo

Conectar o `TransferExecutor` real do `televault-core` a um adaptador JavaScript/GramJS pela N-API, mantendo a orquestração e persistência no Rust e o transporte MTProto no GramJS.

## Estado atual verificado

- [x] `TransferExecutor` existe no core com retry classificado, controle cooperativo, progresso confirmado, persistência incremental e concorrência limitada.
- [x] `NativeTransferQueue` expõe FIFO/transições e journal; é uma fachada separada e não despacha o executor.
- [x] `NativeTransportBridge` envia JSON para callback Promise e valida envelopes; não instancia nem chama `TransferExecutor`.
- [x] `TransferProgress` suporta progresso agregado e confirmação de índice de parte por canal bounded (capacidade 64).
- [x] APIs síncronas preservam erro explícito `PROGRESS_BACKPRESSURE`; novas APIs assíncronas aguardam capacidade do canal em vez de falhar quando ele está cheio.
- [x] APIs assíncronas usam acknowledgment por evento e só retornam após a persistência durável do progresso/parte confirmada; falhas do executor/journal são propagadas ao adaptador.
- [x] Contexto Telegram tipado e armazenamento durável de partes esparsas existem no core.
- [!] Smoke N-API real ainda depende de build Windows x64/MSVC; `cl.exe` não está instalado no ambiente verificado anteriormente.
- [ ] Nenhum fluxo GramJS real é executado pelo executor Rust neste estado.

## Contrato da primeira integração (transferências genéricas)

- [x] Criar adaptador `TransferTransport` no crate N-API que invoque callback JS assíncrono via `ThreadsafeFunction` + Promise.
- [x] Serializar `TransferRecord` em envelope `schemaVersion: 1` e validar tamanho/forma antes de atravessar N-API.
- [x] Mapear sucesso e falha para `Result<u64, TransferFailure>`, preservando classificação retryable/permanent.
- [x] Expor `NativeTransferExecutor` com `Arc<TransferExecutor>`, adaptador, controle e journal.
- [x] Expor enqueue durável, `runNext`, snapshot, pause, resume, cancel e close.
- [x] Remover a fachada N-API `NativeTransferQueue` independente; a fila pública N-API agora pertence ao executor real.
- [x] Impedir duas instâncias ativas no mesmo processo de assumirem o mesmo journal; lease liberado por `close` e protegido durante execução.
- [x] Falha de persistência continua impedindo publicação de mutação no core; teste de journal/reopen aprovado na etapa anterior.
- [~] Pause solicitado durante callback assíncrono segura a confirmação de conclusão na fronteira do callback; pausa granular dentro da operação ainda depende de cooperação do adaptador JS.
- [ ] Não declarar suporte a contexto Telegram ou confirmação esparsa nesta primeira integração.
- [ ] Manter feature flag desligada e TypeScript como fonte oficial.

## Contrato de progresso e Telegram (gate separado)

- [x] Expor progresso agregado incremental pela N-API: o callback JS chama `reportProgress(id, confirmedBytes)`, que aguarda persistência durável no core.
- [ ] Expor confirmação esparsa de partes pela N-API e encaminhar contexto Telegram tipado; o contrato atual ainda cobre somente progresso agregado genérico.
- [ ] Cada confirmação de parte precisa ser emitida somente após sucesso real de `SaveFilePart`/`SaveBigFilePart` e aguardar acknowledgment durável do checkpoint.
- [x] Implementar backpressure bounded; APIs assíncronas aguardam capacidade e APIs síncronas falham explicitamente, sem descartar confirmação silenciosamente.
- [x] Adicionar acknowledgment por evento após persistência durável do checkpoint; o adaptador aguarda o resultado antes de prosseguir.
- [ ] Serializar `TransferProtocolContext` com validação de identidade e limites estritos.
- [ ] Carregar `resumed_parts` do checkpoint validado e encaminhá-las ao worker GramJS.
- [ ] Persistir confirmações fora de ordem, duplicadas e parte final curta com a semântica já coberta no core.
- [ ] Só marcar Completed depois de todas as partes e confirmação final do envio da mídia.
- [ ] Preservar BotPool, DC pool, FloodWait, retry específico GramJS, sessão revogada e fallback `sendFile`.

## Testes obrigatórios

- [x] Testar contrato puro dos envelopes: sucesso, falha retryable, malformed JSON, limites e campos extras.
- [x] Testar backpressure do canal de progresso: APIs síncronas falham explicitamente quando cheia; APIs assíncronas aguardam capacidade, esperam acknowledgment de persistência e propagam falhas/encerramento do receiver.
- [x] Testar integração do acknowledgment contra journal real: o transporte reabre o checkpoint e verifica o offset antes de `report_async` retornar.
- [x] Adicionar smoke Node para sucesso, retry, snapshot, reopen, lease exclusivo, pause na fronteira do callback e progresso incremental via `reportProgress`.
- [~] O smoke Node atualizado ainda não foi executado contra o binário N-API real; build Windows x64/MSVC segue bloqueado pela ausência de `cl.exe`.
- [x] Testar lease exclusivo do journal no crate N-API.
- [~] Smoke real N-API preparado, mas ainda não executado: build Windows x64/MSVC bloqueado pela ausência de `cl.exe`.
- [ ] Testar concorrência/backpressure do executor real sem starvation em módulo nativo.
- [ ] Testar cancelamento real durante callback pendente e recuperação após restart.
- [ ] Testar falha de checkpoint antes/depois do callback e recuperação após reopen no módulo nativo.
- [ ] Testar confirmação de partes fora de ordem, duplicada, inválida e falha de persistência.
- [ ] Testes de integração GramJS comparando resultados, erros e telemetria com TypeScript.

## Critérios de aceite

1. A N-API despacha o `TransferExecutor` real; não existe uma segunda máquina de estados divergente.
2. O journal é a fonte persistida de estado e toda mutação é durável antes de ser publicada.
3. Erros mantêm classificação retryable/permanent e contexto útil.
4. Progresso representa somente bytes/partes confirmados pelo transporte.
5. Nenhum suporte Telegram é anunciado antes do gate de confirmação incremental e envio final.
6. Build, smoke e testes reais em Windows x64/MSVC aprovados.
7. Rollback TypeScript continua possível sem migração destrutiva de dados.

## Riscos / decisões abertas

- A bridge atual serializa callbacks globalmente; avaliar multiplexação por transferência antes de ativar concorrência maior.
- O controle compartilhado do `run_available` pausa/cancela o lote inteiro. A API N-API deve decidir explicitamente entre controle por transferência e controle por lote.
- A API atual de callback request/response não transporta eventos de progresso em streaming; não reutilizá-la como se suportasse confirmação de partes.
- O adaptador serializa callbacks e permite apenas um `runNext` por instância; concorrência por transferência exige multiplexação/backpressure explícitos.
- Pause durante callback só segura a confirmação de conclusão na fronteira; o adaptador GramJS deve cooperar internamente para pausar o envio de partes.
- A lease evita múltiplos executores no mesmo processo para o mesmo journal; coordenação de ownership entre processos e executores concorrentes ainda requer validação específica.
- A antiga fachada N-API de fila foi removida para não manter duas máquinas de estado públicas divergentes.
