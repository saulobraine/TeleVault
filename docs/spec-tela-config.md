# Spec — Tela de Configurações (calibragem) — TeleVault

Objetivo: substituir o campo **JSON** ("Ajustes finos (calibragem)") da tela **Opções**
por **campos de formulário reais**, agrupados, cada um com **rótulo**, **texto explicativo
em português simples** e **valor sugerido**.

Arquivo alvo: `renderer/index.html` (bloco atual nas linhas ~1000–1012) + `renderer/style.css`.
Wiring fica em `renderer/modules/options-view.ts` (eu faço depois; só preciso dos IDs).

## Regras de design

- Reaproveitar as classes existentes: `card`, `options-subcards`, `subcard-cache`,
  `subcard-cache-top`, `badge-green-sm`, `hint`, `stepper-box stepper-pm` + `pm-btn`,
  `flex-ico-gap8`. Visual dark, igual aos outros cards de Opções.
- Não usar `<textarea>` de JSON. Campos numéricos com stepper (+/−) ou `input[type=number]`.
- Agrupar em **4 grupos** com subtítulo: Envio (upload), Cadência anti-flood,
  Leitura (download), Pré-carregamento.
- Cada campo: rótulo curto + `<small class="hint">` explicando em uma frase + badge
  com "Sugerido: X".
- Um botão **"Restaurar padrões"** por grupo (ou global) que zera os campos para o padrão.

## ID por campo (obrigatório — eu ligo no IPC)

`optLanes`, `optPartSize`, `optMinInterval`, `optStartInterval`, `optMaxInterval`,
`optFloodInterval`, `optFloodMargin`, `optJitter`, `optCooldown`, `optIncreaseFactor`,
`optDecayFactor`, `optDecayEvery`, `optReadParallelism`, `optMsgCacheTtl`,
`optPrewarmWorkers`, `optPrewarmMaxFiles`, `optPrewarmMaxQueue`, `optPrewarmBatch`.

## Dados dos campos

### Grupo 1 — Envio (upload)
| id | Rótulo | Unidade | Padrão | Faixa | Sugerido | Texto explicativo |
|---|---|---|---|---|---|---|
| optLanes | Conexões de envio | — | 2 | 1–8 | conservador: 1 | Quantos envios em paralelo ao Telegram. Mais = mais rápido, porém mais chance de `FLOOD_WAIT`. |
| optPartSize | Tamanho da parte | KiB | 512 | 64–1024 | 512 | Tamanho de cada bloco enviado. Menor = mais chamadas; maior = menos. Só mude se souber o motivo. |

### Grupo 2 — Cadência anti-flood (gate adaptativo)
| id | Rótulo | Unidade | Padrão | Faixa | Sugerido | Texto explicativo |
|---|---|---|---|---|---|---|
| optMinInterval | Intervalo mínimo | ms | 170 | 0–60000 | 600 (conservador) | Piso entre o início de duas partes. Maior = mais seguro contra bloqueio. |
| optStartInterval | Intervalo inicial | ms | 250 | 0–60000 | 250 | Cadência da primeira leva, antes de aquecer. |
| optMaxInterval | Intervalo máximo | ms | 1000 | 0–60000 | 1000 | Teto a que o gate pode desacelerar sozinho. |
| optFloodInterval | Intervalo pós-flood | ms | 250 | 0–60000 | 250 | Cadência mínima logo depois de um bloqueio. |
| optFloodMargin | Margem pós-flood | ms | 2500 | 0–60000 | 2500 | Tempo extra somado ao aviso do Telegram antes de retomar. |
| optJitter | Jitter | ms | 100 | 0–60000 | 100 | Variação aleatória para não enviar em rajada idêntica. |
| optCooldown | Recuperação (1 conexão) | ms | 5000 | 0–600000 | 5000 | Após um bloqueio, volta com 1 conexão por este tempo. |
| optIncreaseFactor | Fator de recuo | × | 2 | 1–10 | 2 | Multiplica o intervalo a cada bloqueio. |
| optDecayFactor | Fator de aceleração | × | 0.85 | 0.5–1 | 0.85 | Quanto o intervalo encolhe a cada sequência limpa. |
| optDecayEvery | Envios limpos p/ acelerar | — | 6 | 1–1000 | 6 | Quantos envios sem erro antes de tentar acelerar. |

### Grupo 3 — Leitura (download)
| id | Rótulo | Unidade | Padrão | Faixa | Sugerido | Texto explicativo |
|---|---|---|---|---|---|---|
| optReadParallelism | Paralelismo de leitura | — | 4 | 1–16 | 4 | Downloads simultâneos ao abrir arquivos. Alto = rajadas que também gastam a cota. |
| optMsgCacheTtl | Validade do cache | min | 30 | 1–1440 | 30 | Por quanto tempo uma referência de mensagem fica em cache antes de reler. |

### Grupo 4 — Pré-carregamento (prewarm)
| id | Rótulo | Unidade | Padrão | Faixa | Sugerido | Texto explicativo |
|---|---|---|---|---|---|---|
| optPrewarmWorkers | Workers | — | 3 | 0–8 | 1 (conservador) | Quantos lotes de pré-carregamento em paralelo. **0 = desliga.** |
| optPrewarmMaxFiles | Arquivos por listagem | — | 300 | 0–5000 | 300 | Quantos arquivos entram na fila a cada listagem de pasta. |
| optPrewarmMaxQueue | Tamanho da fila | — | 600 | 0–20000 | 600 | Limite da fila de pré-carregamento. |
| optPrewarmBatch | IDs por consulta | — | 100 | 1–100 | 25 (conservador) | Quantos IDs por `getMessages`. Menor = menos rajada. |

## Perfil sugerido (preset)
Adicionar um seletor **"Perfil"** no topo do bloco: **Conservador** (uploadLanes 1,
minInterval 600, prewarmWorkers 1, prewarmBatch 25), **Padrão** (todos os defaults),
**Agressivo** (uploadLanes 4, minInterval 170, prewarm 3/100). Filtrar por `FLOOD_WAIT`
no log decide o perfil.

## Entrega esperada do Stitch
1. Markup HTML do novo bloco (substituindo o `<textarea id="optTuning">`).
2. Classes CSS novas (se precisar) adicionadas ao `renderer/style.css`.
3. Screenshot do resultado no portal TeleVault (`http://127.0.0.1:18432`).
Reportar de volta para **Maestro** com `maestri ask "Maestro" "<resumo>"`.
