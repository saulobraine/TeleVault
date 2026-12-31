# Plano de implementação — GlobalBotScheduler e upload paralelo de partes lógicas

**Worktree:** `.worktrees/multi-bot-part-upload`  
**Branch:** `feat/multi-bot-part-upload`  
**Estado:** execução parcial; consultar `plans/global-bot-scheduler-execution-checkpoint.md` para evidências, bloqueios e fases pendentes.  
**Protocolo de execução:** `.agents/skills/televault-plan-execution/SKILL.md`.

## 1. Objetivo

Implementar publicação concorrente de partes lógicas de arquivos Telegram, distribuídas entre bots, com um coordenador global chamado `GlobalBotScheduler`.

O scheduler deve garantir que cada bot execute **no máximo uma parte lógica por vez**, considerando todos os arquivos, PUTs, transferências e workers da aplicação. A finalidade é controlar a pressão de envio por conta e reduzir a incidência de `FLOOD_WAIT`, sem prometer sua eliminação: limites do Telegram podem variar por método RPC, conta, peer e contexto.

Uma parte lógica corresponde a uma mensagem Telegram. Todos os chunks MTProto que compõem essa mensagem e o respectivo SendMedia permanecem na mesma sessão/bot.

## 2. Requisitos não negociáveis

1. Capacidade global por bot igual a 1 parte lógica em voo.
2. A capacidade é compartilhada por todos os PUTs e arquivos; não pode existir contador isolado por PUT.
3. Reserva de bot atômica: duas partes nunca podem adquirir simultaneamente o mesmo slot.
4. A associação `partIndex -> botId` e a identidade `randomId` são persistidas antes do primeiro RPC.
5. Depois que a parte inicia o envio, seu bot não muda durante retry, reconexão ou reconciliação.
6. O slot não é liberado por timeout local, cancelamento do chamador ou perda de resposta se ainda houver RPC em andamento ou resultado ambíguo.
7. Um bot em `FLOOD_WAIT` fica em cooldown até o prazo informado pelo Telegram; nenhuma nova parte começa nesse bot durante o cooldown.
8. Cooldown é individual por bot e, quando possível, contextualizado por método/peer para diagnóstico e políticas adicionais; a indisponibilidade global do bot deve respeitar o limite mais restritivo aplicável.
9. Se todos os bots estiverem ocupados/em cooldown, a fila aguarda com backpressure. Não se cria concorrência extra.
10. Checkpoint e progresso são atualizados por operações transacionais/idempotentes, sem lost update.
11. Conclusão fora de ordem é suportada; a ordem lógica das partes é reconstruída por índice.
12. Compatibilidade com checkpoints antigos e comportamento equivalente quando a concorrência lógica configurada for 1.

## 3. Modelo de domínio e estados

### 3.1 Estados de parte

- `queued`: aguardando bot elegível.
- `reserved`: bot e slot adquiridos, ainda sem RPC.
- `prepared`: identidade e owner persistidos no journal.
- `sending`: RPCs de upload/publicação em andamento.
- `retry_wait`: falha transitória conhecida; reserva e afinidade mantidas se a operação ainda pertence à mesma publicação.
- `unknown`: resultado remoto ambíguo; exige reconciliação com o mesmo bot/randomId.
- `confirmed`: SendMedia confirmado e metadados remotos conhecidos.
- `committed`: checkpoint durável finalizado.
- `failed_terminal`: falha terminal resolvida e persistida; slot pode ser liberado.
- `cancelled_safe`: cancelamento concluído sem RPC pendente/ambíguo; slot pode ser liberado.

Não confundir estado de fila com estado de publicação. Uma parte em `unknown` não volta à fila como uma nova publicação.

### 3.2 Estados do bot

- `available`: sessão saudável e sem reserva/cooldown.
- `reserved`: slot associado a uma parte.
- `cooldown`: bloqueado até `cooldownUntil`.
- `unhealthy`: sessão inválida/desconectada ou erro operacional que impede envio.
- `disabled`: bot explicitamente indisponível na configuração.

A elegibilidade deve considerar simultaneamente saúde, cooldown, reserva e permissões/acesso ao peer.

## 4. Responsabilidades arquiteturais

### 4.1 GlobalBotScheduler

Novo serviço de coordenação global, singleton no escopo de runtime que atende todos os PUTs.

