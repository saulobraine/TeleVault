# TeleVault CLI — harness E2E + benchmark sintético (Vega)

Harness E2E dos núcleos CLI reais — `src/cli/upload-core.ts` (Onyx),
`src/cli/sync-core.ts` (Boreal) sobre `SyncJobService`, download do
entrypoint (`executeCommand('download')` + `IndexStore` real) e safe-open
nativo (`createNativeSafeOpen`) — com portas/fakes injetados. Perfis e
arquivos somente em TEMP; sem rede; sem Electron/GUI; nenhum perfil real é
lido. Os cores e o entrypoint são somente consumidos (nunca alterados).

## Como rodar

```bash
node scripts/cli-harness/run.js              # todos os fluxos + bench
node scripts/cli-harness/run.js --no-bench   # sem bench
node scripts/cli-harness/run.js --only sync-lifecycle,upload-resume
node scripts/cli-harness/run.js --strict --out report.json
```

- Exit `0`: todo fluxo casa com a expectativa (defeito conhecido aparece
  como `FAIL-EXPECTED` nomeado, nunca como PASS).
- Exit `1`: falha inesperada, regressão de defeito corrigido, ou
  `--strict` com FAIL-EXPECTED pendente.
- Exit `2`: erro de uso do harness (flag/fluxo desconhecido).

O harness honra `TEMP`/`TMPDIR` via `os.tmpdir()`; sob sandbox que nega o
TEMP do usuário, aponte `TEMP` para um diretório gravável.

## Fluxos e contagens medidas (2026-12-09, Node v24.22.3, win32)

| Fluxo | Status | ms | Contagens decisivas |
|---|---|---|---|
| sync-lifecycle | PASS | 36 | dry-run 3 itens, 1 conflito exposto; preview elegível=1; upload=1 (`up.bin`); final `partial` (conflito preservado, `conf.bin=conflict`, `same.bin=unchanged`) |
| sync-cancel | PASS | 16 | upload iniciado=1; snapshot de cancel=`cancelling`; final=`cancelled` (item em voo concluiu `done`, job não) |
| upload-resume | PASS | 64 | 5.243.003 B em 6 partes; run A falha na parte 3 (2 tentativas), checkpoint com [0,1,2] persistido em arquivo; run B retoma 3, envia 3, lê só [3,4,5], bytes reassemblados iguais à fonte, checkpoint limpo |
| upload-cancel | PASS | 33 | 4.194.314 B; abort após parte 1 ⇒ `UploadCancelledError`/`ECONNABORTED`, partes [0,1] apagadas no remote fake, checkpoint invalidado |
| download-range | PASS | 25 | 2.621.447 B em 3 partes; ranges exatamente `[0,size-1]` por parte, chunks de 64 KiB; destino idêntico; resíduo `.tmp`=0 |
| download-tamper | PASS* | 170 | range adulterado ⇒ erro propagado, destino pré-existente intacto; resíduo imediato=0, após 150 ms=0 (*ver defeito intermitente) |
| safeopen-failures | PASS | 173 | missing=`helper-missing` sem spawn; bad-header sem commit; timeout 150 ms sem commit; EOF antes de VERIFY=`EVERIFYFAILED`+`verifyUnchanged=false` sem commit; controle happy comita 5 B verificados |
| spawn-help | PASS† | 417 | exit 0, usage 1152 B com comandos + `--data-dir` (†ver defeitos) |
| spawn-noargs | PASS† | 435 | exit 1, usage cita `sync-bidirectional` (†ver defeitos) |
| spawn-preview | PASS | 553 | exit 1 falhando fechado sem perfil; raiz TEMP intacta (snapshot sha256 igual); data-dir TEMP vazio |
| bench | PASS | 3527 | ver benchmark abaixo |

Pré-condições que os fluxos provaram nos núcleos: probe conclusivo
(`exists=true,isPlaceholder=false`) é exigido pelo planner/dispatch do
`SyncJobService`; sem ele o item vira `skipped-unknown` sem enviar bytes.

## Benchmark sintético reprodutível

Metodologia declarada: sender fake com latência fixa de 20 ms que não retém
payload; reader sobre arquivo TEMP real (leituras posicionadas em disco);
checkpoint store em arquivos TEMP (tmp+rename por parte); `sleep`/`random`
neutros. Os números medem o caminho do harness (orquestração + disco +
checkpoint), não a rede Telegram.

