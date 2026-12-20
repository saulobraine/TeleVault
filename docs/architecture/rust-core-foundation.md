# Rust Core - fundação e fronteiras

## Objetivo

Introduzir um núcleo Rust multiplataforma sem alterar o comportamento atual do TeleVault. Electron/TypeScript continua sendo a aplicação de produção; cada capacidade só muda de backend após paridade comprovada.

## Workspace

- `crates/core`: domínio independente de plataforma, erros, eventos, lifecycle Tokio e primitivas criptográficas.
- `crates/node`: adaptador N-API para Node/Electron.
- Sidecars `televault-cfapi`, `televault-shellext` e `televault-safe-open` permanecem isolados.

## Etapas concluídas

### 1. Fundação e lifecycle

- Estado inicial Stopped.
- Start duplicado rejeitado sem alterar estado.
- Stop inválido rejeitado.
- Eventos Started/Stopped com sequência monotônica crescente.
- Testes concorrentes para duas chamadas start.

### 2. Crypto parity - primitivas iniciais

Implementado em `crates/core/src/crypto.rs`:
- Derivação de master key via scrypt com limites iguais aos validadores TypeScript.
- Criação e verificação de key-check AES-256-GCM.
- Wrap/unwrap de file key com AAD `televault:fk:<fileId>`.
- Encrypt/decrypt de bloco no formato `IV || ciphertext || tag`, com AAD contendo fileId, partIndex, blockIndex e plainLen.
- Nonces gerados pelo CSPRNG do sistema operacional.
- Saída intermediária de scrypt protegida por `Zeroizing` até a transferência explícita ao chamador.
- Plaintext temporário de key-check é zerado após comparação; file key descriptografada com tamanho inválido é zerada antes de retornar erro.

Os testes usam `shared/interop-fixture.json` diretamente e cobrem derivação, key-check, unwrap, decrypt de bloco, AAD, adulteração, parâmetros inválidos e round-trip Rust.

### 3. Índice criptografado TVLT1

Implementado em `crates/core/src/index_crypto.rs`:
- HKDF-SHA256 com salt de 32 bytes e info `televault:index:v1`.
- Formato externo `TVLT1 || salt || iv || ciphertext || tag`, autenticando `TVLT1 || salt` como AAD.
- Compressão Zstandard nível 5 com cabeçalho `TVLZ1 || version(1)`, somente quando o resultado reduz o tamanho.
- Leitura de payloads legados com JSON cru e leitura/escrita do formato compactado.
- Teto de 64 MiB na saída descompactada, com leitura limitada.
- `npm run rust:interop:index` valida interoperabilidade bidirecional Rust ↔ TypeScript nos caminhos compactado e não compactado.

### 4. Exportação/importação TVKEY1

Implementado em `crates/core/src/key_export.rs`:
- Exportação direta contendo masterKey em Base64 e metadados sanitizados.
- Exportação protegida por senha: scrypt com parâmetros padrão, AES-256-GCM e AAD `televault:keyexport:v1`.
- Importação dos dois formatos, validação de limite de 1 MiB, versões, parâmetros scrypt, tamanhos IV/tag e integridade GCM.
- Validação da masterKey contra o keyCheck do vault antes de devolver a chave.
- Chaves de transporte e plaintext de TVKEY1 protegidos por `Zeroizing`, garantindo limpeza também em retornos antecipados e erros.
- Os campos Base64 `masterKey` são desserializados em `SecretString(Zeroizing<String>)` tanto no envelope externo direto quanto no payload interno protegido; evita deixar cópias temporárias de chave em strings comuns do `serde_json::Value`.
- Na exportação, as representações Base64 temporárias também usam `Zeroizing<String>`; structs Serde tipadas serializam diretamente sem criar um `serde_json::Value` intermediário contendo a chave.
- O buffer de plaintext cifrado é mantido em `Zeroizing<Vec<u8>>`; a chave mestra decodificada continua sendo propriedade explícita do resultado de importação e é zerada nos caminhos de erro.
- `npm run rust:interop:key` valida importação/exportação bidirecional Rust ↔ TypeScript nos formatos direto e protegido.

