# Inventário técnico inicial — uploads parados e integridade

Data da inspeção: 2026-12-22
Estado: **parcial / somente leitura**
Base observada: branch `fix/test-suite-concurrency-default`, HEAD `298df64`.
Este documento registra o código lido nesta sessão; não constitui causa-raiz nem validação de runtime.

## 1. Alerta de escopo: há mais de um caminho chamado upload

O código contém pelo menos dois fluxos distintos que precisam ser separados na investigação:

1. **Fila de envio de arquivos pela UI para o DriveServer local:** `renderer/modules/files-view.ts` → IPC `uploadArquivos` → `src/main/ipc/upload-actions.ts` → HTTP loopback `MKCOL/PUT` → DriveServer/WebDAV. Esse caminho não é, por si só, o upload MTProto para o Telegram.
2. **Upload de mídia/partes para Telegram MTProto:** `TelegramStorage._uploadParts` → workers concorrentes → `SaveFilePart/SaveBigFilePart` → `_sendMedia`/GramJS `sendFile`. Esse é o caminho que usa part sizes, lanes, bot pool e checkpoints de partes.

Não correlacionar logs ou testes dos dois fluxos sem identificar o ID de transferência e a origem da operação.

## 2. Componentes identificados

| Camada | Arquivo/símbolo | Responsabilidade observada |
|---|---|---|
| UI: fila WebDAV local | `renderer/modules/files-view.ts` | Renderiza fila de uploads e chama IPC `uploadArquivos`. |
| UI: integridade | `renderer/modules/drive-view.ts` | Botão `btnVerifyIntegrity` chama IPC `verificarIntegridade`; renderiza resultado agregado. |
| IPC | `src/main/ipc/ipc-handlers.ts` | Registra canais IPC e aplica envelope/logging; canal `verificarIntegridade` roteado para handler. |
| IPC: envio WebDAV | `src/main/ipc/upload-actions.ts` / `handleUploadArquivos` | Valida paths/arquivos, cria pastas via MKCOL, envia PUT loopback, concorrência limitada e até 3 tentativas para erros classificados como retryable. |
| Engine | `src/engine/engine-facade.ts` | Fachada da aplicação; mantém `IntegrityChecker`, TelegramStorage e estado/telemetria. |
| Telegram transport/storage | `src/telegram/storage.ts` / `TelegramStorage` | Cria GramJS client, instrumenta RPC, configura pool e store de checkpoints de partes. |
| Telegram upload | `src/telegram/upload.ts` / `_uploadParts` | Calcula part size/count, abre handle do arquivo, valida versão/hash, prepara retomada e dispara workers. |
| Worker de partes | `src/telegram/upload.ts` / `_runUploadWorker` | Reserva índice de parte, lê slice/prefetch, cria SaveFilePart/SaveBigFilePart, envia, persiste parte concluída e atualiza callback de progresso. |
| Retry/lanes | `src/telegram/upload.ts` / `_sendPartWithRetry` | Adquire lane, envia com timeout, classifica flood/rede/erro, libera lease em finally. |
| Timeout/slice | `src/telegram/upload-helpers.ts` | `sendPartWithTimeout`, aquisição/liberação de lane e prefetch/read de slices. |
| Checkpoint multipart | `src/telegram/upload-part-checkpoint.ts` | SHA-256 do arquivo, validação de identidade e metadados, persistência JSON atômica de partes concluídas. |
| Integridade | `src/engine/integrity-checker.ts` | Valida metadados do índice, metadados criptográficos, msgId, tamanho cifrado esperado e opcionalmente existência remota das mensagens. |
| UI transferências | `renderer/modules/transfers-view.ts`, `transfers-tracker.ts` | Poll/render de atividade, contadores, velocidade agregada e histórico; usa dados de `state.activity`/telemetria. |

## 3. Fluxo MTProto observado no código