Responsabilidades:
- manter registro de capacidade/reserva por bot;
- fornecer fila global de partes elegíveis;
- reservar bot atomicamente;
- selecionar entre bots livres com política configurável e fairness;
- aplicar cooldowns e deadlines de `FLOOD_WAIT`;
- acordar a fila quando um slot for liberado ou cooldown expirar;
- impedir starvation de arquivos/PUTs;
- expor métricas e eventos estruturados;
- reconciliar reservas órfãs na inicialização/retomada;
- coordenar shutdown sem liberar slots prematuramente.

API conceitual (nomes finais dependem dos padrões do projeto):
- `enqueue(request)`
- `acquire(signal)` / `reserve(partitionKey, partIdentity)`
- `markSending(reservation)`
- `reportFloodWait(reservation, seconds, context)`
- `reportTransientFailure(reservation, error)`
- `complete(reservation, outcome)`
- `releaseSafe(reservation)`
- `getSnapshot()`
- `shutdown({ drain })`

A API deve usar tokens de reserva não forjáveis/únicos, validar owner e impedir double-release, stale release e liberação por worker que não é dono do token.

### 4.2 BotPool

Permanece responsável por sessões, conexão, seleção/identificação de bots e operações Telegram. Não deve manter um segundo contador concorrente que contradiga o scheduler.

Toda operação de publicação de parte deve passar pelo scheduler. Não pode existir caminho alternativo que invoque upload/publicação sem reserva global.

### 4.3 Upload dispatcher por PUT

Responsável por dividir o arquivo em partes lógicas e alimentar o scheduler com tarefas. Não seleciona bot diretamente. Pode haver workers locais limitados, mas a capacidade global do scheduler é a autoridade final.

### 4.4 Checkpoint store

Responsável por journal multi-parte e mutações transacionais serializadas por arquivo/reqPath. Não deve depender de snapshots locais obsoletos.

### 4.5 FloodWait policy

Componente de interpretação de erros Telegram e cálculo de cooldown. Deve extrair segundos/retry-after da estrutura real da biblioteca, sem depender apenas de regex em mensagens quando houver código tipado.

## 5. Política de agendamento

### 5.1 Seleção de bot

1. Filtrar bots habilitados, saudáveis, com sessão pronta, acesso ao peer e sem cooldown.
2. Excluir qualquer bot com slot reservado.
3. Selecionar um bot livre por política least-recently-used/round-robin entre elegíveis; evitar hot-spot em um bot.
4. Reservar atomicamente antes de devolver o bot ao worker.
5. Se nenhum bot for elegível, aguardar o próximo evento/deadline, respeitando cancelamento e shutdown.

Não usar retry agressivo nem rodízio imediato para ignorar um `FLOOD_WAIT`. Um bot penalizado deve permanecer em cooldown pelo período exigido.

### 5.2 Fairness entre arquivos

A fila global não deve permitir que um arquivo grande monopolize todos os slots livres. Considerar round-robin por PUT/arquivo ou filas por fluxo com escalonamento fair.

Critérios:
- limite de tarefas pendentes por PUT;
- não materializar promises ilimitadas;
- backpressure na leitura/segmentação;
- cancelamento remove tarefas ainda não reservadas;
- tarefas já reservadas seguem a semântica de cancelamento seguro.

### 5.3 Retry

- Erro antes de qualquer RPC: pode desfazer preparação e devolver tarefa à fila, mantendo consistência do journal.
- Erro transitório com resultado comprovadamente não publicado: manter owner e randomId da tentativa quando a operação puder ser repetida com segurança; aplicar atraso/backoff sem liberar o bot para outra parte se o fluxo ainda está ativo.
- `FLOOD_WAIT`: registrar cooldown; não iniciar nova parte no bot. Se a parte atual ainda precisa de retry, manter sua afinidade e aguardar o cooldown; não transferi-la para outro bot.
- Erro ambíguo após RPC: marcar `unknown`, manter reserva/afinidade lógica e reconciliar; nunca criar publicação duplicada com outro bot.
- Falha terminal confirmada: persistir estado terminal e só então liberar slot.

É necessário validar na implementação quais erros permitem provar que nenhuma publicação foi aceita. Não classificar timeout genérico como falha segura.

## 6. Controle de FLOOD_WAIT

### 6.1 Registro

Guardar por bot:
- `cooldownUntil` absoluto;
- duração recebida;
- método RPC e fase;
- peer/contexto quando disponível;
- timestamp, número de ocorrências e última ocorrência;
- origem do erro e tentativa/parte associada.