### 5. Bridge N-API (primeira integração)

Implementada em `crates/node` e `apps/desktop/src/native/rust-core.ts`:
- Exposição de scrypt, geração de file key, keyCheck, wrap/unwrap, encrypt/decrypt de bloco, TVLT1 e TVKEY1.
- Dados binários trafegam como Node Buffer; envelopes e metadados estruturados usam JSON validado.
- Scrypt, processamento de índices e TVKEY1 são funções N-API assíncronas para não bloquear o event loop com trabalho pesado.
- Loader valida plataforma/arquitetura, caminho de desenvolvimento/recursos empacotados e ABI obrigatória; ausência ou incompatibilidade falha explicitamente.
- `npm run rust:build:native` compila e estagia o módulo Windows x64 MSVC; `npm run rust:test:native` executa smoke real das APIs e do lifecycle.
- Os builds Windows `pack` e `dist` constroem o módulo antes do Electron Builder; o módulo é incluído em `extraResources/vendor`.
- CI compila o loader TypeScript, constrói o módulo e executa o smoke antes dos gates restantes.

## Limites e não objetivos desta etapa

- Nenhum caminho de produção foi redirecionado do TypeScript.
- Nenhum dado persistido foi reescrito pelo Rust em produção.
- O loader está disponível, mas nenhum consumidor de produção chama as APIs Rust ainda.
- Não alterar MTProto nem substituir GramJS.
- Não substituir Electron por Tauri.

## 6. Shadow mode de índices (primeira integração, somente diagnóstico)

Implementado no facade assíncrono `IndexPayloadCipher`:
- Ativação explícita por `TELEVAULT_RUST_CORE_INDEX_SHADOW=1`; padrão desligado.
- Na cifragem, TypeScript continua gerando e retornando o payload oficial. Rust gera um envelope independente; TypeScript abre o envelope Rust e Rust abre o envelope TypeScript. Os JSONs são comparados semanticamente.
- Na decifragem, TypeScript abre e retorna o índice oficial; Rust também abre o mesmo payload e o resultado é comparado.
- Divergências, falhas de carregamento e erros nativos são contidos; geram no máximo um aviso por operação e nunca interrompem a operação do vault.
- Cópias locais da master key são zeradas em `finally`; logs não incluem chaves, conteúdo do índice, caminhos ou payloads.
- O modo não altera `IndexStore`, arquivos locais, backups nem dados remotos. Métodos síncronos e comportamento padrão permanecem exclusivamente TypeScript.

**Gate pendente:** executar shadow mode com o binário N-API real construído em Windows/MSVC. Só habilitar em ambiente de teste controlado após CI validar build e smoke N-API. Não habilitar por padrão nem promover Rust a fonte de verdade nesta etapa.

## 7. Leitura candidata de índices (dual-read, experimental)

Implementada em `apps/desktop/src/crypto/index-read.ts`:
- Ativação independente por `TELEVAULT_RUST_CORE_INDEX_READ=1`; padrão desligado.
- Afeta somente `decryptIndexPayloadAsync`; APIs síncronas e todos os caminhos de escrita continuam TypeScript.
- Rust tenta abrir TVLT1 e produzir JSON; TypeScript abre independentemente o mesmo payload.
- O resultado Rust só é devolvido quando a comparação semântica confirma igualdade. Em erro nativo, JSON inválido ou divergência, o resultado TypeScript é retornado.
- Falhas nativas geram no máximo um aviso genérico por processo; nenhum payload, caminho, chave ou conteúdo é registrado.
- Cópias locais da master key, do payload cifrado e do plaintext Rust são zeradas em `finally`.
- A validação TypeScript continua obrigatória nesta fase, portanto o dual-read é um mecanismo de paridade/segurança, não uma otimização de desempenho.