| Config | wall | MiB/s | maxActive |
|---|---|---|---|
| upload 64×1 MiB conc=1 | 2081 ms | 30,76 | 1 |
| upload 64×1 MiB conc=4 | 610 ms | 104,89 | 4 |
| upload 64×1 MiB conc=8 | 368 ms | 173,73 | 8 |
| upload 64×1 MiB conc=16 | 359 ms | 178,34 | 16 |
| plano 2 GiB+3 MiB @256 MiB (9 partes), média de 100 chamadas | 0,0038 ms/chamada | — | — |
| plano Telegram 2,5 GiB, 512 KiB→1 MiB upgraded, 2560 partes, média de 1000 | 0,0011 ms/chamada | — | — |
| sync dry-run 2000 itens (500 unchanged, 1000 upload-eligible, 500 conflict) | 30 ms | 65.931 itens/s | — |

Leitura: conc=1 paga 64×20 ms de latência (1280 ms) + ~800 ms de
disco/checkpoint; o ganho satura entre conc=8 e conc=16 (disco+checkpoint
viram o teto). Comparação com Onyx (256×1 MiB, sender fake 20 ms, reader
em memória: conc1 7832 ms/32,69 MiB/s … conc16 490 ms/522,45 MiB/s): os
átimos por concorrência são da mesma ordem de orquestração, mas o harness
inclui disco+checkpoint reais em TEMP e usa 64 partes — não é medição de
rede nem comparável à vazão de produção (limitada pelo pool de conexões).

## Perf nível 2 (`--perf2`, execução longa)

Metodologia (sem rede, sem perfil real, tudo em TEMP):

- **perf-conc**: arquivo real TEMP de 256 MiB, partes de 1 MiB, sender fake
  com latência fixa de 20 ms sem reter payload, reader em disco e checkpoint
  em arquivo. Pedidos de 32 e 64 workers; o teto efetivo é o
  `MAX_WORKERS=16` do `UploadCore` (`min(clampTransfers,16)`), então o fluxo
  prova saturação no teto com contagens exatas (256 partes/msgIds únicos,
  0 retries), separando wall total de `elapsedMs` do core.
- **perf-soak**: fonte esparsa TEMP de 10.000 partes lógicas de 1 MiB
  (10 GiB esparsos via ftruncate; digest sintético, declarado). Fase A:
  falha transitória em 10 partes (a cada 997), recuperada por retry
  (`sleep`/`random` neutros — mede contagem de retries, não backoff real).
  Fase B: falha definitiva na parte 7000 (conc=8); o checkpoint em arquivo
  persiste e seu tamanho em disco é medido no estado falho. Fase C: core
  novo retoma do arquivo (conjunto retomado = completadas da fase B, sem
  reler essas partes). Fase D: cancelamento explícito após 300 sucessos
  com rollback total das partes enviadas. Crescimento do checkpoint é
  medido em bytes escritos acumulados + maior registro (cada save regrava
  o registro completo — custo quadrático visível). RSS do processo do
  harness amostrado a cada 100 ms durante todo o soak.
- **perf-spawn**: spawn real de `node scripts/televault-cli.js` 20× em
  `--help` (exit 0) e 20× no preview fail-closed (exit 1), sequenciais,
  com env limpa e perfis TEMP. Reporta 1ª repetição (fria), média, média
  quente (reps 2–20), p95 (nearest-rank), min/max sobre as 20.

Tempos separados por desenho: spawn nunca se mistura ao soak; dentro do
soak, `prepMs` (criar o esparso) fica fora do wall das fases, e o wall por
fase combina orquestração + disco TEMP + checkpoint (declarado, sem
atribuir a rede).