1. `_uploadParts(localPath, size, name, ...)` determina tamanho e quantidade de partes e calcula workers como mínimo entre partes e lanes disponíveis.
2. Abre um `FileHandle`; verifica tamanho e versão do arquivo (dev/ino/size/mtimeNs/ctimeNs).
3. Para uploads acompanhados pelo checkpoint (a partir de 10 MiB), calcula SHA-256 do handle e valida novamente a versão do arquivo.
4. Deriva fileId determinístico do hash/conteúdo e parâmetros do upload; chama `prepareResume` para recuperar conjunto de partes concluídas.
5. Inicia `workerCount` chamadas de `_runUploadWorker` com `Promise.allSettled`.
6. Cada worker incrementa `state.next`, lê slice (com prefetch), cria `SaveFilePart` ou `SaveBigFilePart` e chama `_sendPartWithRetry`.
7. Após envio bem-sucedido, marca a parte concluída no tracker e só então incrementa `state.uploaded` e chama `onProgress`.
8. Ao final, revalida a versão/hash do handle; se arquivo mudou, invalida checkpoint. Se houve erro, tenta flush do tracker e propaga erro. Em sucesso, finaliza/remover checkpoint.
9. O retorno é `InputFile`/`InputFileBig`; publicação da mídia ocorre em `_sendMedia` via pool e `client.sendFile`.

### Observações confirmadas por leitura
- O progresso de partes é incrementado depois de `_sendPartWithRetry` resolver e depois de `tracker.markCompleted` (se tracker existir). Portanto, progresso da parte nesse callback representa confirmação do RPC de parte, não apenas bytes lidos do disco.
- `_runUploadWorker` grava o erro em `ctx.state.error`; `_sendPartWithRetry` libera a lane no bloco `finally` quando há lease.
- Timeout de parte é produzido por `sendPartWithTimeout` como `ETIMEDOUT/isPartTimeout`. O código contém comentário explícito de resultado remoto ambíguo e tenta falhar sem retry concorrente da mesma operação.
- O código contém tratamento de FloodWait com teto de oito ocorrências e retry transitório limitado; o fluxo deve ser verificado em conjunto com o estado efetivo da versão/commit.
- O checkpoint intra-mensagem é habilitado a partir de 10 MiB e guarda fileId, totalParts, partBytes, completedParts, contentSha256, ownerId/DC e updatedAt. A gravação usa arquivo temporário e rename.

## 4. Integridade: significado exato do botão

A UI `DriveView._verifyIntegrity()` chama `verificarIntegridade`. O handler delega a `Engine.verificarIntegridade` e o engine usa `IntegrityChecker.verify`.

Na implementação lida, o checker:
- percorre os nós de arquivo do índice;
- classifica arquivos cifrados e valida presença de `fileId/wrappedKey`;
- quando há masterKey, tenta desembrulhar a chave do arquivo;
- valida `msgId` inteiro em cada parte;
- compara `encSize` com `encryptedSizeForPlain(size)`;
- se `verificarRemoto` estiver ativo, agrupa por chat e consulta `messagesExist` em lotes de até 100 IDs;
- retorna contagens, erros e `remoteChecked`.

**Limite importante:** esse checker, no código inspecionado, não baixa o conteúdo de cada mensagem nem recalcula hash SHA-256 dos bytes remotos contra o arquivo local. Assim, “integridade OK” significa consistência estrutural/criptográfica de metadados e, quando habilitado, existência das mensagens remotas — não prova end-to-end de igualdade de conteúdo. A falha do checker pode ser por metadados, chave, msgId, tamanho cifrado ou mensagem ausente.

## 5. UI de transferências e progresso

- `TransfersView.onStateChange` recebe `RendererState`, atualiza `TransferHistoryTracker`, velocidade da barra lateral e agenda render.
- A renderização da lista usa `state.activity`, `state.transferHistory` e telemetria (`transferSpeedBps`, `queuedUploads`, `pendingSyncCount`).
- O renderer limita o ritmo normal de renderização a um tick de 1 segundo; o estado é obtido pelo mecanismo de atualização/polling da aplicação.
- Ainda falta ligar, para a operação concreta, o callback de progresso MTProto a `state.activity` e a origem do valor 0 B/ETA -- isso requer ler o controller/PUT/telemetria correspondente e correlacionar o ID real do upload.