**Gate pendente:** o caminho real só pode ser exercitado quando o módulo N-API Windows/MSVC estiver compilado e aprovado pelo smoke test. A flag deve permanecer desligada em builds/instalações de produção até a aprovação do CI e uma rodada controlada de soak. Não remover a leitura TypeScript nem dispensar a comparação nesta etapa.

## 8. Escrita candidata de índices (dual-write, experimental)

Implementada em `apps/desktop/src/crypto/index-write.ts`:
- Ativação independente por `TELEVAULT_RUST_CORE_INDEX_WRITE=1`; padrão desligado.
- O payload TypeScript é sempre produzido primeiro e mantido como fallback.
- Rust gera um envelope candidato; TypeScript abre esse envelope e compara o JSON semanticamente com a entrada.
- Rust também abre o envelope TypeScript e o resultado é comparado com a mesma entrada. A saída Rust só é selecionada após as duas verificações.
- Falha de carregamento, cifragem, abertura ou divergência mantém o payload TypeScript e emite no máximo um aviso genérico por processo.
- Cópias temporárias da chave, JSON e buffers de plaintext/entrada Rust são zeradas. O payload de fallback nunca é alterado.
- Quando a flag está ativa, a validação shadow de escrita é substituída por esta validação bidirecional mais forte, evitando executar a mesma verificação duas vezes.

**Gate pendente:** o caminho real exige o módulo N-API Windows/MSVC e smoke aprovado. A flag permanece desligada por padrão e não deve ser habilitada em produção antes de CI e soak controlado. A escrita Rust não altera o armazenamento local do `IndexStore`; aplica-se somente aos envelopes de backup/índice TVLT1 que usam `encryptIndexPayloadAsync`.

## 9. Máquina de estados de transferências (fundação, sem I/O)

Implementada em `crates/core/src/transfer.rs` como domínio puro, ainda sem integração com GramJS, WebDAV, Electron ou persistência:
- Enfileiramento FIFO determinístico, rejeitando IDs duplicados e tamanhos inválidos.
- Estados explícitos `Queued`, `Running`, `Paused`, `Completed`, `Failed` e `Cancelled`, com transições validadas.
- Progresso monotônico limitado ao tamanho total; conclusão só é aceita quando todos os bytes foram confirmados.
- Retry limitado por tentativas, preservando o progresso confirmado para permitir retomada a partir do checkpoint que o adaptador fornecer. `start_available(max_concurrent)` inicia trabalhos FIFO até o limite de concorrência; estados `Running` e `Paused` ocupam slots para impedir oversubscription após pausa/retomada.
- `TransferRetryPolicy` fornece backoff exponencial determinístico configurável (atraso inicial, teto e multiplicador), com saturação contra overflow. A política é uma primitiva do domínio; ainda não substitui os retries específicos do pipeline GramJS nem é aplicada automaticamente pelo agendador.
- `recover_interrupted()` converte em `Failed` todos os registros restaurados em `Running` ou `Paused`, zera o progresso não reconciliado e não reencaminha automaticamente. A operação é idempotente e permite que a inicialização persista um estado seguro após crash; um retry explícito começa do zero.
- `recover_running(id, confirmed_bytes)` aceita registros `Running` ou `Failed` e só os reencaminha após receber do adaptador um offset autoritativo. Aceita offset menor que o checkpoint anterior (rollback seguro), rejeita valores acima do total e respeita o limite de tentativas.
- A recuperação não consulta rede nem presume que o checkpoint seja a verdade remota. `recover_interrupted()` é a transição conservadora offline; `recover_running()` só deve ser chamado depois que o adaptador verificar o offset remoto/local durável.
- `TransferControl` fornece sinalização cooperativa compartilhável entre tarefas: pause/resume acordam workers suspensos, cancelamento acorda imediatamente workers pausados e retorna erro tipado `TRANSFER_CANCELLED`. Transições repetidas de pause/resume são idempotentes; após cancelar, pause/resume são rejeitados.
- `TransferExecutor` compõe fila, controle, política de retry e journal. `run_next` permite workers concorrentes compartilharem a fila; `run_available(max_concurrent, ...)` cria um conjunto limitado de workers reais, que reivindicam registros distintos sob mutex. Cada transição e offset incremental confirmado pelo transporte é persistido; backoff só é aplicado a falhas explicitamente classificadas como transitórias e o offset final precisa ser autoritativo. A gravação do journal é despachada por `tokio::task::spawn_blocking` usando um snapshot imutável da fila. Um gate assíncrono serializa os commits e seu guard é movido para a closure bloqueante; assim, cancelar o worker async não libera a ordem de persistência antes de a gravação em andamento terminar.
- `TransferFailure` obriga o adaptador a classificar falhas como retryable/permanent; o executor não repete erros permanentes. `TransferProgress` recebe o total cumulativo de bytes confirmados pelo transporte e persiste as atualizações em ordem; regressões ou valores acima do tamanho invalidam a tentativa e deixam o registro em `Failed`. Esse contador não substitui um checkpoint esparso de partes.
- O contrato `TransferTransport` recebe o registro, `TransferControl` e `TransferProgress`; o adaptador deve observar pausa/cancelamento durante operações em andamento e reportar somente bytes confirmados pelo protocolo. O executor respeita controle antes de cada tentativa, durante backoff e permite interromper o backoff por cancelamento. O controle compartilhado pausa/cancela o lote; cancelamento impede que workers reivindiquem novos registros.
- Testes unitários cobrem FIFO, duplicidade, progresso, conclusão, retry, cancelamento, pause/resume e reconciliação de crash; testes async cobrem espera, wake-up, cancelamento e idempotência; testes do executor usam transporte fake para validar persistência, classificação de falhas, retry e offset final.

