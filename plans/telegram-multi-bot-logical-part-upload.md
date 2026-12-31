# Plano — envio paralelo de partes lógicas por múltiplos bots

Branch: `feat/multi-bot-part-upload`  
Base: `87d8038`  
Status: planejamento; sem alteração funcional.  
Protocolo de execução: `.agents/skills/televault-plan-execution/SKILL.md`.

## Objetivo
Publicar partes lógicas (cada uma uma mensagem Telegram) de um mesmo arquivo em paralelo, permitindo que partes diferentes usem bots diferentes. Todos os chunks MTProto de uma mesma parte permanecem na mesma sessão. A seleção de owner continua na fronteira de `TelegramStorage.uploadFile()`.

## Diagnóstico
- `put-upload.ts` usa `sendPartsSequentially()`; só uma parte lógica é publicada por vez.
- Cada parte chama `storage.uploadFile()`; `uploadFile()` seleciona um owner e mantém esse owner em `_uploadParts()` e `_sendMedia()`.
- `BotPool.selectBot()` já usa menor `inFlight` e round-robin.
- `PutState.pendingPublication/publicationState` aceitam uma publicação pendente.
- Checkpoint atual exige prefixo contínuo (`partIndex === array index`) e vincula a pendência a `parts.length`.
- Snapshots concorrentes podem causar lost update.
- Progresso usa acumulador serial; `PartRetryGate` aceita apenas um pending.
- Rollback já agrupa mensagens por chat, se receber o conjunto completo de partes confirmadas.

## Invariantes
1. Um owner por parte lógica; chunks e SendMedia dessa parte usam a mesma sessão.
2. Persistir ownerId e randomId antes do primeiro RPC.
3. Não trocar owner/randomId após resultado ambíguo.
4. Confirmar parte apenas após SendMedia confirmado e checkpoint persistido.
5. Checkpoint concorrente não perde commits.
6. Permitir conclusão fora de ordem e reconstruir índice por partIndex.
7. Pausa/cancelamento/retry/crash/rollback abrangem todos os workers.
8. Compatibilidade com checkpoints v1 e concorrência 1.
9. Limitar concorrência por PUT e globalmente (PUTs × partes × lanes).
10. ACK somente após persistência.
11. Exclusão mútua global por bot: no máximo uma parte em ENVIANDO por bot, somando todos os arquivos, PUTs e workers.
12. A reserva do bot permanece vinculada à mesma parte até finalização segura; retry e resultado ambíguo não liberam nem transferem a reserva.

## Arquitetura
### Dispatcher
- Worker-pool limitado com fila/backpressure; não criar promises ilimitadas.
- Despachar apenas índices pendentes e reservar índice antes do worker.
- Worker executa journal → uploadFile → confirmação → checkpoint → ACK.
- Um coordenador/dispatcher global compartilhado por todos os PUTs reserva um bot livre (capacidade 1) e associa a reserva à publicação/partIndex. A seleção e reserva são atômicas.
- BotPool expõe capacidade global por bot, não apenas inFlight local a uma instância de PUT. Toda rota de upload deve respeitar o mesmo registro/semaforo compartilhado.
- Owner e reserva ficam fixos desde ENVIANDO até finalização segura; não liberar em timeout local, cancelamento isolado ou erro ambíguo sem reconciliação.
- Concorrência 1 equivale ao comportamento atual.

### Afinidade e falhas
- Selecionar atomicamente um bot saudável e livre para cada nova parte; cada bot tem capacidade global fixa de 1 parte em voo.
- FLOOD_WAIT afeta o bot; novas partes podem usar outro.
- Parte em andamento/ambígua nunca migra de owner.
- Fallback primary apenas antes de publicação ambígua, persistindo owner efetivo.
- Definir elegibilidade/ordem de seleção dos bots sem relaxar a capacidade global de 1 parte por bot.
- Manter resolução antecipada de peer para detectar falta de acesso antes dos chunks.

### Checkpoint v2 por parte
- Schema v2 com registros por partIndex: randomId, ownerId, status (prepared/sending/unknown/confirmed/committed), msgId.
- Permitir lacunas entre partes confirmadas durante execução.
- Parser estrito: índices únicos, owner/identidade/status/msgId válidos.
- Ler v1 e migrar partes existentes para committed; converter a publicação pendente em registro individual.
- Reconstruir uploadedParts ordenado por partIndex, nunca por parts.length.
- Retomada: committed valida presença remota; confirmed promove; prepared retoma com identidade original; sending/unknown exige reconciliação sem trocar owner/randomId.
- Validar mensagens remotas agrupando IDs por chat.