Persistir cooldowns? Avaliar persistência leve para reinício do processo, com relógio monotônico em runtime e timestamp absoluto persistido. Na inicialização, recalcular tempo restante com tolerância a clock skew. Não persistir identificadores sensíveis desnecessários.

### 6.2 Cálculo

- Respeitar integralmente o tempo indicado pelo Telegram.
- Adicionar pequena margem de segurança configurável apenas se compatível com a semântica do erro.
- Backoff exponencial com jitter apenas para erros transitórios sem retry-after explícito.
- Não reduzir um cooldown existente ao receber um prazo menor; usar o deadline mais restritivo aplicável.
- Cooldown não é substituto de rate limiting por método/peer. Se evidência do código indicar limites adicionais, modelá-los sem enfraquecer o slot global de 1 parte por bot.

### 6.3 Recuperação

Ao expirar o cooldown, revalidar sessão e saúde antes de liberar o bot para novas reservas. Não disparar simultaneamente todas as tarefas acumuladas: o slot continua sendo 1 e a fila usa fairness/backpressure.

## 7. Checkpoint v2 e consistência transacional

### 7.1 Schema

Evoluir para journal por `partIndex`, contendo no mínimo:
- `partIndex`;
- `ownerId/botId`;
- `randomId`;
- `status`;
- `msgId` quando confirmado;
- `reservationId`/identificador de geração;
- timestamps relevantes;
- dados de reconciliação necessários.

O estado do scheduler e o checkpoint precisam ter uma estratégia consistente de recuperação. Definir claramente a fonte de verdade para reservas ativas após crash: journal durável + reconstrução conservadora, sem assumir que slots antigos estão livres quando houver publicação ambígua.

### 7.2 Mutação

- serializar read-modify-write por reqPath;
- recarregar estado antes de cada mutação;
- usar transições condicionais e idempotentes;
- impedir downgrade de `confirmed/committed`;
- gravar arquivo temporário e renomear atomicamente;
- garantir que workers concorrentes não sobrescrevam alterações alheias;
- atualizar índice de partes confirmadas por `partIndex`, aceitando lacunas durante execução.

### 7.3 Migração

- ler checkpoint v1;
- converter partes concluídas em `committed`;
- converter publicação pendente para journal individual;
- preservar owner/randomId quando disponíveis;
- tratar campos ausentes de forma conservadora;
- manter testes de retomada v1 e round-trip v2.

### 7.4 Ordem obrigatória de persistência

1. Adquirir reserva global.
2. Persistir `prepared` com botId/randomId/reservationId.
3. Marcar `sending` antes do primeiro RPC.
4. Executar todos os chunks e SendMedia com a mesma sessão.
5. Persistir `confirmed` após confirmação remota.
6. Persistir `committed` e ACK de progresso.
7. Liberar slot somente quando não existir RPC pendente/ambíguo e a publicação estiver resolvida.

Falha entre passos exige reconciliação determinística; não liberar slot por simples finally.

## 8. Concorrência, cancelamento e ciclo de vida

- O scheduler deve ser singleton e injetado no caminho compartilhado de todos os uploads.
- Se o runtime possuir múltiplos processos, workers ou instâncias, avaliar lock distribuído/IPC; singleton em memória só garante exclusão mútua dentro de um processo.
- Shutdown deve parar novas reservas, aguardar ou cancelar operações ativas e persistir estado recuperável.
- Cancelar PUT remove tarefas ainda em fila daquele PUT.
- Para tarefa reservada, sinalizar cancelamento e aguardar conclusão segura; se o RPC ficar ambíguo, manter registro de reconciliação.
- Evitar deadlocks: definir ordem única de aquisição de locks (scheduler/reserva versus checkpoint), nunca aguardar rede mantendo mutex global.
- Usar fila/condition/event-driven wakeups; não criar timers/polling por tarefa sem limite.
- Tratar clock monotônico para deadlines em runtime e relógio absoluto para persistência.

## 9. Configuração

Separar claramente:
- `logicalPartConcurrency`: limite de partes lógicas simultâneas por PUT;
- capacidade global por bot: fixa em 1, não configurável acima de 1;
- `uploadLanes`: concorrência interna de chunks MTProto dentro de uma única parte, sem permitir outra parte no mesmo bot;
- `transfers`: PUTs simultâneos;
- parâmetros de fila/fairness/backpressure;
- margem de cooldown, se justificada por testes.