## 6. Testes existentes candidatos à próxima fase

A listagem de `apps/desktop/tests` inclui, entre outros:
- `p0-put-active-send-progress.test.js`
- `p0-put-progress-ack-order.test.js`
- `p0-put-progress-sent-not-received.test.js`
- `p0-put-queued-progress-heartbeat.test.js`
- `p0-upload-bridge-progress-ack.test.js`
- `p0-upload-log-instrumentation.test.js`
- `p0-upload-pool-wait-log.test.js`
- `p0-upload-queue-fail-fast.test.js`
- `upload-concurrency.test.js`, `upload-congestion-control.test.js`, `upload-stall-timeout.test.js`
- `upload-checkpoint.test.js`, `telegram-upload-timeout.test.js`, `telegram-part-size-contract.test.js`
- `put-upload-hunt.test.js`, `put-neterror-hunt-onyx.test.js`, `put-publication-intent.test.js`

A existência dos testes não equivale à sua execução nesta etapa.

## 7. Lacunas de evidência / próximas leituras

1. Identificar qual fluxo e ID de operação correspondem ao sintoma relatado (Telegram MTProto versus WebDAV PUT loopback).
2. Ler o trecho restante de `upload.ts` para mapear integralmente `uploadFile`, callbacks de publicação e transições finais.
3. Ler `Engine.verificarIntegridade`, `IntegrityChecker` wiring e fonte dos metadados do índice para explicar exatamente a mensagem observada pelo usuário.
4. Seguir o controlador de transferência PUT e `TelemetryCollector` para explicar como `done`, `speedBps`, queued/stalled e ETA são calculados.
5. Inspecionar `MediaDcConnectionPool`, `BotPool` e `instrumentRpc` para waits, leases, contadores e timeouts.
6. Correlacionar logs reais por ID sem expor tokens/sessões. O log anterior mencionado na conversa precisa ser reaberto no ambiente de usuário antes de afirmar causa.
7. Só depois executar a matriz de testes controlados, um por um, em fixture/conta Telegram isolada; não executar upload real nem alterar checkpoints de produção.

## 8. Estado e limitações desta inspeção

- Inspeção somente leitura; nenhum teste foi executado nesta continuação.
- Nenhuma causa-raiz foi comprovada.
- A branch dedicada não foi criada porque o working tree contém alterações rastreadas e não rastreadas que não pertencem com segurança a esta tarefa.
- O inventário permanece parcial: falta correlação de cada operação com os detalhes de transporte/DC e confirmação da configuração runtime de retry park.


## 9. Correlação com logs locais — 22/12/2026

Fonte inspecionada: `%APPDATA%\\TeleVault\\dados\\logs\\main-2026-12-22.log`. Os dados abaixo foram agregados localmente; nomes de arquivos, caminhos e IDs de transferência foram omitidos do relatório.

### Evidência observada

- 1.913 registros de transição `[engine] stalled=true` no dia.
- 1.287 linhas contendo `ETIMEDOUT`.
- 202 registros `timeout-part-send` com decisão `fail-ambiguous`.
- 202 registros de `fail-ambiguous` e 198 entradas em `retry-park`.
- Há exemplos explícitos de falha na parte `0/N`, inclusive operações com milhares de partes. Portanto, nesses casos o envio não chegou a confirmar a primeira parte e o progresso confirmado permaneceu em zero.
- Foi observado também um caso de `ELEGACY_PUBLICATION_UNKNOWN`: checkpoint legado sem identidade SendMedia; a retomada automática foi bloqueada para evitar duplicação.
- O verificador de integridade registrou conclusão OK em 22/12: 14.554 arquivos e 21.619 partes. Isso não contradiz os timeouts: o checker valida metadados e existência de mensagens, não hash do conteúdo remoto.

