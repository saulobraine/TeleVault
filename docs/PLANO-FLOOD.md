# Plano Técnico - Correção do FLOOD_WAIT no TeleVault

> **Escopo:** planejamento. Baseado na análise do log ao vivo (`registro.log`) e do código
> atual (`src/telegram/*`, `src/chunk-rate-limiter.ts`, `src/webdav/*`). Não altera arquivos
> existentes; descreve a solução e as fases de implementação.

---

## 1. Diagnóstico (causa raiz)

O `FLOOD_WAIT` do Telegram **é por conta/DC, não por socket nem por operação**. Todo o
tráfego do app sai pelo **mesmo client/sessão** e soma para o mesmo limite:

| Fluxo | Onde | Passa pelo gate de rate? |
| :--- | :--- | :--- |
| Upload de partes (`upload.SaveBigFilePart`) | `upload.ts` → `MediaDcConnectionPool` | ✅ sim (`ChunkRateLimiter`) |
| `messages.sendMedia` | `upload.ts::_sendMedia` | ✅ sim (`pool.run`) |
| **Prewarm / `channels.GetMessages`** | `prewarm.ts:66` (lotes de 100 IDs) | ❌ **não** |
| `messagesExist` / `getMessages` | `channels.ts:64`, `reader.ts:136` | ❌ não |
| Poll de pastas (`messages.Search`) | engine, a cada ~60 s | ❌ não |
| Backup/leitura do índice | `index-backup.ts:54`, debounce ~30 s | parcial (usa `uploadFile`) |

### Evidência no log (build novo, 11:36–11:59)

1. **Upload**: `FLOOD_WAIT_5` a cada ~19 s; partes avançam ~36/19 s → a conta aguenta
   ~1,9 partes/s (≈1 MB/s) e pune a rajada (2 workers @340 ms ≈ 5,9 partes/s).
2. **Leitura**: rajadas de ~50 `channels.GetMessages` a cada ~30 s, todas com latência
   idêntica — **30.300 ms** (11:58:45) e depois **61.500 ms** (11:59:16). O gramJS tomou
   `FLOOD_WAIT` e dormiu/retentou internamente; por isso a rajada "libera" toda junta.
3. **Conclusão**: o flood de upload **não era só cadência** — tráfego de leitura
   **não limitado** estoura o limite da conta e, como é o mesmo balde, **estrangula também
   o upload**. O `prewarm()` roda a **cada listagem** (`drive-mount-controller.ts:40`) e
   dispara `getMessages` em lotes de até 100, com execuções concorrentes, sem rate gate.

---

## 2. Objetivo e critério de sucesso

- Upload grande sustentado **sem `FLOOD_WAIT` por ≥10 min**, mantendo a maior taxa estável
  que a conta permitir (hoje o teto observado é ~1 MB/s; a meta de 3 MB/s só se a conta
  tolerar).
- Sem latências de 30–60 s em `channels.GetMessages`.
- App **responsivo** durante o upload (listar pasta / ver miniatura não travam).

---

## 3. Arquitetura proposta

### 3.1 Um único `AccountRateLimiter` para toda a conta

Extrair o núcleo AIMD já existente (`ChunkRateLimiter`) para um limitador **compartilhado
por toda a sessão**, com custo por requisição:

```ts
interface AccountRateLimiter {
  acquire(weight: number): Promise<Release>; // await antes de cada RPC
  notifyFlood(seconds: number): void;        // pausa o balde inteiro
  notifySuccess(weight: number): void;       // recuo lento (AIMD)
}
```

- **Bucket de tokens** com recarga = taxa adaptativa (AIMD por cima).
- **Peso por tipo**: parte de 512 KiB = 64; lote de `getMessages` = 8; `Search` = 4;
  `sendMedia` = 16; deletes/forward = pequeno. (Números iniciais; calibráveis.)
- **Um único balde** = nenhum fluxo consegue furar a fila do outro.

### 3.2 Prioritização (interativo > background)

Duas filas com escalonamento ponderado:
- **Interativa**: listar pasta, ler cabeçalho/miniatura, abrir arquivo.
- **Background**: upload de partes, prewarm, backup do índice, sync.

Upload cede para leitura; leitura nunca é bloqueada por upload. Prewarm pode ser
**descartado** (não enfileirado) quando a fila de upload estiver cheia.

### 3.3 Cortar as rajadas de leitura

- Prewarm: **não refazer a cada listagem** — respeitar `MSG_CACHE_TTL_MS` e o
  `_queuedPreviewKeys` de forma global (hoje cada `prewarm()` reinjeta e dispara
  `_warmMessageCache` de novo).
- `PREWARM_WORKERS` 3 → **1**; lote 100 → **25–50**; **espaçamento** entre lotes.
- `messagesExist`/`getMessages` de listagem: **coalescer** por janela (debounce) e cachear.
- Poll de pastas: só quando o gate estiver **ocioso** e com `retry_after` maior após flood.

### 3.4 Calibrar o upload