A concorrência efetiva é limitada por bots elegíveis e livres, não pela multiplicação irrestrita de PUTs × partes. Concorrência lógica 1 deve manter o fluxo anterior.

## 10. Observabilidade

Eventos estruturados mínimos:
- tarefa enfileirada/dequeued;
- bot elegível/inelegível e motivo;
- reserva adquirida/liberada;
- início/fim de parte;
- cooldown iniciado/estendido/expirado;
- FLOOD_WAIT por bot/método/peer;
- retry e reconciliação;
- checkpoint transition;
- cancelamento e shutdown.

Métricas:
- partes em voo por bot (invariante <= 1);
- bots livres/ocupados/em cooldown/indisponíveis;
- tamanho e idade da fila;
- tempo de espera até reserva;
- duração por parte;
- FLOOD_WAIT por bot e método;
- retries, estados unknown e reconciliações;
- throughput e taxa de sucesso;
- fairness/tempo de espera por PUT.

Logs não devem expor tokens, credenciais, conteúdo de arquivos ou dados privados desnecessários.

## 11. Fases de implementação e gates

### Fase 0 — Auditoria e contratos
Mapear ciclo de vida do BotPool, criação de PUT, injeção de dependências, processos/instâncias, persistência, retry e parsing real de FLOOD_WAIT. Definir escopo singleton/IPC e contratos.
**Gate:** provar que todo caminho de publicação pode ser roteado pelo scheduler e identificar todos os pontos de RPC.

### Fase 1 — Checkpoint transacional v2
Implementar journal multi-parte, mutações serializadas, migração v1, transições idempotentes e recuperação de estados ambíguos.
**Gate:** testes concorrentes demonstram ausência de lost update; crash/restart não duplica publicação.

### Fase 2 — GlobalBotScheduler básico
Implementar registro de bots, slot global de capacidade 1, token de reserva, fila limitada, fairness e cancelamento de tarefas ainda não reservadas.
**Gate:** teste concorrente com vários PUTs comprova que nunca existem duas reservas ativas para o mesmo bot.

### Fase 3 — Integração BotPool e upload de parte
Refatorar upload de uma parte para receber sessão/reserva explícita; remover seleção independente dentro de uploadFile ou garantir que ela valide a reserva. Todos os chunks/SendMedia ficam no owner reservado.
**Gate:** instrumentação demonstra uma parte por bot e owners distintos para partes simultâneas.

### Fase 4 — FloodWaitPolicy e cooldown
Mapear erros reais da biblioteca, interpretar retry-after, manter cooldown individual, revalidar sessão e aplicar backoff/jitter aos erros sem prazo explícito.
**Gate:** bot em cooldown não recebe nova parte; outros bots livres continuam trabalhando; nenhuma publicação ambígua migra.

### Fase 5 — Dispatcher paralelo e fairness
Adicionar workers limitados por PUT que alimentam fila global; permitir conclusão fora de ordem; backpressure e fairness entre arquivos.
**Gate:** com N bots saudáveis, até N partes em envio simultâneo, nunca duas no mesmo bot; arquivos concorrentes progridem sem starvation.

### Fase 6 — Progresso, retry, pausa e cancelamento
Progresso agregado por índice, ACK pós-commit, retry-park multi-parte, pause/resume e drenagem de workers.
**Gate:** progresso monotônico, nenhum ACK prematuro, nenhum worker órfão e slots sem liberação insegura.

### Fase 7 — Recuperação e hardening
Testar crash em cada transição, RPC tardio, timeout, reconexão, sessão inválida, shutdown e restart; reconciliar reservas órfãs.
**Gate:** nenhuma duplicação/perda/corrupção e scheduler volta a estado consistente.

### Fase 8 — Benchmark e ativação gradual
Medir throughput, distribuição, FLOOD_WAIT, fila, memória e fairness. Ativar concorrência lógica >1 gradualmente, mantendo capacidade por bot fixa em 1.
**Gate:** ganho mensurável sem regressão de integridade nem aumento indevido de FLOOD_WAIT.

## 12. Matriz de testes obrigatória