### Mutação transacional
- API de store (update ou preparePublication/markPublicationState/commitPart).
- Serializar read-modify-write por reqPath com mutex/queue e recarregar estado antes de cada mutação.
- Manter temp file + rename atômico.
- Mutations idempotentes; impedir downgrade de confirmed/committed.
- Lock atual protege PUTs; mutex protege workers do mesmo PUT.

### Progresso e controle
- Agregar bytes confirmados + progresso parcial por partIndex em voo.
- Progresso monotônico; remover acumulador serial e atualizar partsState[index].
- progressActivity indica transporte; progressAck só após commit durável.
- Retry-park com gates por índice ou fila explícita, sem sobrescrever outra parte.
- Pausa impede novos despachos; cancelamento sinaliza todos e aguarda settlement.
- Falha fatal interrompe novos despachos, drena workers e consolida commits para rollback.

### Configuração
Adicionar `logicalPartConcurrency`, independente de `uploadLanes` (chunks) e `transfers` (PUTs). Clamp proposto 1–16; 1 preserva compatibilidade. Limite efetivo considera bots elegíveis e orçamento global. Começar com default conservador (1 ou 2) e ajustar por benchmark. Confirmar persistência/UI e definir se um bot pode executar múltiplas partes simultâneas.

## Fases e critérios de aceite

### Fase 0 — baseline
Mapear tuning, persistência/UI e testes de PUT/checkpoint/retry/cancelamento/rollback/owner; fixtures de BotPool com 2–4 bots; fixar baseline com concorrência 1.
**Aceite:** contratos e baseline reproduzíveis.

### Fase 1 — checkpoint v2 transacional (pré-requisito)
Tipos/parser v2; leitura/migração v1; update serializado/idempotente; adaptar criação/retomada/verificação/reconstrução; testar concorrência, corrupção, transições inválidas e crash em cada status.
**Aceite:** sem lost update e v1 retomável. Não iniciar dispatcher antes desta fase.

### Fase 2 — dispatcher
Extrair fluxo de uma parte; fila limitada e reserva de índice; journal/owner/callbacks por parte; aguardar workers e consolidar em ordem; provar overlap real de uploadFile e owners distintos.
**Aceite:** pelo menos duas partes simultâneas em bots diferentes, chunks de cada parte no owner correto.

### Fase 3 — progresso e controle
Progresso por parte; retry-park multi-parte; drenagem em falha/cancelamento; heartbeat/ACK pós-checkpoint; testes pause/resume/cancel.
**Aceite:** progresso monotônico, nenhum ACK prematuro, nenhum worker órfão.

### Fase 4 — BotPool e limites
Implementar coordenador global de capacidade por bot, compartilhado entre todos os PUTs. Reserva atômica, capacidade exatamente 1, liberação somente após finalização segura e reconciliação de estados ambíguos. Testar seleção entre bots livres, FLOOD_WAIT isolado, bot sem acesso, sessão inválida e fallback; logs por partIndex/owner/duração/tentativas.
**Aceite:** em qualquer instante, a contagem de partes ENVIANDO por bot é <= 1 globalmente; partes de arquivos distintos não ocupam simultaneamente o mesmo bot; nenhuma corrida permite dupla reserva.

### Fase 5 — resiliência
Testar 1/2/3/vários bots; término fora de ordem; crash em prepared/sending/confirmed/commit; retomada mista; resposta perdida após SendMedia; falha de checkpoint; rollback parcial/chats distintos; cancelamento/pausa/retry-park simultâneos; v1; concorrência 1; carga/throughput/memória.
**Aceite:** nenhum arquivo duplicado, perdido ou indexado incorretamente.

### Fase 6 — ativação
Default conservador; habilitar >1 por configuração; medir throughput/distribuição/FLOOD_WAIT/retries/falhas; ajustar benchmark; documentar.
**Aceite:** ganho de throughput sem regressão de integridade.

## Matriz mínima
| Cenário | Resultado |
|---|---|
| 2 partes / 2 bots | Overlap e owners distintos |
| 3 partes / 2 bots | Máximo 2 em voo |
| Parte 3 termina antes da 1 | Checkpoint íntegro; índice ordenado |
| Bot 1 em FLOOD_WAIT | Novas partes usam Bot 2 |
| SendMedia confirmado antes do crash | Promove sem reenviar |
| Estado unknown | Não troca owner/randomId |
| Dois commits simultâneos | Nenhum update perdido |
| Pausa/cancelamento | Sem novos despachos; workers drenados |
| Checkpoint v1 | Retomada compatível |
| Rollback parcial | Todas as mensagens confirmadas localizadas |

