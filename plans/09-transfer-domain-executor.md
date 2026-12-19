# Etapa 09 — Domínio, controle e executor de transferências

**Status:** Implementado em grande parte; integração com transporte real e recuperação operacional permanecem abertas.
**Objetivo:** construir um executor genérico e testável para transferências, sem acoplar o domínio a GramJS, WebDAV, Electron ou MTProto.

## Escopo técnico

- Máquina de estados e fila FIFO.
- Retry policy determinística.
- Pause/resume/cancel cooperativos.
- Executor async com concorrência limitada.
- Journal persistido em ordem.
- Progresso baseado em bytes confirmados.
- Contexto de protocolo separado do registro genérico.
- Checkpoint esparso por parte Telegram, sem transformar conjunto de partes em contador agregado.

## Checklist de domínio

- [x] Definir estados Queued, Running, Paused, Completed, Failed e Cancelled.
- [x] Validar transições e rejeitar IDs duplicados/tamanhos inválidos.
- [x] Garantir FIFO e limite de concorrência.
- [x] Tornar progresso monotônico e limitado ao total.
- [x] Exigir bytes confirmados para concluir.
- [x] Implementar retry limitado e backoff exponencial com saturação.
- [x] Distinguir falhas transitórias de permanentes.
- [x] Implementar recuperação conservadora de Running/Paused.
- [x] Exigir offset autoritativo para reencaminhar tarefa interrompida.
- [x] Implementar pause/resume/cancel cooperativos.
- [x] Acordar workers suspensos em resume/cancel.
- [x] Impedir workers de reivindicar novas tarefas após cancelamento do lote.

## Checklist do executor

- [x] Implementar `TransferTransport` e `TransferProgress`.
- [x] Implementar `run_next` e execução concorrente limitada.
- [x] Persistir transições e progresso confirmado.
- [x] Despachar gravações bloqueantes com `spawn_blocking`.
- [x] Serializar commits do journal mesmo em cancelamento do worker async.
- [x] Rejeitar regressão ou progresso acima do tamanho.
- [x] Exigir offset final autoritativo do transporte.
- [x] Cobrir retry, persistência, cancelamento e falhas com transporte fake.

## Checklist de protocolo/checkpoint Telegram

- [x] Separar `TelegramUploadContext` do `TransferRecord`.
- [x] Validar fileId, totalParts, partBytes, prefixSha256, ownerId e dcId.
- [x] Validar quantidade exata de partes e última parte curta.
- [x] Preservar conjunto esparso de índices confirmados.
- [x] Compartilhar fixture wire format entre Rust e TypeScript.
- [x] Implementar tracker com batching, flush, retry de persistência e finish.
- [x] Integrar store opcional ao executor.
- [x] Carregar checkpoint e validar identidade antes de retomar.
- [x] Persistir confirmação individual antes de avançar progresso agregado.
- [x] Tratar confirmação duplicada/fora de ordem de forma idempotente.
- [x] Exigir todas as partes confirmadas para concluir.

## Checklist de validação

- [x] Testes unitários e async de fila, estados, retries e controles.
- [x] Testes do executor com transporte fake.
- [x] Testes de checkpoint esparso e fixture compartilhada.
- [x] Testes de locking/checkpoint store registrados.
- [x] Teste de concorrência do executor sincronizado com barreira determinística; cinco execuções consecutivas aprovadas.
- [ ] Testar integração ponta a ponta com transporte GramJS real.
- [ ] Validar pause/cancel durante I/O MTProto em andamento.
- [ ] Validar recuperação após encerramento abrupto com servidor remoto.
- [ ] Demonstrar que progresso exibido corresponde somente a confirmações do protocolo.
- [ ] Medir overhead de persistência em uploads com muitas partes.

## Critérios de aceite

- Domínio genérico não conhece detalhes de MTProto.
- Progresso e conclusão refletem confirmação real do transporte.
- Checkpoint incompatível nunca autoriza retomada parcial.
- Recuperação não confia cegamente em estado local.
- Nenhum fluxo de produção usa o executor antes da etapa GramJS e dos gates Windows.
