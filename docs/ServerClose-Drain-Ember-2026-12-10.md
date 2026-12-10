# ServerClose — drain bounded (Ember, 2026-12-10)

Implementação do veredito Onyx (`ServerClose-Contrato-Onyx-2026-12-10`): F1
(`closeAllConnections()` incondicional) **reprovado pela letra** — abortava GET
legítimo em voo. O contrato correto é drain bounded antes do close.

## O que mudou

**`apps/desktop/src/webdav/server.ts` — `DriveServer.close(options?)`**

Ordem do shutdown, sem atalhos:

1. Para de aceitar conexões novas (`srv.close()`); o callback vira só o
   backstop — todo o pacing é do drain abaixo.
2. `closeIdleConnections()` imediato — keep-alive ocioso não segura o shutdown.
3. Se há transferências em voo (`active`, alimentado por `_track`/`_untrack`
   em download e PUT), aguarda esvaziar até o teto bounded nomeado:
   `close({ drainTimeoutMs })` > opção de construção `closeDrainTimeoutMs` >
   default `5000`ms (`DEFAULT_CLOSE_DRAIN_MS`). Acorda no último `_untrack`
   (waiters resolvidos ali) ou no timeout, o que vier primeiro.
4. Só então, se restou voo: `closeAllConnections()` nos restantes, com log
   nomeado `ServerClose drain excedido (<ms>ms): N transferência(s) em voo
   abortada(s) no fechamento.` O cliente vê erro de conexão encerrada.
5. Se o drain completou, `closeIdleConnections()` de novo — transfers que
   acabaram de terminar deixam socket keep-alive ocioso que senão seguraria o
   callback por até 30s.
6. Timer de reclaim é cancelado no início; handles com `unref()`.

Sanitização do bound: não-numérico/negativo cai no fallback; teto duro 60000ms.

**`apps/desktop/src/webdav/types.ts`** — `DriveServerOptions.closeDrainTimeoutMs?`
e `DriveServerCloseOptions { drainTimeoutMs? }`.

Consumidores existentes não mudam: `shutdownEngine` (`engine-mount.ts:229`),
headless runtime (`sync-headless-runtime.ts:1177,1190`) e shell socket chamam
`close()` sem opção e herdam o drain de 5s.

## RED → GREEN

Baseline (worktree TEMP limpa sobre `origin/develop` `8c9463e`, suíte nova
`tests/server-close-drain.test.js`, TEMP + fakes, HTTP real em loopback):

- Probe RED: download em voo (~100 chunks × 100ms) fazia o `close()` antigo
  (`srv.close(cb)` puro) **nunca resolver** — sem teto, sem drain.
- GREEN: A keep-alive ocioso resolve em ~185ms (< 5s e < 2s); B download em
  voo completa dentro do drain com bytes integrais (12288/12288, sem erro no
  cliente); C download que excede drain de 200ms aborta ~203ms com erro
  visível ao cliente e log nomeado com `1`; D bound de construção vale sem
  opção por chamada. 4/4 verde.

Regressão exigida, rodadas na mesma worktree:

- `webdav-put-cas` + `webdav-put-preserve` + `idle-timeout-diagnostic-onyx`
  + `cfapi-upload-bridge`: **32/32**.
- R2 Watchtower (APPROVE, nota `Review-ServerClose-Watchtower-2026-12-10`):
  caso E portado do `server-close-inflight` do idle-onyx para esta árvore —
  PUT real em voo (`uploadFile` pendurado observando `isCancelled`) + drain
  curto de 200ms ⇒ cliente vê erro de conexão encerrada e **nenhum status
  HTTP** (`putStatus === 0`), `onTransferComplete` **não** disparado (sem
  fantasma), `index.get('/up.bin')` segue `undefined` (nada indexado),
  tracker liberado via `finally` do handler ao observar o socket derrubado.
  Suíte do drain agora **5/5**; batch nomeado + drain: **37/37**.
- `upload-stall-timeout`: cenários 1, 3, 4, 5 verdes; cenário 2 falha com
  `esperava /sem progresso/, recebeu 'tempo esgotado (limite total de
  30000 ms)'` — **reproduzido identicamente no baseline limpo**
  (`git stash` do drain + recompile): pré-existente, fora do escopo.
- Adjacentes `put-download-error-hunt-onyx` + `cli-download-tmp-cleanup`:
  **4/4**.

Typecheck limpo (`tsc -p tsconfig.json`, sem erros).

## Simplificações deliberadas

- `ponytail:` no ponto do abort — Node não expõe contagem de sockets ativos;
  o `N` nomeado no log é o de transferências em voo (`active.size`), não o de
  sockets. Upgrade: rastrear sockets via evento `connection` se o log precisar
  do número exato de sockets.
- `shutdownEngine` não passa bound próprio: herda o default de 5s. Se um
  chamador precisar de teto distinto (ex.: shutdown de UI mais curto), basta
  `server.close({ drainTimeoutMs })` no ponto de chamada.

## Fora de escopo

- `shell-socket-server.ts:99` (`server.close(cb)` em socket IPC): transporte
  distinto, sem transferências HTTP — não tocado.
- Falha pré-existente do cenário 2 de `upload-stall-timeout` (acima).
