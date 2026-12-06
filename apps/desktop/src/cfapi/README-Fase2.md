# Fase 2 — Escrita Bidirecional & Estados (CfApi)

Status: implementado (módulos + testes). Integração no Electron fica para a Fase 3.

## Desenho

Três módulos novos, puros e injetáveis (sem I/O real nos testes, sem tocar no sidecar Rust):

| Arquivo | Responsabilidade |
|---|---|
| `src/cfapi/sync-state.ts` | `SyncStateTracker` (tabela por caminho, `unknown→not-in-sync→in-sync`, contador de tentativas), `toCfInSyncState` (mapeia para `CF_IN_SYNC_STATE_*`), `decideDuringUpload` (política upload/conflito), `resolveRenameRace` (política rename local×remoto) |
| `src/cfapi/sync-bridge.ts` | `CfApiSyncBridge`: recebe `LocalEvent`, marca `NOT_IN_SYNC`, chama `UploadBridge.uploadFile/deleteFile/renameFile`, marca `IN_SYNC` só no sucesso; `retryPending()` reprocessa pendentes |
| `src/cfapi/watcher.ts` | `SyncRootWatcher` (fs.watch por diretório, debounce 250 ms, descida limitada) + `RenamePairer` (pareia as duas metades de um move) |

### (1) Detecção local
`fs.watch` recursivo por diretório com profundidade máxima, debounce de 250 ms por caminho e
`RenamePairer` com janela 250 ms. Rename é emitido como um único evento `{kind:'rename', path, fromPath}`;
remoção não pareada vira `delete` após 300 ms. USN não foi usado: o sidecar atual é o spike da
Fase 0 (só ecoa a pipe), então não expõe journal de USN ainda — o `UploadBridge` é a interface
que a Fase 3 pode reimplementar sobre USN sem mudar a ponte.

### (2) Estados
Toda operação passa por `_writePlaceholder`: `NOT_IN_SYNC` antes, `IN_SYNC` após sucesso. Falha deixa o caminho
`not-in-sync` (nunca um check verde falso). `unknown` nunca chega ao placeholder, porque cldapi não
tem representação para ele. O mapeamento numérico (`NONE=0`, `IN_SYNC=1`, `NOT_IN_SYNC=2`) é o de
`CF_IN_SYNC_STATE` em `cldapi.h`.

### (3) Políticas de conflito
- **Arquivo aberto/editado durante upload** (`decideDuringUpload`): handle aberto → `requeue`
  (nunca envia bytes pela metade); edição local após início → `requeue`; edição local **e** remota →
  `conflict-copy`; só remota → `keep-remote`; nada → `noop`.
- **Rename local × rename remoto** (`resolveRenameRace`): mesmo destino → `apply-local`; sem lado
  remoto → `apply-local`; destinos divergentes dentro da janela (2 s) → `conflict-copy`; remoto
  claramente mais novo → `apply-remote`.

### (4) Testes
`tests/cfapi-sync-states.test.js` — 21 casos: mapeamento dos três estados, tentativas, move/forget,
5 casos de upload/conflito, 4 casos de rename, e a ponte (create/change/rename/delete, falha
mantendo `not-in-sync`, `retryPending`, normalização de caminho). Zero rede, zero SyncRoot real.

`tests/cfapi-watcher.test.js` — 14 casos sobre árvore temporária real: `RenamePairer` (pareamento
entre diretórios, árvores não relacionadas, janela expirada, `consumeRemoval` single-shot) e
`SyncRootWatcher` (rename entre diretórios sem delete espúrio, árvore criada em bloco com arquivos
profundos, `maxDepth` em diretórios dinâmicos criados **em sequência** (d1→d2→d3 com pausa entre
níveis, senão `mkdir -p` recursivo passaria contra o código antigo), create+delete sem rename), mais a
guarda de concorrência da ponte (upload antigo terminando depois de um novo falho), retry preservando o
tipo e o rename falho que recupera no retry.

### Correções da revisão (Watchtower)
- **Delete espúrio após rename**: o pareamento cancela o timer de delete pendente do caminho antigo
  e `consumeRemoval` é single-shot, então o timer não consegue mais emitir delete.