### 9.1 Checkpoint esparso de partes Telegram (paridade de contrato inicial)

Implementado em `crates/core/src/upload_part_checkpoint.rs`:\n- `UploadPartCheckpoint` representa o contrato TypeScript `UploadPartCheckpoint` v1: `fileId`, `totalParts`, `partBytes`, `completedParts`, `prefixSha256`, `ownerId`, `dcId` e `updatedAt`, com nomes JSON camelCase.\n- `completedParts` é um conjunto esparso de índices zero-based (`BTreeSet`), preservando conclusões fora de ordem; não é convertido em um contador agregado de bytes. A serialização elimina duplicatas e ordena os índices, como o `save()` TypeScript.\n- `PartCheckpointTarget` valida a identidade completa antes da retomada: file ID, quantidade e tamanho das partes, hash SHA-256 do prefixo, owner e DC. Divergência resulta em conjunto vazio, nunca em retomada parcial baseada em identidade incompleta.\n- Validação estrita de versão, limites de inteiros seguros para JavaScript, índices dentro de `totalParts`, hash hexadecimal SHA-256 em minúsculas e campos obrigatórios. Campos opcionais ausentes continuam omitidos no JSON.\n- Fixture canônica `shared/telegram-upload-part-checkpoint-v1.json` é consumida diretamente pelos testes Rust (`include_str!`) e TypeScript, validando o mesmo wire format nos dois runtimes.\n- `UploadPartCheckpointTracker` implementa o ciclo de confirmação por parte e batching configurável: somente partes confirmadas são adicionadas; índices esparsos são preservados; flush ocorre por quantidade ou tempo; falha de persistência mantém as partes pendentes para nova tentativa; `finish()` remove o checkpoint após sucesso integral.\n- Testes cobrem fixture compartilhada, round-trip, divergência de owner/DC/hash, índices inválidos, batching, falha e retry de flush e finalização.\n\n**Limite importante:** `UploadPartCheckpointStore` Rust agora oferece gravação por arquivo temporário + substituição, `sync_all`, lock advisory interprocesso e nomes de arquivo compatíveis com o SHA-256 de escopo usado pelo TypeScript. `load` e `remove` preservam o comportamento de ausência de checkpoint. A durabilidade de substituição atômica e a sincronização de diretório no Windows ainda exigem testes específicos de crash; a integração do store com o executor foi iniciada na etapa 9.1.1; ainda faltam testes de crash/soak e o adaptador GramJS. `UploadPartCheckpointStore` TypeScript continua sendo a fonte oficial de retomada e nenhum upload de produção usa o novo modelo.\n\n### 9.1.1 Contexto de protocolo separado da fila genérica

