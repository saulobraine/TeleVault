# Subetapa 15 — Despacho real do TransferExecutor pela N-API

**Status:** Planejada; implementação não iniciada. Esta subetapa detalha o próximo incremento da etapa 12 sem declarar a bridge genérica atual como executor.

## Objetivo

Conectar o `TransferExecutor` real do `televault-core` a um adaptador JavaScript/GramJS pela N-API, mantendo a orquestração e persistência no Rust e o transporte MTProto no GramJS.

## Estado atual verificado

- [x] `TransferExecutor` existe no core com retry classificado, controle cooperativo, progresso confirmado, persistência incremental e concorrência limitada.
- [x] `NativeTransferQueue` expõe FIFO/transições e journal; é uma fachada separada e não despacha o executor.
- [x] `NativeTransportBridge` envia JSON para callback Promise e valida envelopes; não instancia nem chama `TransferExecutor`.
- [x] `TransferProgress` suporta progresso agregado e confirmação de índice de parte.
- [x] Contexto Telegram tipado e armazenamento durável de partes esparsas existem no core.
- [!] Smoke N-API real ainda depende de build Windows x64/MSVC; `cl.exe` não está instalado no ambiente verificado anteriormente.
- [ ] Nenhum fluxo GramJS real é executado pelo executor Rust neste estado.

## Contrato da primeira integração (transferências genéricas)

- [ ] Criar adaptador `TransferTransport` no crate N-API que invoque callback JS assíncrono.
- [ ] Serializar `TransferRecord` com schema versionado e validar tamanho/forma antes de atravessar N-API.
- [ ] Mapear respostas de sucesso e falha para `Result<u64, TransferFailure>`, preservando classificação retryable.
- [ ] Expor uma fachada `NativeTransferExecutor` que possua `Arc<TransferExecutor>`, adaptador e controle.
- [~] Core agora expõe `TransferExecutor::enqueue`, persistindo snapshot candidato antes de publicar a mutação; teste de reopen aprovado. Falta expor essa operação pela N-API e consolidar a fila N-API em uma única máquina de estados.
- [ ] Expor `runNext`/execução limitada, snapshot, pause, resume e cancel com semântica consistente.
- [ ] Garantir que falha de persistência impeça publicação do estado em memória.
- [ ] Não declarar suporte a contexto Telegram ou confirmação esparsa nesta primeira integração.
- [ ] Manter feature flag desligada e TypeScript como fonte oficial.

## Contrato de progresso e Telegram (gate separado)

- [ ] Definir canal bidirecional de eventos para progresso; resposta final isolada não basta para confirmar partes incrementais.
- [ ] Cada confirmação de parte precisa ser emitida somente após sucesso real de `SaveFilePart`/`SaveBigFilePart`.
- [ ] Implementar backpressure bounded; evitar fila de eventos ilimitada e não descartar confirmação silenciosamente.
- [ ] Serializar `TransferProtocolContext` com validação de identidade e limites estritos.
- [ ] Carregar `resumed_parts` do checkpoint validado e encaminhá-las ao worker GramJS.
- [ ] Persistir confirmações fora de ordem, duplicadas e parte final curta com a semântica já coberta no core.
- [ ] Só marcar Completed depois de todas as partes e confirmação final do envio da mídia.
- [ ] Preservar BotPool, DC pool, FloodWait, retry específico GramJS, sessão revogada e fallback `sendFile`.

## Testes obrigatórios

- [ ] TDD do adaptador: sucesso, falha retryable, falha permanente, rejeição de Promise e JSON inválido.
- [ ] Testar que execução real altera o mesmo snapshot/journal que a fachada expõe.
- [ ] Testar concorrência limitada e backpressure sem starvation.
- [ ] Testar pause/cancel durante callback pendente e durante retry.
- [ ] Testar falha de checkpoint antes/depois do callback e recuperação após reopen.
- [ ] Testar confirmação de partes fora de ordem, duplicada, inválida e falha de persistência.
- [ ] Smoke real N-API em Windows x64/MSVC com callback Promise real do Node.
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
- A fila N-API atual e o executor não podem manter cópias independentes do mesmo journal em execução simultânea.