- **Verde falso**: cada `handle()` reivindica uma sequência nova por caminho; conclusões de sequência
  antiga são descartadas. `IN_SYNC` só é gravado **depois** que `setInSyncState` confirma; se ele
  rejeitar, o caminho fica `not-in-sync` e permanece em `retryPending`. O `NOT_IN_SYNC` inicial foi
  movido para dentro do `try`, então rejeição do sidecar vira falha tratada, não unhandled rejection.
- **Eventos perdidos em árvore nova**: diretório novo é observado imediatamente (sem debounce) e
  varrido com `readdir`, emitindo os arquivos que já existiam como `create`.
- **retry perdia o tipo**: as operações pendentes guardam `{kind, path, fromPath}`; delete volta
  como delete.
- **maxDepth**: diretório dinâmico entra com `depth + 1` do pai, não com `1` fixo.
- **Retry de rename preso** (NOVO-1, regressão da correção anterior): a operação pendente é chaveada
  por `startPath` — o mesmo caminho que recebeu `not-in-sync` — e não por `event.path`. Um rename que
  falha agora é encontrado pelo `retryPending()` (que filtra por `stateOf(op.startPath)`), replaya como
  rename do mesmo `from→to` e recupera; `retried` só conta operações realmente tentadas.

## Rotina para continuar a paridade CfAPI

Cada etapa é pequena e só libera a próxima depois dos gates:

1. **Validar o contrato Windows:** conferir `CF_CALLBACK_TYPE` e o contrato do ACK no SDK/documentação oficial. Não inventar tipos numéricos para callbacks ausentes.
2. **Verificar comportamento existente e escrever regressão:** testar a lógica pura com fakes antes da implementação. Callback que só o Windows invoca exige também build do sidecar Windows e, quando necessário, o teste E2E opt-in.
3. **Implementar uma responsabilidade por commit:** callbacks com ACK devem sempre responder sucesso/erro de forma compatível; notificações sem ACK não devem bloquear o shell. Não adicionar callbacks sem consumidor/efeito observável.
4. **Gates antes de avançar:** `cargo build --release`, `cargo test`, copiar o executável para `vendor/televault-cfapi/bin/`, `npm run compile`, `npm test` e `npm run qa`. Commitar a etapa apenas com os gates aplicáveis aprovados; não incluir alterações paralelas da árvore de trabalho.

### Estado validado

- `CF_CALLBACK_TYPE_NOTIFY_OPLOCK_BREAK` **não existe** no contrato público da CfAPI. O item antigo foi removido; não usar um valor numérico presumido nem registrar um callback incompatível.
- A proteção relevante contra upload de arquivo incompleto já existe em `watch-fs.ts`/`sync-bridge.ts`: uma abertura exclusiva para escrita detecta o handle ativo, mantém o caminho `not-in-sync` e re-enfileira. Os testes `arquivo aberto para escrita é requisitado, nunca enviado pela metade` e `conflict: open handle forces requeue even without mtime bump` cobrem esse comportamento.
- `NOTIFY_FILE_OPEN_COMPLETION` e `NOTIFY_FILE_CLOSE_COMPLETION` não informam o acesso de escrita e não têm ACK. Só adicionar esses eventos se surgir um consumidor concreto que não possa ser atendido pelo watcher existente.
- Não solicitar `FSCTL_REQUEST_OPLOCK` para placeholders CFAPI: isso seria um mecanismo separado, sem necessidade demonstrada no fluxo atual.

## Contagens
- `tsc -p tsconfig.json --noEmit`: **0 erros** (`tsconfig.renderer.json`: **0**)
- Suíte: **161 pass / 162 total / 0 fail** (1 skip = teste que exige `TELEDRIVE_TEST_RCLONE`); 35 casos novos inclusos (21 estados + 14 watcher)
- `any` / `as any` / `ts-ignore` / `ts-expect-error` / `ts-nocheck`: **0** (só ocorrências em prosa)

## Não tocado
Os 5 módulos restaurados e `src/chunk-rate-limiter.ts` (aprovados pelo Watchtower), `tsconfig*.json`,
`src/engine/*`, sidecar Rust.

## Pendências para a Fase 3
1. Implementar `UploadBridge` real sobre `DriveServer` (hoje é interface) e `PlaceholderStateApi` sobre o sidecar.
2. Ações do shell (`CfExecute` para dehydrate/pin) e `USN` se o sidecar passar a expor o journal.
3. Ligar `SyncRootWatcher` ao lifecycle do Engine (start após `cfApi.start()`, stop no lock/unmount).