Implementado em `crates/core/src/transfer_protocol.rs`:
- `TelegramUploadContext` encapsula o `PartCheckpointTarget` e o tamanho total do arquivo, sem adicionar campos Telegram ao `TransferRecord`.
- A validação exige tamanho não zero, identidade válida do checkpoint e quantidade exata de partes calculada por `ceil(totalBytes / partBytes)`; a última parte pode ser menor.
- `TransferProtocolContext` é o envelope extensível de metadados de protocolo e valida sua correspondência com direção e tamanho do registro genérico.
- `TransferTransport::execute_with_context` recebe os metadados em separado. Adaptadores legados continuam compatíveis no caminho sem contexto; se receberem contexto sem declarar suporte, o executor rejeita a operação antes de reivindicar a transferência. Adaptadores conscientes do protocolo declaram suporte e sobrescrevem o método para consumir os metadados.
- `TransferExecutor::run_next_with_context` valida o contexto antes de reivindicar a transferência e o encaminha em todas as tentativas. Contexto inválido não altera o estado da fila.
- Testes cobrem compatibilidade do registro genérico, arquivo com última parte curta, quantidade de partes incorreta, direção/tamanho divergentes e entrega do contexto ao transporte.

**Integração incremental com o executor:** `TransferExecutor::with_upload_part_checkpoint_store` injeta o armazenamento opcional. Ao iniciar uma transferência com contexto Telegram, o executor carrega o checkpoint em `spawn_blocking`, valida toda a identidade (`fileId`, partes, tamanho, hash do prefixo, owner e DC), descarta checkpoints incompatíveis e encaminha `resumed_parts` ao adaptador. Cada `report_part_confirmed(index)` é aplicado ao tracker e persistido atomicamente em `spawn_blocking` antes de avançar o progresso agregado; o cálculo soma os tamanhos reais das partes e trata a última parte curta. Confirmações duplicadas e fora de ordem são idempotentes. O executor só aceita conclusão quando todas as partes estão confirmadas e remove o checkpoint após persistir o estado terminal. Sem store configurado, confirmações por parte são rejeitadas. **Ainda pendente:** testes de crash/durabilidade Windows, stress/soak, reconciliação remota autoritativa e integração com adaptador GramJS. Nenhum fluxo de produção usa esta integração ainda.

### 9.2 Contrato versionado de checkpoint (serialização e validação)

Implementado no mesmo módulo de domínio:
- Snapshot JSON com `schemaVersion`, `maxAttempts`, `nextSequence` e registros ordenados por sequência.
- Serialização com nomes camelCase e enums explícitos em snake_case; structs rejeitam campos desconhecidos.
- Leitura limitada a 16 MiB e rejeição de JSON malformado ou versões não suportadas.
- Validação antes de reconstruir a fila: IDs e sequências únicas, contadores e tamanhos válidos, progresso dentro do total, tentativas dentro do limite, estados coerentes e sequência seguinte superior a todas as existentes.
- Restore preserva estados `Running`, `Paused` e `Failed` como estavam no checkpoint; o agendador de recuperação deverá decidir explicitamente como reencaminhar trabalhos que estavam ativos no crash.

