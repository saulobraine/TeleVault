# Subetapa 15 — Despacho real do TransferExecutor pela N-API

**Status:** Parcial. A N-API despacha o executor real e `TelegramStorage.uploadFile` possui integração GramJS opt-in; smoke nativo, recuperação no startup e gates de produção permanecem pendentes.

## Objetivo

Conectar o `TransferExecutor` real do `televault-core` a um adaptador JavaScript/GramJS pela N-API, mantendo a orquestração e persistência no Rust e o transporte MTProto no GramJS.

## Estado atual verificado

- [x] `TransferExecutor` existe no core com retry classificado, controle cooperativo, progresso confirmado, persistência incremental e concorrência limitada.
- [x] A antiga fachada `NativeTransferQueue` foi removida; a fila pública pertence ao `TransferExecutor` real.
- [x] `NativeTransportBridge` envia JSON para callback Promise e valida envelopes; não instancia nem chama `TransferExecutor`.
- [x] `TransferProgress` suporta progresso agregado e confirmação de índice de parte por canal bounded (capacidade 64).
- [x] APIs síncronas preservam erro explícito `PROGRESS_BACKPRESSURE`; novas APIs assíncronas aguardam capacidade do canal em vez de falhar quando ele está cheio.
- [x] APIs assíncronas usam acknowledgment por evento e só retornam após a persistência durável do progresso/parte confirmada; falhas do executor/journal são propagadas ao adaptador.
- [x] Contexto Telegram tipado e armazenamento durável de partes esparsas existem no core.
- [!] Smoke N-API real ainda depende de build Windows x64/MSVC; `cl.exe` não está instalado no ambiente verificado anteriormente.
- [x] `TelegramStorage.uploadFile` possui caminho GramJS opt-in por transferência, com `_uploadParts`, `reportPartConfirmed` e `_sendMedia`; execução com N-API fake aprovada, módulo nativo real pendente.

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
- [x] Manter a integração Telegram atrás de contexto tipado/versionado e confirmação esparsa durável.
- [x] Integrar GramJS de forma opt-in; manter feature flag desligada por padrão e TypeScript como fonte oficial até todos os gates.

## Contrato de progresso e Telegram (gate separado)

- [x] Expor progresso agregado incremental pela N-API: o callback JS chama `reportProgress(id, confirmedBytes)`, que aguarda persistência durável no core.
- [x] Expor `reportPartConfirmed(id, partIndex)` pela N-API; índices zero-based aceitam zero e rejeitam valores negativos/fracionários/fora do safe integer.
- [x] Encaminhar contexto Telegram tipado ao callback JavaScript via `runNext(protocolContextJson?)`, em envelope `schemaVersion: 1` com validação estrita e limite de 64 KiB.
- [x] Configurar diretório opcional de checkpoints esparsos no construtor N-API; contexto Telegram é rejeitado antes de iniciar o transporte se o store durável não estiver configurado.
- [x] Implementar backpressure bounded; APIs assíncronas aguardam capacidade e APIs síncronas falham explicitamente, sem descartar confirmação silenciosamente.
- [x] Adicionar acknowledgment por evento após persistência durável do checkpoint; o adaptador aguarda o resultado antes de prosseguir.
- [x] Carregar `resumed_parts` do checkpoint validado no core e encaminhar o contexto atualizado ao callback JavaScript.
- [x] Integrar o callback GramJS para chamar `reportPartConfirmed` somente após sucesso de `SaveFilePart`/`SaveBigFilePart`.
- [x] Persistir confirmações fora de ordem, duplicadas e parte final curta com a semântica já coberta no core.
- [x] Só marcar Completed depois de todas as partes e confirmação final de `_sendMedia`.
- [x] Preservar BotPool, DC pool, FloodWait, retry específico GramJS, sessão revogada e fallback de bot reutilizando as mesmas funções; matriz real no módulo nativo ainda pendente.

## Testes obrigatórios