| Alvo | Resultado medido (2026-12-09, Node v24.22.3, win32) |
|---|---|
| conc pedido 32 (256 partes) | efetivo máx=16 (teto), wall 1780 ms, 143,81 MiB/s, 256/256 msgIds únicos, checkpoint 2.300.187 B escritos em 256 saves |
| conc pedido 64 (256 partes) | efetivo máx=16 (teto), wall 993 ms, 257,87 MiB/s, 256/256 únicos, 2.300.164 B em 256 saves (wall ruidoso entre configs — disco/checkpoint dominam; o invariante é o teto e as contagens) |
| soak fase A (10k, retries) | 148.795 ms; 10 retries exatos; 10.000 saves; **3.503.946.995 B escritos**; registro máx 704.059 B |
| soak fase B (falha na 7000) | 70.027 ms; 7.001 completadas persistidas; arquivo de checkpoint na falha = 491.130 B; 1.711.654.625 B escritos |
| soak fase C (retomada) | 129.985 ms para enviar só 2.999 (retomou 7.001 sem reler); 1.792.292.370 B escritos na retomada |
| soak fase D (cancel) | 10.783 ms; 300 enviadas = 300 completadas no erro = 300 apagadas no rollback; remote vazio |
| soak total A–D | 359.629 ms (prep do esparso: 5 ms, fora do wall) |
| RSS do harness no soak | 3.261 amostras/100 ms: 1ª amostra 355,01 MB (herdada do fluxo anterior no mesmo processo), média 134,65 MB, fim 132,96 MB — sem crescimento sustentado sob 10 mil partes |
| spawn `--help` 20× | 1ª 865 ms; média 828 ms (quente 826 ms); p95 998 ms; min 698 / máx 1060 ms; exit 0 em 20/20 |
| spawn preview fail-closed 20× | 1ª 1001 ms; média 1360 ms (quente 1379 ms); p95 2030 ms; min 866 / máx 2149 ms; exit 1 em 20/20 |

Achado nomeado **OBS-PERF2-CHECKPOINT-QUADRATIC** (custo, não correção):
cada parte concluída regrava o checkpoint completo (registro ordenado
inteiro serializado + tmp/rename), então os bytes escritos crescem com
O(partes²) — ~7,0 GB escritos no soak para ~20 mil envios A+B+C, e a
retomada (fase C) fica mais cara por parte que o início (registro já
grande). O tempo do soak é dominado por esse caminho (disco TEMP +
serialização no processo), não pelo sender fake (latência 0 no soak).
Correto sob falha/cancelamento nos testes, caro sob escala.

## Harness v3 — produtor aterrissado + delta do Onyx (`--v3`)

Pré-condição conferida na árvore: `vendor/televault-safe-open/televault-safe-open-helper.exe`
(1.483.650 B, 2026-12-09T05:51:48Z) presente em `apps/desktop/vendor/`, e o
delta de checkpoint do Onyx presente em `src/cli/upload-core.ts`
(`CheckpointDeltaStorePort`/`UploadCheckpointDelta`, 2026-12-09 03:07 local).
Como o delta aterrissou, a remação do soak reduzido rodou com A/B medidos
na mesma árvore (sem comparação fabricada).

- **v3-resolver-real-helper** (PASS, 105 ms): `resolveSafeOpenHelperPath({})`
  sem `TELEVAULT_SAFE_OPEN_HELPER` (também deletada do `process.env` durante
  o fluxo) resolve para o binário versionado; env bogus relativa cai para o
  vendor. Open real `--stdio-v1` (1 spawn contado, delegando ao spawn real)
  de arquivo sintético TEMP: VERIFY ok, 1.984 B commitados pelo portão.
- **v3-wrong-argv** (FAIL-EXPECTED, ver defeito abaixo): spawn direto do
  binário real com `--bogus` sai **exit 2** (`TELEVAULT-VERIFY
  fail:invalid-request`); via cliente TS (argv reescrito para `--bogus` no
  spawnImpl) rejeita tipado `verify-invalid-request`
  (`headless-safe-open-capability-unavailable`) sem commitar.
- **v3-spawn-start** (PASS, 49 ms): `runCli` real do entrypoint em
  preview+`--execute` sobre runtime fake (plano completo provado:
  plan/expiresAt/currentRemoteVersion=7, probe safe-local injetado na perna
  fake) cuja perna de upload usa o helper real resolvido sem env: preview
  spawna 0, start spawna 1 (`--stdio-v1`), commita 768 B do arquivo TEMP,
  termina `completed` com publicação `published` (msgId 424242) validada
  pelo orquestrador do entrypoint.