**Limite importante:** o snapshot serializável foi complementado por um journal durável experimental em `crates/core/src/checkpoint_store.rs`. O formato é append-only: cada frame contém magic `TVCP`, tamanho little-endian, JSON validado e SHA-256; a gravação usa `write_all` + `sync_all`. A recuperação ignora somente um frame final incompleto, rejeita corrupção em frames completos e a próxima gravação remove a cauda incompleta antes de anexar. O journal tem limite de 256 MiB e cada snapshot continua limitado a 16 MiB. O store usa um lock de arquivo lateral (`.lock`) via `fs2`: `save` obtém lock exclusivo e `load` lock compartilhado, coordenando instâncias e processos que respeitem o mesmo protocolo. O lock é advisory e o arquivo lateral deve permanecer no disco; não remova esse arquivo enquanto o journal puder ser aberto por outros processos. A abertura do store também adquire lock exclusivo antes de criar o journal, evitando recriação vazia concorrente com a substituição atômica durante compactação. Testes exercitam gravações concorrentes de duas instâncias e de dois processos independentes (200 frames), validando que os registros não se intercalam nem se perdem. A sincronização interna por `Mutex` continua protegendo cada instância. `compact()` regrava somente o último snapshot válido em um arquivo temporário no mesmo diretório, faz `sync_all` e substitui o journal atomicamente via `NamedTempFile::persist`; também descarta uma cauda final incompleta, mas preserva erro em corrupção de frame completo. A rotação automática por tamanho é executada em `save()`: quando o próximo frame ultrapassaria o limite configurado, o journal é substituído atomicamente por um único frame com o snapshot mais recente. O padrão é 64 MiB (limite rígido de 256 MiB); `open_with_rotation_threshold` permite ajustar o limite para testes e implantações restritas. Rotação baseada em idade ainda não foi implementada. Em POSIX, também sincroniza o diretório pai; no Windows, a biblioteca padrão não oferece directory fsync, portanto a durabilidade da entrada do diretório após perda abrupta de energia ainda precisa de validação específica. A API não está ligada a workers, GramJS, Electron ou fluxos de produção. O estado não deve substituir os controles TypeScript nem ser exposto como funcionalidade de produção nesta fase.

### 9.4 Fronteira N-API inicial para fila de transferências

Implementada em `crates/node/src/lib.rs`:
- `NativeTransferQueue` encapsula a fila de domínio Rust atrás de um `Mutex`, sem expor referências internas ao JavaScript.
- `enqueue(id, direction, totalBytes)` aceita somente `upload`/`download` e valida `totalBytes` como inteiro positivo dentro do limite seguro de Number do JavaScript.
- `startNext()` reivindica o próximo item FIFO; `pause(id)`, `resume(id)` e `cancel(id)` usam as transições validadas pelo domínio.
- O segundo argumento opcional `checkpointPath` abre `TransferCheckpointStore`; quando fornecido, cada transição é aplicada a uma cópia candidata, gravada no journal e só então publicada na memória. Falha de persistência não confirma a transição em memória.
- A abertura restaura o último snapshot válido. Estados `Running`/`Paused` restaurados não são retomados automaticamente: exigem reconciliação autoritativa com o transporte antes de requeue.
- `snapshot()` devolve o snapshot versionado serializado pelo core. Os retornos de registro são JSON para manter explícita a fronteira de serialização.
- `apps/desktop/src/native/rust-core.ts` declara a classe e o loader exige o export `NativeTransferQueue`, rejeitando ABI antiga/incompleta.
- Testes do crate N-API cobrem FIFO, transições, snapshot, validação numérica/direção e restauração de journal após reabertura.

**Limite deliberado:** a fila persistente não inicia I/O, não despacha `TransferExecutor`, não coordena workers e não é usada pelo fluxo de produção. O journal conserva o estado da fila, mas não prova confirmação remota nem permite retomada segura sem reconciliação. Ainda falta o contrato assíncrono GramJS com ownership, cancelamento, backpressure e ciclo de vida do transporte JS.

### 9.5 Bridge assíncrona N-API para callbacks JavaScript

