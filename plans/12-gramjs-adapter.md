# Etapa 12 — Adaptador GramJS e integração Telegram

**Status:** Parcial. A superfície de controle N-API e o adaptador de callbacks foram adicionados; a execução do fluxo real de produção ainda não está integrada.
**Objetivo:** conectar o executor Rust ao transporte GramJS sem reimplementar MTProto e sem perder os comportamentos existentes do TeleVault.

## Fronteira arquitetural obrigatória

- Rust orquestra fila, estado, controle, checkpoint e política genérica.
- GramJS continua responsável por MTProto e chamadas Telegram.
- Não reimplementar protocolo MTProto em Rust.
- TypeScript/GramJS continua fonte oficial até paridade comprovada.
- O adaptador não pode alterar seleção de bot/DC, rate limiting ou fallback.

## Comportamentos que devem ser preservados

- BotPool e seleção/rotação de bot.
- MediaDcConnectionPool e gerenciamento de DC.
- FloodWait e rate limiting.
- Retry específico do GramJS e classificação de erros.
- Sessão revogada e erros de autenticação.
- Fallback para `sendFile`.
- Envio final de mídia e confirmação do Telegram.
- Upload de partes pequenas/grandes com `SaveFilePart`/`SaveBigFilePart`.
- Confirmação de parte somente após resposta de sucesso do Telegram.

## Decisões obrigatórias antes da integração de produção

A inspeção de `TelegramStorage.uploadFile` / `_uploadParts` identificou três condições que impedem ligar o executor diretamente sem refatoração prévia:

1. **Plano de upload único:** o cálculo de `fileId`, `partSize`, `totalParts`, `prefixSha256`, `ownerId` e `dcId` hoje acontece dentro de `_uploadParts`. Deve ser extraído para um plano imutável compartilhado entre o contexto Rust e os workers GramJS; não duplicar esse cálculo em dois caminhos.
2. **Ownership exclusivo do checkpoint:** Rust e `UploadPartCheckpointStore` TypeScript escrevem o mesmo formato/arquivo, mas o store TypeScript não usa o lock interprocesso do Rust. A integração deve escolher um único escritor (Rust) e fazer os workers TypeScript apenas consumirem `resumedParts` e notificarem confirmação depois do RPC. Não executar os dois trackers em paralelo.
3. **Fronteira de conclusão:** o callback N-API só pode retornar sucesso depois de `_uploadParts` e `_sendMedia`/`sendFile` confirmarem a mídia. Erro de checkpoint Rust não pode ser convertido no fallback genérico de `_tryParallelUpload` para `sendFile`.

Há ainda uma limitação de despacho: `NativeTransferExecutor.runNext` atualmente permite uma única chamada ativa e o callback N-API serializa as operações. A integração de produção precisa preservar concorrência existente ou explicitar um limite seguro; contexto Telegram precisa permanecer associado ao ID correto da transferência. Não usar uma chamada concorrente de `runNext` com contexto posicional, pois duas tarefas poderiam reivindicar registros em ordem diferente.

## Checklist de implementação

- [x] Expor `NativeTransferControl` em N-API.
- [x] Expor pause/resume/cancel/isCancelled/waitUntilRunning.
- [x] Validar exports obrigatórios no loader TypeScript.
- [x] Criar adaptador `telegram-transfer-control.ts` para callbacks GramJS.
- [x] Testar mapeamento dos callbacks e erro de cancelamento.
- [x] Integrar controle Rust opcional ao ciclo de vida de upload WebDAV → Telegram: pause/resume/cancel são espelhados ao handle nativo e os callbacks existentes do GramJS consultam o controle nativo.
- [x] Manter o recurso opt-in (`TELEVAULT_RUST_CORE_TRANSFER_CONTROL=1`); ausência/falha do módulo mantém o controle TypeScript como fallback.
- [x] Testar opt-in desligado, falha de loader, pause/resume/cancel e propagação de cancelamento.
- [x] Definir contrato JS assíncrono N-API com `ThreadsafeFunction` + Promise, serialização e envelopes JSON validados; a fachada do executor usa o mesmo padrão por adaptador próprio.
- [x] Adicionar `NativeTransferExecutor` N-API conectado ao `TransferExecutor` real para transferências genéricas, com journal único, enqueue durável, retry classificado, snapshot e controle na fronteira do callback. Smoke nativo preparado, aguardando MSVC.
- [~] A antiga fachada FIFO `NativeTransferQueue` foi removida após ser substituída por `NativeTransferExecutor`, que usa a fila interna real do core e o journal obrigatório.
- [x] Despachar `TransferExecutor` por N-API para transporte genérico e encaminhar contexto Telegram tipado/versionado, checkpoints esparsos e `reportPartConfirmed` com acknowledgment durável.
- [ ] Integrar o callback de produção GramJS ao `NativeTransferExecutor`; o contrato N-API já está disponível, mas o fluxo `TelegramStorage.uploadFile` ainda não o utiliza.
- [~] Backpressure serial implementado (mutex async + TSFN queue size 1) e `runNext` único por executor; multiplexação/concorrência por transferência permanece pendente.
- [ ] Propagar erros GramJS tipados sem perder stack/contexto útil.
- [ ] Encaminhar contexto de protocolo e identidade do checkpoint.
- [ ] Carregar partes confirmadas e passar `resumed_parts` ao worker.
- [ ] Chamar confirmação Rust somente depois de sucesso de SaveFilePart/SaveBigFilePart.
- [ ] Integrar pausa/cancelamento ao ciclo de vida de cada worker.
- [ ] Preservar BotPool, DC pool, FloodWait, retries, sessão revogada e fallback.
- [ ] Integrar envio final e só marcar Completed após confirmação final.
- [ ] Manter feature flag desligada até todos os gates passarem.

## Checklist de testes

- [x] Testar semântica pause/resume/cancel no core.
- [x] Testar callbacks do adaptador TypeScript.
- [x] Testar validação pura dos envelopes de transporte JSON no crate N-API.
- [~] Smoke de Promise/rejeição/serialização concorrente da ponte JavaScript adicionado ao script nativo; execução aguarda build MSVC (`cl.exe` ausente).
- [ ] Testar upload com partes fora de ordem.
- [ ] Testar confirmação duplicada e falha de persistência.
- [ ] Testar FloodWait e retomada respeitando rate limit.
- [ ] Testar falha de DC e troca de conexão.
- [ ] Testar sessão revogada e fallback para sendFile.
- [ ] Testar cancelamento durante upload e garantir que worker não confirma parte não aceita.
- [ ] Testar pause durante operação em andamento e retomada sem duplicação.
- [ ] Testar restart e reconciliação com estado remoto.
- [ ] Comparar resultado, erros e telemetria com o fluxo TypeScript atual.

## Critérios de aceite

- Nenhuma confirmação de parte antes da confirmação real do Telegram.
- Nenhuma perda de comportamento existente do pipeline.
- Rust não assume responsabilidade por MTProto.
- Upload e envio final são equivalentes ao fluxo TypeScript.
- Rollback para TypeScript pode ser acionado sem alterar dados persistidos.