- **v3-soak-delta** (PASS, 16.533 ms, 2.000 partes esparsas de 1 MiB):
  full-record (baseline perf2 remapeada): wall 10.855 ms, 138.666.497 B
  escritos em 2.000 saves, registro máx 139.046 B. Delta append-only:
  wall 2.802 ms, 2.000 appends, **2.364.251 B escritos** (razão 0,01705 —
  ~59× menos), append máx 1.271 B. Fit quadrático do perf2 previu
  140.157.880 B para o full-record a 2k; medido ficou em 0,989× disso.
  Retomada delta: falha definitiva na parte 1500 ⇒ 1.501 completadas
  reconstruídas dos appends, retomada enviou só 499 (869 ms).
  Ressalvas declaradas: o wall cai ~3,9× (não 59×) porque o core ainda
  ordena a lista completa a cada flush no caminho delta; e o entrypoint
  de produção ainda **não injeta** delta store (0 ocorrências em
  `televault-cli.ts`/`sync-headless-runtime.ts`) — o A/B prova o caminho
  do core com adapter de arquivo do harness.

Atualização do achado do perf2: **OBS-PERF2-CHECKPOINT-QUADRATIC** segue
válido para o caminho full-record (default quando não há delta store),
agora mitigado em bytes pelo caminho delta quando injetado.

## Partida fria (coldstart, fluxo default)

Decomposição em cópia TEMP do CLI (src+scripts+package.json copiados,
`node_modules` por junction somente-leitura), medianas:

| Segmento | Linha de base (artefato pré-lazy) | Atual |
|---|---|---|
| boot node vazio | 75 ms (7×) | 112–119 ms (variância da máquina) |
| imports do entrypoint | **244 ms** (7×) | **42–43 ms** (7×/5×) |
| parse+impressão do help após imports | 1 ms | 1 ms |
| wall `--help` | 341 ms | 128 ms (7×) / 164 ms (5× no fluxo) |
| wall sem-args | 324 ms | 133 ms (7×) / 158 ms (5× no fluxo) |
| startup do harness até erro de parse | 301 ms | 111–115 ms (lazy) |

Por módulo (require `src/telegram.js` 213→295 ms e
`sync-headless-runtime.js` 248→308 ms continuam pesados, mas só sob
demanda): `upload-checkpoint` 16–19 ms, `crypto` 13–19 ms,
`cli/upload-core` 21–31 ms, demais ≤10 ms.

Achado de desperdício (real, já corrigido na árvore antes desta varredura):
o entrypoint cobrava a cadeia telegram/headless antes do parse — hoje os
call sites usam import dinâmico (`apps/desktop/scripts/televault-cli.ts:680`
guarda TTL, `:1098` storage legado, `:1330` factory headless) e os imports
estáticos de valor sumiram; o artefato JS só alcançou o fonte no recompile
das 07:19 (baseline acima mediu o JS pré-lazy). Nenhuma edição no
entrypoint foi necessária ou feita nesta varredura. Estático restante
aceito: `upload-checkpoint` (~19 ms, barreira síncrona de
`toIndexParts`).

Correção desta varredura (harness): `run.js` carregava todos os módulos de
fluxo (e o grafo entrypoint/headless) antes de `parseArgs` — agora
`FLOW_LOADERS` resolve cada fluxo só no primeiro uso. Startup até erro de
parse: ~301 ms → ~111 ms (mediana).

Orçamento nomeado anti-regressão (fluxo `coldstart`, 5 reps em cópia TEMP,
medianas): imports do entrypoint ≤ 120 ms (gate apertado: pré-fix 244 ms);
wall help/noargs ≤ 400 ms; imports aproximados do harness
(wall−boot da mesma rodada) ≤ 200 ms. Vermelho→verde observado: baseline
244 ms/imports e harness 345 ms de wall estouravam os tetos da primeira
versão; com os tetos finais, verde nas rodadas do repo. Teto de wall puro
de 250 ms foi abandonado após flake medido (255 ms com o código já
corrigido — boot varia 75–200 ms sob carga).

## Defeitos nomeados (medição honesta, sem maquiagem)