Implementada como primeira fronteira de transporte em `crates/node/src/lib.rs`:
- `NativeTransportBridge` recebe uma função JavaScript assíncrona e converte-a em `ThreadsafeFunction` do napi-rs; o callback recebe uma requisição JSON e deve resolver uma resposta JSON tipada.
- `execute()` aguarda a Promise retornada pelo callback sem bloquear o event loop. Exceções síncronas e rejeições de Promise são propagadas como erros N-API.
- Uma `tokio::sync::Mutex` serializa chamadas concorrentes e o `ThreadsafeFunction` tem fila limitada a um item, evitando despacho ilimitado para o event loop.
- Requisições e respostas são limitadas a 16 MiB. Sucesso aceita somente `{ ok: true, confirmedBytes }` com inteiro seguro de JavaScript; falha aceita somente `{ ok: false, retryable, message }` com mensagem não vazia de até 4096 bytes.
- O loader TypeScript exige `NativeTransportBridge`; o script de smoke nativo foi ampliado para cobrir chamadas concorrentes serializadas, validação de envelope e rejeição do callback. A execução desse smoke ainda está bloqueada pela ausência de `cl.exe`/MSVC neste ambiente.

**Limite deliberado:** `NativeTransportBridge` isoladamente continua sendo apenas uma ponte request/response. O despacho do executor real é implementado separadamente em `NativeTransferExecutor`, descrito na seção seguinte.

### 9.6 NativeTransferExecutor N-API e confirmação esparsa Telegram

Implementado em `crates/node/src/lib.rs` e declarado em `apps/desktop/src/native/rust-core.ts`:
- `NativeTransferExecutor` instancia o `TransferExecutor` real do core, usando um journal obrigatório e lease em processo; não mantém uma segunda fila/máquina de estados pública.
- O callback JavaScript recebe `{ schemaVersion: 1, transfer, protocolContext }` e retorna o envelope de sucesso/falha validado pela bridge. `runNext(protocolContextJson?)` aceita contexto opcional em envelope `schemaVersion: 1`, limitado a 64 KiB e com rejeição de campos desconhecidos/versões não suportadas.
- O construtor aceita um diretório opcional de checkpoints de partes. Quando o contexto é Telegram, o core exige esse store antes de reivindicar a transferência, valida a identidade, carrega `resumedParts` e encaminha o conjunto validado ao callback.
- `reportPartConfirmed(id, partIndex)` aceita índice zero-based seguro e aguarda a persistência do checkpoint esparso e do journal agregado. O callback deve invocá-lo somente depois de `SaveFilePart`/`SaveBigFilePart` retornar sucesso.
- `TelegramStorage.uploadFile` agora possui integração experimental opt-in (`TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR=1`) somente para uploads grandes com diretório de checkpoint configurado. `TelegramUploadPlan` é compartilhado pelos caminhos TS/Rust; o callback reutiliza `_uploadParts` e `_sendMedia` GramJS.
- No modo Rust-owned, o worker consome `resumedParts` validadas, não instancia tracker TypeScript e chama `reportPartConfirmed` somente após o RPC de parte retornar sucesso. O acknowledgment Rust bloqueia o worker até o checkpoint esparso e journal agregado estarem persistidos.
- A instância/journal é isolada por identidade do checkpoint; um lock assíncrono local serializa uploads simultâneos da mesma identidade, sem serializar uploads independentes. O callback só retorna sucesso depois de `_sendMedia` confirmar a mensagem.
- Se o módulo N-API não puder ser carregado/construído ou o enqueue falhar antes de qualquer RPC, o fluxo usa TypeScript. Depois que o callback nativo começa, falhas são propagadas; não há fallback genérico para `sendFile` após possível envio parcial. A exceção original GramJS é preservada para a política de fallback de bot.
- Testes com N-API fake cobrem callback, partes confirmadas, retomada esparsa, ownership exclusivo do checkpoint, falha de upload/mídia, fallback pré-RPC e serialização da mesma identidade. Testes focados passam; smoke Node com módulo N-API real ainda depende do build Windows x64/MSVC.

**Limites restantes:** feature permanece desligada por padrão. O journal por upload ainda não é reconciliado automaticamente no startup; falta reconciliação remota para resultado ambíguo de `sendMedia`, matriz real FloodWait/DC/sessão/cancelamento/pausa, soak/stress e validação Windows/MSVC. TypeScript continua como fonte oficial de produção.