| Cenário | Resultado esperado |
|---|---|
| 2 PUTs reservam ao mesmo tempo | Só uma parte adquire cada bot |
| 3 partes, 3 bots | Até 3 partes em voo, um bot por parte |
| 5 arquivos, 2 bots | No máximo 2 partes em voo globalmente |
| Bot 1 ocupado | Nenhum outro arquivo usa Bot 1 |
| Bot 1 em FLOOD_WAIT | Bot 1 bloqueado até deadline; Bot 2 pode trabalhar |
| Todos bots em cooldown | Fila aguarda sem spin/polling agressivo |
| Cooldown estendido | Deadline nunca diminui indevidamente |
| Retry da parte | Mesmo bot/randomId, sem slot duplicado |
| Timeout após SendMedia | Estado unknown; slot não é liberado até reconciliação |
| Crash após prepared | Retomada idempotente |
| Crash após sending | Reconciliação sem troca de owner |
| Crash após confirmed | Commit local sem novo envio |
| Duas gravações simultâneas | Nenhum progresso perdido |
| Parte 3 termina antes da 1 | Índices e checkpoint íntegros |
| Cancelar PUT em fila | Tarefas não reservadas removidas |
| Cancelar PUT em RPC | Drenagem/reconciliação antes de liberar slot |
| Shutdown/restart | Reservas reconstruídas conservadoramente |
| Sessão inválida | Bot marcado unhealthy; fila usa outros elegíveis |
| Peer sem acesso | Falha tratada sem bloquear outros bots |
| Concorrência lógica 1 | Compatibilidade funcional com comportamento anterior |
| Checkpoint v1 | Migração/retomada sem perda |

## 13. Critérios finais de aceite

- Uma única autoridade global de reserva por bot.
- Invariante observável: `activePartsByBot[botId] <= 1` em todo instante.
- Todas as publicações passam pelo GlobalBotScheduler.
- Partes diferentes podem ser publicadas em paralelo por bots diferentes.
- Todos os chunks de uma parte permanecem no bot reservado.
- FLOOD_WAIT bloqueia o bot pelo prazo correto, sem retries agressivos.
- Fila aplica backpressure e fairness entre arquivos.
- Checkpoint transacional não perde progresso e recupera estados ambíguos.
- Pausa/cancelamento/shutdown não liberam slots enquanto RPCs podem continuar.
- Testes automatizados e benchmarks aprovados.

## 14. Riscos e decisões que precisam ser fechadas na Fase 0

1. O runtime é um único processo? Se houver múltiplos processos, singleton em memória não basta: será necessário IPC/lock distribuído.
2. O BotPool atual mantém inFlight por instância ou há um registro compartilhado? Eliminar dupla fonte de verdade.
3. Quais erros Telegram são tipados e como a biblioteca representa retry-after?
4. Um FLOOD_WAIT ocorre em upload de chunks, SendMedia ou ambos? Mapear todos os RPCs e aplicar cooldown no escopo correto.
5. Como a sessão/peer é validada antes de reservar um bot?
6. O cancelamento da biblioteca realmente interrompe RPC em andamento? Se não, a reserva deve sobreviver ao cancelamento do PUT.
7. Como o cooldown sobrevive a reinício sem criar espera incorreta por clock skew?
8. Qual a política de fairness apropriada sem aumentar memória ou latência?

## 15. Escopo explícito

Incluído: scheduler global, fila, reserva atômica, capacidade 1 por bot, cooldown FLOOD_WAIT, upload paralelo de partes lógicas, checkpoint transacional, recuperação, métricas e testes.

Não incluído: paralelizar chunks de uma mesma mensagem entre bots; aumentar capacidade acima de uma parte por bot; trocar owner de publicação ambígua; prometer eliminação total de FLOOD_WAIT; contornar limites impostos pelo Telegram.

## 16. Relação com o plano anterior

Este documento aprofunda e complementa `plans/telegram-multi-bot-logical-part-upload.md`. Na implementação, consolidar os dois planos antes de iniciar código, removendo duplicações e tratando este documento como especificação detalhada do GlobalBotScheduler.


---

## 17. Estado de execução (2026-12-31)

Este plano está em execução e **ainda não está concluído**.