- **DEFECT-CLI-HELP-MISSING — CORRIGIDO, re-medido.** O Vektor mediu o
  entrypoint sem ramo `--help` (exit 1, “Comando desconhecido”). Na
  re-medição deste harness em 2026-12-09, fonte e artefato já continham a
  correção (`televault-cli.ts` 02:05:58, `televault-cli.js` 02:06:24:
  `CLI_USAGE` + `isCliHelpRequest`): `--help` sai 0 com usage completo —
  `spawn-help` PASS. Se a assinatura antiga voltar, o fluxo falha como
  FAIL nomeando este defeito.
- **DEFECT-CLI-NOARGS-USAGE — CORRIGIDO, re-medido.** A mensagem sem
  argumentos do Vektor omitia `sync-bidirectional`; hoje cita o comando e
  o `--help` — `spawn-noargs` PASS, com assinatura de regressão guardada.
- **DEFECT-DOWNLOAD-TMP-RESIDUE — ABERTO, intermitente.** Reproduzido na
  rodada combinada dos focados (`cli-qa-upload` exit 1, resíduo
  `restored.bin.*.tmp`), mas NÃO observado nesta rodada: harness
  `download-tamper` (amostragem imediata e após 150 ms = 0), rerun focado
  por arquivo (6/6 exit 0) e suíte completa (0 falhas). A corrida
  create/destroy/unlink do `.tmp` no Windows segue como risco nomeado —
  qualquer observação futura vira `FAIL-EXPECTED` deste harness ou FAIL
  do teste do Vektor, nunca PASS silencioso.
- **DEFECT-SAFEOPEN-DOUBLE-FAIL-CRASH — ABERTO, reproduzido com binário real
  (v3).** Com argv errado, o cliente TS rejeita tipado
  (`verify-invalid-request`), mas um segundo `fail()` (`eof-before-verify`)
  destrói o `Readable` do corpo sem nenhum listener (o corpo nunca foi
  entregue porque o open rejeitou antes de resolver), derrubando o processo
  host com `EVERIFYFAILED` não tratado. O fluxo v3 captura o crash para
  nomeá-lo (`FAIL-EXPECTED`); sem captura, o runner morria após reportar.
  `createNativeSafeOpen` anexa seu listener só depois do resolve, então a
  exposição pré-header é a mesma no caminho de produção.
- Defeito do Vektor “código tipado safe-open perdido em `item.error`”:
  **não re-medido** neste harness (fora do escopo dos fluxos); aqui o
  código tipado é provado na camada cliente/capability
  (`headless-safe-open-capability-unavailable` preservado nos 3 modos).

## Gates do desktop (apps/desktop, mesma sessão)

- `npm run check` — exit 0.
- `npm run qa` — exit 0, 18 PASS / 0 FAIL.
- Focados compilados (`cli-upload-core`, `cli-sync-core`, `cli-qa-*`) —
  1ª rodada combinada exit 1 (resíduo intermitente acima); rerun por
  arquivo: 6/6 exit 0.
- `npm test` completo — exit 0: 769 testes, 766 pass, 0 fail, 3 skipped
  (53,4 s). Sidecar Rust não tocado (sem cargo nesta frente).

## Arquivos

- `run.js` — runner (tempos por fluxo, tabela, JSON, exit codes).
- `lib/paths.js` — resolução de `apps/desktop`, TEMP, env limpa p/ spawn.
- `lib/fakes.js` — sender/remote, reader de arquivo, checkpoint em arquivo,
  deleter, filho fake do safe-open, portão de commit.
- `lib/flows-sync.js` — preview→start→status→concluído e cancel via
  `SyncCore`+`SyncJobService` reais.
- `lib/flows-upload.js` — retomada de checkpoint e cancelamento/rollback
  via `UploadCore` real.
- `lib/flows-download.js` — download por Range e tamper via entrypoint.
- `lib/flows-safeopen.js` — missing/bad-header/timeout antes do commit.
- `lib/flows-spawn.js` — spawn de `--help`, sem-args e preview TEMP.
- `lib/bench.js` — benchmark sintético (plano, upload, classificação).

Limpeza: cada corrida usa um único diretório `tv-cli-harness-*` em TEMP e
o remove ao final (exceto `--keep-temp`); nada fora de TEMP é escrito pelo
harness. Nenhum processo TeleVault/electron/rclone é tocado.