## Próximas etapas

10. Checkpoint storage: journal append-only, lock interprocesso advisory, compactação atômica e rotação automática por tamanho já implementados. Ainda faltam política de rotação por idade e validação de durabilidade da entrada de diretório/substituição atômica no Windows. Não confundir checksum SHA-256 (detecção de corrupção) com autenticação criptográfica contra adulteração.
11. Sync/transfer: `TransferExecutor` já oferece despacho concorrente limitado, progresso incremental confirmado, controle cooperativo, retry classificado e persistência. Ainda faltam integração da recuperação no startup, telemetria e validação de pausa/cancelamento contra um adaptador real.
12. Adaptador GramJS: integração experimental de `TelegramStorage.uploadFile` com `NativeTransferExecutor` implementada, opt-in e limitada a uploads grandes com checkpoint. O plano imutável é compartilhado; Rust é o único escritor do checkpoint no caminho nativo; GramJS continua executando `SaveFilePart`/`SaveBigFilePart` e `_sendMedia`. O caminho preserva BotPool, MediaDcConnectionPool, rate limiting, FloodWait, retries, sessão revogada, pause/cancel e fallback somente antes de iniciar RPC nativo. Ainda faltam recuperação do journal no startup, reconciliação de resultado ambíguo de mídia, testes de falhas reais e soak. Não habilitar por padrão nem promover antes dos gates.
13. Integração Windows: validar atomic replace/durabilidade do journal e compilar/executar o N-API com MSVC; o ambiente local GNU não substitui esse gate.
14. Cutover por capacidade, nunca por reescrita simultânea.

Cada etapa exige testes de regressão, comparação com o backend TypeScript e gate explícito antes de remover a implementação anterior.


### 9.3 Primeira superfície de controle N-API para transportes

Implementado em `crates/node/src/lib.rs`:
- `NativeTransferControl` encapsula o `TransferControl` do domínio Rust e expõe `pause()`, `resume()`, `cancel()`, `isCancelled()` e `waitUntilRunning()` pelo N-API.
- A API preserva a semântica terminal de cancelamento: depois de cancelar, pause/resume são rejeitados e waiters são acordados.
- `apps/desktop/src/native/rust-core.ts` declara e valida o novo export obrigatório. O smoke test N-API exercita o ciclo pause/resume/cancel quando executado no runner Windows/MSVC.
- `apps/desktop/src/native/telegram-transfer-control.ts` adapta o handle para os callbacks `isCancelled` e `waitIfPaused` já consumidos pelos workers GramJS. O adaptador não inicia uploads nem altera a seleção de bot/DC.
- Testes Rust verificam bloqueio durante pause, wake-up no resume e cancelamento terminal. Testes TypeScript verificam o mapeamento dos callbacks e propagação do erro de cancelamento.

**Integração incremental opt-in:** o fluxo WebDAV → Telegram agora cria um `NativeTransferControl` por upload quando `TELEVAULT_RUST_CORE_TRANSFER_CONTROL=1`. Os comandos de pause/resume/cancel registrados no controlador de transferência são espelhados para o handle Rust; os callbacks existentes entregues ao GramJS consultam cancelamento e aguardam o estado nativo após o gate TypeScript. O padrão permanece desligado. Se o módulo não carregar, o upload continua com o controle TypeScript. Erros do handle durante espera não substituem o mecanismo TypeScript nem autorizam progresso adicional sem o gate original.

**Limite atual:** isto integra somente o sinal de controle; não conecta ainda `TransferExecutor`, fila Rust, journal Rust ou checkpoint esparso Rust ao transporte. TypeScript continua dono do agendamento, da retomada e do progresso persistido. O próximo gate é definir e expor um contrato N-API de transporte JS assíncrono, incluindo backpressure, confirmação por parte e recuperação autoritativa. O smoke N-API real ainda depende de build e execução no Windows x64 MSVC.