- Alvo inicial conservador: **1 worker × ~600 ms** (≈1,7 partes/s ≈ 0,8 MB/s) ou
  2 workers × ~1,1 s. Subir devagar via AIMD e **parar de subir** ao redor do teto real.
- Recuo mais lento e **cooldown progressivo** (cada flood novo aumenta o piso por mais
  tempo, em vez de voltar a 340 ms em poucos segundos).

---

## 4. Fases de implementação (incrementais, testáveis)

| Fase | Entrega | Arquivos |
| :--- | :--- | :--- |
| **1. Gate único** | `AccountRateLimiter` compartilhado; rotear `getMessages`/prewarm/`messagesExist`/`Search` por ele | `chunk-rate-limiter.ts`, `media-dc-pool.ts`, `prewarm.ts`, `channels.ts`, `reader.ts` |
| **2. Anti-rajada** | prewarm com cache/TTL global, workers/lote menores, poll só ocioso | `prewarm.ts`, `protocol.ts`, engine de poll |
| **3. Calibração upload** | taxa-alvo menor, decay lento, cooldown progressivo | `protocol.ts`, `chunk-rate-limiter.ts` |
| **4. Prioridade** | filas interativa/background; prewarm descartável sob carga | `media-dc-pool.ts` |
| **5. Telemetria + testes** | métricas (partes/s, floods/min, p95 por método, fila) + teste e2e com escrita real em `T:` | `telemetry-collector.ts`, `tests/*` |

---

## 5. Telemetria (para provar o ganho)

- Taxa efetiva (partes/s e MB/s), `floods/min`, tempo em pausa, profundidade da fila.
- Latência p95 por método RPC (a instrumentação do `client.invoke` já entrega a base).
- Tudo no `registro.log` (já ampliado para 4 MB) e na aba Logs.

---

## 6. Riscos e decisões

- **A meta de ~3 MB/s pode não ser atingível nesta conta/DC.** Melhor 1 MB/s **estável** do
  que 3 MB/s em picos com flood e queda a 0. A calibração define o número real.
- Isolamento de DC não está disponível (mesmo DC da sessão) → aceitar multiplexação, mas
  com prioridade.
- Sem conta real não há como calibrar: a validação exige um benchmark com escrita em `T:`.

---

## 7. Rollout

1. Implementar Fases 1–2, rodar `npm run check` + `npm test`, gerar instalador.
2. Validar com benchmark real e **acompanhar o log** ao vivo (floods/min, latências).
3. Ajustar constantes da Fase 3 com os números medidos.
4. Só depois Fases 4–5.

---

## 8. Como calibrar (tuning)

Tudo que era constante fixa agora vem de `config.tuning`, editável sem recompilar:

- **Tela Opções → "Ajustes finos (calibragem)"** (campo JSON) **ou**
- `%APPDATA%\televault\dados\config.json`, chave `tuning`.

Salvar recria o pool de upload com os novos valores. Campos vazios/ausentes usam o
padrão. Valores fora da faixa são "clampados" (nunca quebram).

| Chave | Padrão | Faixa | O que faz |
| :--- | ---: | :--- | :--- |
| `uploadLanes` | 2 | 1–8 | Conexões/workers paralelos de upload |
| `minIntervalMs` | 170 | 0–60000 | Piso do intervalo entre inícios de parte |
| `startIntervalMs` | 250 | 0–60000 | Intervalo inicial (gate “frio”) |
| `maxIntervalMs` | 1000 | 0–60000 | Teto do intervalo adaptativo |
| `floodIntervalMs` | 250 | 0–60000 | Intervalo mínimo após um flood |
| `floodMarginMs` | 2500 | 0–60000 | Margem somada ao `retry_after` |
| `jitterMs` | 100 | 0–60000 | Jitter anti-rajada |
| `cooldownMs` | 5000 | 0–600000 | Regime de 1 worker após flood |
| `increaseFactor` | 2 | 1–10 | Fator do intervalo a cada flood |
| `decayFactor` | 0.85 | 0.5–1 | Recuo por sequência limpa |
| `decayEvery` | 6 | 1–1000 | Envios limpos para recuar |
| `partSizeKib` | 512 | 64–1024 | Tamanho da parte enviada |
| `readParallelism` | 4 | 1–16 | Paralelismo de leitura/download |
| `msgCacheTtlMs` | 1800000 | 1 s–24 h | TTL do cache de mensagens |
| `prewarmWorkers` | 3 | 0–8 | Workers do prewarm (0 = desliga) |
| `prewarmMaxFiles` | 300 | 0–5000 | Arquivos por listagem no prewarm |
| `prewarmMaxQueue` | 600 | 0–20000 | Tamanho da fila de prewarm |
| `prewarmBatch` | 100 | 1–100 | IDs por `getMessages` no prewarm |

Além disso, `transfersSimultaneas` (1–10) continua controlando a concorrência do
WebDAV/driver. Para a Fase 1 da solução, os testes de calibragem devem começar com
`{"uploadLanes":1,"minIntervalMs":600,"prewarmWorkers":1,"prewarmBatch":25}` e subir
a partir dos números do log.