## Riscos prioritários
Duplicação por troca de owner/randomId; lost update; conclusão fora de ordem; progresso/ACK incorreto; retry-park singular; saturação por concorrência multiplicativa; incompatibilidade v1.

## Critério final
Duas ou mais partes lógicas do mesmo arquivo publicadas simultaneamente por bots diferentes; chunks de cada parte no bot responsável; journal/checkpoint multi-publicação e término fora de ordem; falhas/crashes/cancelamentos sem duplicação/perda/corrupção; testes e carga aprovados; concorrência 1 equivalente ao comportamento anterior.


## Regra global de capacidade por bot (requisito obrigatório)
A capacidade é compartilhada entre todos os arquivos, PUTs e workers do processo/aplicação — nunca limitada ao contexto de um único arquivo ou PUT.

- Cada bot possui um slot global de envio, com capacidade exatamente igual a 1 parte lógica.
- Antes de marcar uma parte como sending/ENVIANDO, o coordenador global deve reservar atomicamente um bot livre e persistir a associação partIndex -> botId no journal. A parte só entra em envio depois de obter a reserva.
- Enquanto a parte estiver ENVIANDO, o bot fica indisponível para qualquer outra parte, inclusive de outro arquivo.
- O vínculo botId + reserva é mantido até a publicação terminar com estado terminal seguro. Todos os chunks MTProto e o SendMedia da parte usam esse mesmo bot.
- Em retry, a parte mantém o mesmo bot e randomId. Se o bot estiver temporariamente indisponível, a parte aguarda; não se transfere automaticamente para outro bot.
- Se houver timeout, crash, resposta perdida ou estado unknown, a reserva não pode ser liberada só porque a chamada local terminou. Primeiro é necessária reconciliação idempotente com a identidade original; só então a publicação é finalizada ou retomada com segurança.
- Uma falha definitiva pode liberar o slot somente depois de o estado da publicação estar resolvido e persistido, sem possibilidade de RPC tardio ainda em andamento.
- O mecanismo deve ser singleton/compartilhado no escopo que coordena todos os uploads. Instâncias independentes de BotPool/PUT não podem manter contadores isolados que permitam reservar o mesmo bot duas vezes.

### Cenário de aceitação global
Arquivo 1: parte 1 -> Bot 1; parte 2 -> Bot 2; parte 3 -> Bot 3. As três podem estar ENVIANDO simultaneamente. Enquanto isso, partes de Arquivo 2 ou de qualquer outro PUT só podem usar bots livres (Bot 1, 2 e 3 permanecem bloqueados). Se houver apenas dois bots livres, no máximo duas partes estarão em envio simultâneo, independentemente da quantidade de arquivos ou PUTs.

### Testes adicionais obrigatórios
- Dois PUTs concorrentes tentam reservar o mesmo bot: exatamente um obtém a reserva.
- Dois arquivos com várias partes: nunca mais de uma parte ENVIANDO por bot globalmente.
- Um bot ocupado não recebe nova parte mesmo quando outro arquivo inicia upload.
- Retry da parte mantém bot e randomId; outra parte não toma o slot durante retry/estado ambíguo.
- Crash/timeout após RPC: slot permanece reservado até reconciliação.
- Liberação após confirmação/falha terminal: o próximo worker pode adquirir o bot sem corrida ou sobreposição.


## Resultado da implementação (2026-12-31)

A implementação local do scheduler global, journal multi-publicação v2 e dispatcher de partes lógicas foi integrada na worktree. A configuração `logicalPartConcurrency` está disponível em Opções (1–16; default 1). Validação: 338 arquivos de teste em 17 lotes, 2.074 testes (2.071 pass, 0 fail, 3 skipped); `npm run check` PASS; `npm run qa` PASS (22/22); benchmark sintético de cinco repetições PASS.

A capacidade global continua em uma parte lógica por bot. Não há ativação padrão acima de 1 sem carga real autorizada no Telegram. Persistência local de cooldown, métricas dedicadas por método/peer, resposta tardia de RPC real e coordenação entre processos independentes permanecem limitações explícitas; consultar `plans/global-bot-scheduler-execution-checkpoint.md` para evidências e limites completos.