### Relação entre os tempos

| Mecanismo | Valor observado no código | Efeito |
|---|---:|---|
| Detecção visual de stall | 3 s sem avanço em `_changedAt` | Zera `speedBps` e marca `stalled=true`. |
| Timeout do envio de parte MTProto | 45 s por RPC (padrão) | Produz `ETIMEDOUT/isPartTimeout`; resultado remoto é ambíguo. |
| Retry park de parte PUT | 90 s por padrão | Aguarda retry explícito, cancelamento ou timeout do park; depois propaga a falha. |

### Fluxo comprovado para os casos de timeout

1. O PUT recebe e cifra o arquivo e prepara as partes.
2. `sendPartsSequentially` envia uma parte por vez.
3. `sendOnePartWithRetryPark` chama a publicação da parte. Um timeout MTProto é classificado como `timeout-part-send/fail-ambiguous`.
4. O erro é estacionado pelo retry park (quando permitido); o log registra entrada/saída do park.
5. A parte só é adicionada a `uploadedParts`, marcada `done` e contabilizada após retorno bem-sucedido com `msgId`.
6. Se a primeira parte falha, o contador de bytes confirmados permanece em zero. O tracker deixa de atualizar `_changedAt`; após 3 s a UI mostra 0 B/s e `stalled=true`.

**Conclusão parcial sustentada por logs + código:** há casos reais em que o progresso zero é consequência de timeout no envio da primeira parte MTProto, seguido de decisão fail-ambiguous e retry park. Isso comprova o mecanismo para esses registros, mas não prova que todos os 0 B relatados tenham a mesma causa. Também não identifica ainda a causa de rede/servidor que levou o RPC a ultrapassar 45 s.

### Limites e hipóteses ainda abertas

- O timeout local usa `Promise.race`; ele não cancela o RPC já escrito no socket. A aceitação remota pode ser ambígua.
- Não atribuir os timeouts a bloqueio de rede, Telegram, pool, DC ou congestionamento sem correlação de RPC/conexão no mesmo intervalo.
- A contagem de eventos não equivale a número de arquivos únicos nem a número de transferências distintas.
- O caso de checkpoint legado é uma causa separada de retomada bloqueada, não evidência de que a integridade do conteúdo falhou.

### Próximas evidências necessárias

1. Correlacionar os IDs de PUT dos eventos `retry-park` com o ciclo completo de cada transferência, incluindo início, progresso, parte, estado do checkpoint e resultado final.
2. Correlacionar os mesmos timestamps com os logs do transporte/GramJS, DC pool e conexão para localizar se o atraso ocorreu antes do envio, durante a resposta ou após aceitação remota.
3. Configuração confirmada no wiring de `engine-mount.ts`: `allowPartRetryPark: true`; `partRetryParkMs` não é informado, portanto `put-upload.ts` usa o padrão de 90.000 ms.
4. Investigar a origem do checkpoint legado e a política segura de recuperação; não apagar nem editar esse checkpoint.
5. Reproduzir timeout e park apenas com fakes/mocks ou ambiente isolado, preservando o comportamento de resultado ambíguo.

Nenhum código de produção, fila ou checkpoint foi alterado. Nenhum upload real foi iniciado nesta inspeção.


### Validação isolada executada — 22/12/2026

- Comando: `node --test tests/upload-checkpoint.test.js` (cwd `apps/desktop`).
- Resultado: **10/10 testes passaram**, 0 falhas, 0 cancelamentos.
- Cobertura observada: persistência atômica, checkpoint corrompido, retomada após falha transiente/restart, cancelamento, invalidação por mudança do arquivo/configuração, bloqueio de cofre, perda de resposta após commit e idempotência, e mensagem remota ausente.
- O teste usa armazenamento fake e servidor HTTP local; não realizou upload com conta Telegram de produção.
- Aviso Node: `ExperimentalWarning` sobre `localStorage` indisponível; não causou falha.