- [x] Testar contrato puro dos envelopes: sucesso, falha retryable, malformed JSON, limites e campos extras.
- [x] Testar backpressure do canal de progresso: APIs síncronas falham explicitamente quando cheia; APIs assíncronas aguardam capacidade, esperam acknowledgment de persistência e propagam falhas/encerramento do receiver.
- [x] Testar integração do acknowledgment contra journal real: o transporte reabre o checkpoint e verifica o offset antes de `report_async` retornar.
- [x] Adicionar smoke Node para sucesso, retry, snapshot, reopen, lease exclusivo, pause na fronteira do callback, progresso incremental via `reportProgress` e confirmação esparsa via `reportPartConfirmed` com contexto Telegram versionado.
- [~] O smoke Node atualizado ainda não foi executado contra o binário N-API real; build Windows x64/MSVC segue bloqueado pela ausência de `cl.exe`.
- [x] Testar lease exclusivo do journal no crate N-API.
- [~] Smoke real N-API preparado, mas ainda não executado: build Windows x64/MSVC bloqueado pela ausência de `cl.exe`.
- [ ] Testar concorrência/backpressure do executor real sem starvation em módulo nativo.
- [ ] Testar cancelamento real durante callback pendente e recuperação após restart.
- [ ] Testar falha de checkpoint antes/depois do callback e recuperação após reopen no módulo nativo.
- [x] Cobrir no core confirmação de partes fora de ordem, duplicada, inválida e falha de persistência; smoke N-API correspondente está preparado, aguardando binário Windows real.
- [ ] Executar smoke N-API de confirmação esparsa contra o binário real em Windows x64/MSVC.
- [x] Testes de integração GramJS com N-API fake comparando confirmação, retomada, erro de upload/mídia e ownership de checkpoint.
- [ ] Testes de paridade em Telegram real, com módulo N-API Windows x64/MSVC, comparando resultados, erros e telemetria com TypeScript.

## Critérios de aceite

1. A N-API despacha o `TransferExecutor` real; não existe uma segunda máquina de estados divergente.
2. O journal é a fonte persistida de estado e toda mutação é durável antes de ser publicada.
3. Erros mantêm classificação retryable/permanent e contexto útil.
4. Progresso representa somente bytes/partes confirmados pelo transporte.
5. Nenhum suporte Telegram é anunciado antes do gate de confirmação incremental e envio final.
6. Build, smoke e testes reais em Windows x64/MSVC aprovados.
7. Rollback TypeScript continua possível sem migração destrutiva de dados.

## Riscos / decisões abertas

- Cada instância N-API serializa seu callback; a integração cria uma instância por identidade de checkpoint e permite uploads de identidades distintas em paralelo. A concorrência no módulo nativo real ainda precisa de soak.
- O controle compartilhado do `run_available` pausa/cancela o lote inteiro. A API N-API deve decidir explicitamente entre controle por transferência e controle por lote.
- A API atual de callback request/response não transporta eventos de progresso em streaming; não reutilizá-la como se suportasse confirmação de partes.
- O adaptador permite um `runNext` por instância; a integração cria instâncias independentes por identidade, com lock local para evitar dois writers no mesmo checkpoint. A fila global multi-transferência e a recuperação de journal no startup permanecem pendentes.
- Pause durante callback só segura a confirmação de conclusão na fronteira; o adaptador GramJS deve cooperar internamente para pausar o envio de partes.
- A lease evita múltiplos executores no mesmo processo para o mesmo journal; coordenação de ownership entre processos e executores concorrentes ainda requer validação específica.
- A antiga fachada N-API de fila foi removida para não manter duas máquinas de estado públicas divergentes.

## Plano detalhado de fechamento N-API

### A. Contrato e lifecycle
- [ ] Auditar exports N-API e loader TS contra a versão real do addon.
- [ ] Validar construção, enqueue durável, runNext, snapshot, pause, resume, cancel e close.
- [ ] Validar comportamento de close durante callback ativo e liberação de lease em todos os caminhos.
- [ ] Definir escopo de controle por transferência versus lote e documentar limitação atual.
- [ ] Definir associação persistente entre TransferRecord e contexto de protocolo sem dependência posicional.

### B. Backpressure e concorrência
- [ ] Executar smoke real com fila cheia, produtor lento e callback lento.
- [ ] Provar acknowledgment somente após persistência durável.
- [ ] Provar ausência de perda/reordenação indevida de confirmações.
- [ ] Testar múltiplas identidades em paralelo e mesma identidade serializada.
- [ ] Testar starvation/fairness e limites de memória sob carga.
- [ ] Testar cancelamento/close enquanto aguardando backpressure.

### C. Crash e recuperação
- [ ] Injetar falha antes/depois do callback, antes/depois do acknowledgment e durante persistência.
- [ ] Reabrir journal com addon real e validar lease/estado.
- [ ] Integrar o coordinator da etapa 11 antes de retomar transferências.
- [ ] Testar confirmação remota com crash antes do checkpoint e envio final ambíguo.

### D. Gate de aceite
- [ ] Executar npm run rust:build:native em Windows x64/MSVC.
- [ ] Executar npm run rust:test:native no artefato gerado.
- [ ] Executar matriz Telegram de teste com addon real.
- [ ] Executar stress/soak e comparar com TypeScript.
- [ ] Manter flag desligada por padrão até aprovação da etapa 14.