### Implementado nesta retomada
- Journal v2 multi-publicação por PUT: \`publicationStates\`, \`pendingPublications\` e \`committedParts\` indexados por \`partIndex\`; partes committed podem ser esparsas durante execução.
- Dispatcher worker-pool por PUT, \`logicalPartConcurrency\` configurável de 1 a 16 (padrão 1), limitado também pela capacidade global do scheduler.
- Progresso agregado de bytes confirmados e progresso parcial por parte; ACK emitido somente após commit durável.
- Workers param de iniciar novas partes após falha e aguardam todas as operações já em voo antes de propagar erro.
- Retry-park independente por índice, retomada sparse sem reenviar partes committed e commit fora de ordem.
- Estado \`rejected\` persistido após rejeição RPC tipada; reassociação de owner só é permitida após essa prova explícita, preservando \`randomId\`.
- Backpressure global (\`maxQueued\`, padrão 4096, erro \`EBOTQUEUEFULL\`), fairness round-robin por fluxo e capacidade 1 por identidade.
- Benchmark sintético \`npm run benchmark:logical-parts\`, medindo throughput, fairness e isolamento de FLOOD_WAIT.

### Evidência específica atual
- Testes focados PUT/checkpoint/SendMedia/scheduler: 25/25 passaram; suíte PUT/publication intent: 11/11 passou.
- Teste integrado do dispatcher comprova overlap de duas partes em dois bots, nunca mais de uma parte por bot, commit fora de ordem e checkpoint ordenado.
- Teste de falha comprova que não há novo dispatch após falha e que workers em voo são drenados.
- Teste de retomada sparse comprova reenvio apenas do índice unresolved, mantendo owner, reservationId e randomId.
- Benchmark sintético: 16 partes / 4 bots / 35 ms simulados — 23,33 partes/s em concorrência 1; 51,55 em 2; 102,28 em 4; 100,02 em 8. Pico ativo 1/2/4/4; fairness entre 4 fluxos e 2 bots com dispersão de primeiro início ~29,1 ms; bot em FLOOD_WAIT não recebeu nova parte.
- Concorrência padrão permanece 1; não ativar acima disso por padrão sem benchmark de Telegram real.

### Gates e riscos ainda abertos
- Matriz completa de crash em cada fronteira (prepared/sending/unknown/confirmed/commit), RPC tardio, shutdown e restart ainda não foi executada integralmente.
- Teste dedicado cobre pause/resume com múltiplos workers e garante ausência de confirmação/novo dispatch enquanto pausado; teste de falha cancela waiter global e drena workers em voo. Ainda falta teste com RPC Telegram real e resposta tardia após cancelamento.
- Cooldown FLOOD_WAIT não é persistido entre reinícios; telemetria por método/peer ainda é limitada.
- Singleton é process-wide; auditoria atual delimita o caminho de upload ao processo Electron principal, sem lock distribuído entre processos independentes. Se novos runtimes de upload forem habilitados em processos separados, será necessário IPC/lock.
- Benchmark é sintético, não substitui carga controlada contra Telegram real.
- Gates completos finais (\`npm test\`, \`npm run check\`, \`npm run qa\`, diff audit) ainda precisam ser registrados após as últimas mudanças.

O estado detalhado e a sequência obrigatória de retomada ficam em \`plans/global-bot-scheduler-execution-checkpoint.md\`. Não marcar critérios finais como aprovados enquanto os gates e a matriz de hardening permanecerem abertos.

### Validação local final (2026-12-31)

A implementação local e os gates automatizados foram concluídos. Evidências finais: `npm run test:batched` PASS (338 arquivos, 17/17 lotes, 2.074 testes, 2.071 pass, 0 fail, 3 skipped); `npm run check` PASS; `npm run qa` PASS (22/22); `git diff --check` PASS. O controle de concorrência lógica foi incluído em Opções (1–16, default 1) e o progresso fica abaixo de 100% até todos os commits duráveis.

Benchmark sintético de cinco repetições: medianas de 21,15 / 42,13 / 84,35 / 84,19 partes/s para concorrência 1 / 2 / 4 / 8, com pico de bots ativos 1 / 2 / 4 / 4; fairness entre quatro fluxos e dois bots teve dispersão de primeiro início de 30,5 ms; o cenário FLOOD_WAIT isolou corretamente o bot em cooldown.

**Limites externos ainda não validados:** benchmark/carga Telegram real (requer contas de teste autorizadas), resposta tardia de RPC real após cancelamento, persistência de cooldown entre reinícios, telemetria dedicada por método/peer e coordenação distribuída entre processos independentes. O default permanece 1 e o escopo suportado continua sendo o processo Electron principal. Esses limites estão detalhados no checkpoint; não são declarados como aprovados.
