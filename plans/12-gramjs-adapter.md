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

## Checklist de implementação

- [x] Expor `NativeTransferControl` em N-API.
- [x] Expor pause/resume/cancel/isCancelled/waitUntilRunning.
- [x] Validar exports obrigatórios no loader TypeScript.
- [x] Criar adaptador `telegram-transfer-control.ts` para callbacks GramJS.
- [x] Testar mapeamento dos callbacks e erro de cancelamento.
- [x] Integrar controle Rust opcional ao ciclo de vida de upload WebDAV → Telegram: pause/resume/cancel são espelhados ao handle nativo e os callbacks existentes do GramJS consultam o controle nativo.
- [x] Manter o recurso opt-in (`TELEVAULT_RUST_CORE_TRANSFER_CONTROL=1`); ausência/falha do módulo mantém o controle TypeScript como fallback.
- [x] Testar opt-in desligado, falha de loader, pause/resume/cancel e propagação de cancelamento.
- [~] Definir contrato inicial JS assíncrono N-API: `NativeTransportBridge` usa `ThreadsafeFunction` + Promise, serializa chamadas e valida envelopes JSON; ainda não está conectado ao `TransferExecutor`.
- [x] Expor fila FIFO por N-API com journal opcional (`checkpointPath`), persistência antes de confirmar transições e restauração do último snapshot; `cargo test -p televault-node --locked` (5 testes) aprovado.
- [ ] Expor/despachar `TransferExecutor` por N-API; a fila persistente ainda não executa transporte.
- [~] Implementar backpressure serial na ponte N-API (mutex async + TSFN queue size 1); integração de concorrência com `TransferExecutor` permanece pendente.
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