## 10. Instrumentação MTProto — 24/12/2026

### Descoberta confirmada no código

- `TelegramStorage._instrumentRpc()` envolve `client.invoke` por meio de `instrumentRpc`.
- O caminho de envio das partes não chama `client.invoke`: `_sendPartWithRetry` obtém um `TgSender` por `BotPool.senderFor` e chama `sender.send(partReq)`.
- No GramJS 2.26.21 instalado pelo lockfile, `MTProtoSender.send()` cria um `RequestState`, acrescenta-o ao `MessagePacker` (`_sendQueue`) e devolve `state.promise`.
- O `_sendLoop` aguarda a fila, obtém um lote, cifra o conteúdo e chama `_connection.send(data)`. A promise de `send()` só se resolve quando o resultado RPC correspondente é processado pelo receive loop.

**Consequência:** o logger de `client.invoke` não mede os RPCs de `SaveFilePart`/`SaveBigFilePart`. A duração de `sender.send()` inclui fila interna, empacotamento/cifragem, escrita do transporte e espera pelo resultado RPC. Um timeout local não prova que a requisição não foi escrita nem que o Telegram não a aceitou.

### Instrumentação adicionada nesta continuação

- [x] Identificador efêmero `correlationId` por execução de `_uploadParts`, sem incluir caminho, nome, token, sessão ou conteúdo.
- [x] Eventos `[upload:phase]` acima do limiar para `local-read`, `lane-acquire` e `sender-resolve`.
- [x] Eventos `[upload:rpc]` para `pending`, `timeout`, `settled` e `settled-after-timeout` no `sender.send()` das partes.
- [x] Campos sanitizados: operação, método, parte, bytes, owner, DC, lane, tentativa, duração e resultado simples.
- [x] Relógio monotônico baseado em `process.hrtime.bigint()` para as novas medições.
- [x] Caminho rápido abaixo do limiar permanece sem log adicional por parte.

### Limitações remanescentes

- `pending` significa apenas que a promise de `sender.send()` ainda não terminou; não comprova se a parte está esperando no `MessagePacker`, cifragem, escrita do socket ou resposta RPC.
- A separação de `MessagePacker` / `_connection.send` / receive loop exige instrumentação adicional e correlação com a implementação interna do GramJS. Não foi monkeypatched o transporte interno nesta alteração para evitar acoplamento frágil à biblioteca.
- Ainda faltam telemetria de quantidade/idade de RPCs pendentes por sessão/DC, reconexão e reconciliação de resposta tardia com o estado da parte.


### Telemetria de RPCs pendentes — complemento 24/12/2026

- [x] O rastreamento agora mantém contagem limitada (máximo 4.096 entradas) de promises `sender.send` ativas por combinação owner/DC.
- [x] Eventos `pending` e `timeout` informam `pendingRpcCount` e `oldestRpcAgeMs` por owner/DC.
- [x] `settled-after-timeout` e `settled-after-abandon` removem a entrada somente quando a promise subjacente efetivamente assenta; o evento mantém owner/lane originais mesmo após release/recovery.
- [x] Envio rápido é registrado internamente para contagem, mas não gera linha de log; somente espera lenta, timeout e settle tardio geram logs.
- [x] Teste `telegram-upload-timeout.test.js` valida pendingRpcCount=1 no pending/timeout e 0 após o settle tardio.
- [ ] A chave de agregação atual é owner + DC, não um identificador de sessão MTProto de geração; se a telemetria precisar distinguir sessões antigas e novas simultâneas, adicionar geração/sessionId sem expor material de autenticação.
- [ ] O limite de 4.096 evita crescimento ilimitado; ao atingir o limite, novas chamadas deixam de ser contabilizadas. Adicionar evento/contador explícito de overflow se esse limite for alcançado em telemetria real.
