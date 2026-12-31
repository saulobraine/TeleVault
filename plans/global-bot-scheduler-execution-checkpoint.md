# Checkpoint de execução — GlobalBotScheduler

Data: 2026-12-31
Worktree: `.worktrees/multi-bot-part-upload`
Branch: `feat/multi-bot-part-upload`
Plano principal: `plans/global-bot-scheduler-implementation-plan.md`

## Estado da execução

**Implementação funcional ampliada; ainda não aprovada como 100% concluída.** O checkpoint/journal v2 agora acompanha múltiplas publicações por índice, o PUT possui worker-pool limitado por `logicalPartConcurrency`, suporta commit fora de ordem e retry-park independente por parte. O limite por bot continua global e fixo em 1. A concorrência configurável permanece em 1 por padrão; benchmarks sintéticos passaram, mas ainda falta validação de carga real no Telegram e fechar hardening operacional.

- Alterações preexistentes do usuário preservadas: `AGENTS.md`, `.agents/`, plano principal e plano complementar.
- Nenhum commit, PR, merge ou tag foi realizado.
- Dependências instaladas via `npm ci --ignore-scripts`; npm reportou 46 vulnerabilidades (38 moderate, 8 high). Nenhuma correção automática foi aplicada.
- Escopo do singleton: processo Electron principal. Não existe lock distribuído/IPC entre processos independentes; esse limite permanece explícito.
- Identidade primária estável é necessária para ativar o scheduler; sem `primaryIdentity` ou `primaryClient.session.save()`, BotPool mantém o caminho local legado para compatibilidade. Esse fallback não prova exclusão global entre instâncias.

## Fase 1 — checkpoint transacional v2

**Núcleo multi-publicação implementado; hardening de crash ainda parcial.**

- Parser aceita schema v1/v2 e migra v1 para journal `publications[]`; schema v2 aceita partes committed esparsas e publicações simultâneas por índice.
- Journal suporta transições monotônicas, `updatePublication()`, `commitPublication()`, commits fora de ordem, owner/reservation/randomId independentes por parte e serialização de mutações por arquivo com lock cross-process.
- Parser v2 valida consistência bidirecional entre publicações committed e partes.
- PUT persiste identidade SendMedia antes do RPC, confirma após resposta e promove cada confirmed para committed sem reenviar; retomada com partes esparsas reenvia apenas os índices não resolvidos.
- `pendingPublication` agora preserva `reservationId` durante parse/migração; teste cobre round-trip e migração.
- `listUnresolvedPublications()` enumera journals sending/unknown. Na entrada de PUT, leases ambíguos são reconstituídos no scheduler antes de enfileirar uma nova parte; checkpoints legados sem reservationId recebem um ID durável antes da restauração.
- A retenção/reconstrução de lease está coberta em testes unitários; ainda faltam testes de crash em todas as fronteiras e integração de recuperação em runtime real.
- Testes focados checkpoint/PUT anteriores e atuais: passaram na execução focada; ver gates finais abaixo.

## Fase 2 — GlobalBotScheduler

**Implementada no núcleo e integrada parcialmente.**

- Scheduler process-wide, identidade de credencial/session hash SHA-256, capacidade 1 por identidade, token de reserva, round-robin entre fluxos, cooldown, health/enable, cancelamento de waiter e restauração idempotente.
- BotPool usa aliases estáveis derivados da identidade (não UUID efêmero), compartilhados entre instâncias e reconstruções.
- BotPool conecta aquisição/liberação de reservation ao lease de parte lógica; primary também passa pelo scheduler quando tem identidade estável.
- `disableBot()` propaga desativação ao scheduler; `reportFlood()` propaga cooldown global. FLOOD_WAIT de SendMedia também é encaminhado ao BotPool.
- Testes adicionados para capacidade compartilhada entre BotPools, alias estável, restauração de lease, cooldown, desativação, limite da fila e liberação de capacidade após cancelamento (9/9 testes do scheduler passaram).
- Fila global agora tem teto configurável no construtor (`maxQueued`, default 4096; clamp 0–100000), rejeita excesso com `EBOTQUEUEFULL` antes de alocar waiter e libera capacidade naturalmente quando waiters são despachados/cancelados. Teste de regressão cobre limite 1 e rejeição do segundo waiter excedente.
- O singleton não coordena processos separados.

## Fase 3 — integração BotPool/uploadFile

**Parcialmente concluída.**

- `uploadFile()` adquire reservation antes dos chunks; chunks e SendMedia permanecem no owner selecionado.
- Callback de owner persiste `reservationId` no checkpoint antes de qualquer RPC.
- Retomada passa `reservationId`, `flowId` estável (`fileId`) e `partIndex` ao scheduler.
- Erros ambíguos de SendMedia retêm lease; resultado confirmado permite liberação após persistência; rejeição RPC tipada é classificada como negativa definitiva e permite fallback seguro.
- Fallback para primary passa pelo scheduler e persiste novo owner.
- Testes de owner ambíguo, fallback, BotPool e SendMedia passaram.
- Falta prova de ponta a ponta com runtime real e falhas concorrentes de ciclo de vida.

## Fase 4 — FLOOD_WAIT

**Parcialmente integrada.**

- FLOOD_WAIT em chunks e SendMedia alimenta cooldown global por identidade.
- Cooldown mantém deadline mais restritivo no scheduler; slot da parte atual permanece reservado durante retry.
- Ainda faltam testes de extração de retry-after em todos os formatos reais GramJS, cooldown persistido após reinício e métricas por método/peer.

## Fases 5–8 — estado atualizado

1. **Dispatcher paralelo/fairness:** implementado worker-pool limitado por PUT, configurável de 1 a 16 e padrão 1. Cada worker reserva uma parte lógica; `GlobalBotScheduler` mantém capacidade global 1 por identidade de bot e round-robin por fluxo. Teste integrado exercita duas partes simultâneas em dois bots distintos, confirma fora de ordem e valida journal/índice ordenados. Em falha, novos despachos param e todos os workers já em voo são aguardados.
2. **Progresso/retry/pausa/cancelamento multi-parte:** retry-park usa Map por `partIndex`; teste confirma dois parks independentes e retries seletivos. Progresso agregado soma bytes confirmados e progresso parcial de todas as partes em voo; ACK ocorre somente após commit durável. Teste cobre pause/resume de múltiplos workers sem confirmar nem despachar enquanto pausado. Falha aborta waiters globais pendentes e drena workers em voo; leases ambíguos continuam retidos. Ainda falta teste com RPC Telegram real e cancelamento de transporte durante resposta tardia.
3. **Hardening:** journal persiste estados `prepared/sending/unknown/rejected/confirmed/committed`; owner só pode ser reassociado depois de rejeição RPC definitiva persistida. Recuperação de partes committed esparsas e publicação unknown mantém owner/randomId/reservation. Falta matriz de crash em todas as fronteiras, cooldown persistido entre reinícios, observabilidade por método/peer e validação de ciclo de vida real.
4. **Benchmark/ativação gradual:** criado `npm run benchmark:logical-parts`. Benchmark sintético (16 partes, 4 bots, serviço simulado de 35 ms): concorrência 1 = 23,33 partes/s; 2 = 51,55; 4 = 102,28; 8 = 100,02. Pico observado respeitou 1/2/4/4 slots. Fairness sintética com 4 fluxos/2 bots teve dispersão de primeiro início ~29,1 ms; cenário FLOOD_WAIT confirmou que bot em cooldown é ignorado enquanto outro bot livre continua elegível. Não ativar >1 por padrão sem benchmark real de Telegram.

## Evidências de validação

- `npm run check`: PASS na última compilação/typecheck após dispatcher, tuning e journal multi-publicação (revalidar ao final da suíte).
- `npm run compile`: PASS após alterações atuais.
- Testes focados scheduler/BotPool: PASS (incluindo capacidade compartilhada, identidade estável, restore, cooldown e disable).
- Testes focados checkpoint v2: PASS (incluindo migração de reservationId e listagem/restauração de leases ambíguos).
- Testes focados SendMedia/owner: PASS (incluindo rejeição RPC definitiva versus falha ambígua).
- `npm test`: execução completa após dispatcher multi-parte em andamento; registrar contagem final quando terminar.
- `npm run qa`: gate anterior PASS G1–G22; reexecutar após as alterações atuais antes de concluir.
- `git diff --check`: PASS; somente avisos de normalização CRLF/LF em arquivos preexistentes/modificados.
- Auditoria Git: branch `feat/multi-bot-part-upload`; sem commit/PR/merge/tag.

## Próxima sequência obrigatória

1. Finalizar `npm test`, `npm run check`, `npm run qa`, benchmark sintético e `git diff --check` após o último diff.
2. Acrescentar testes de pausa/cancelamento concorrente e confirmar que todos os estados ambíguos retêm owner/reservation até resolução.
3. Completar matriz de crash/restart, ciclo de vida de shutdown e observabilidade; avaliar cooldown persistente e runtime multiprocesso com evidência do topology.
4. Fazer benchmark com Telegram real apenas em ambiente de teste com contas/bots autorizados; manter default 1 enquanto essa evidência não existir.
5. Só então marcar o plano como concluído. Não fazer commit/PR sem autorização explícita.

## Encerramento da validação local (2026-12-31)

Esta seção substitui os estados provisórios e números de benchmark registrados acima.

### Implementações finais incluídas
- `logicalPartConcurrency` agora tem controle visível em Opções, faixa 1–16 e default 1; o renderer TypeScript, HTML, tuning do main e teste de paridade estão sincronizados.
- O progresso agregado não alcança 100% enquanto existir parte lógica sem commit durável. O teto intermediário é 99%; 100% só é emitido após todos os commits.
- O teste de heartbeat foi ajustado para distinguir heartbeats redundantes entre frames reais (proibidos) de heartbeat legítimo após o último byte, enquanto o commit durável ainda está pendente.
- Fixture de reencriptação foi atualizada para journal v2 com randomId durável; checkpoints legados sem identidade SendMedia continuam bloqueados para retry automático.

### Gates finais executados
- `npm run test:batched`: **PASS**, 338 arquivos de teste em 17/17 lotes; 2.074 testes, 2.071 aprovados, 0 falhas, 3 skips, 0 cancelados/todo.
- `npm run check`: **PASS** (TypeScript main e renderer sem emissão).
- `npm run qa`: **PASS**, protótipos sem erros/alertas e QA acceptance gate 22/22.
- `npm run benchmark:logical-parts`: **PASS**, 5 repetições por configuração. Medianas: concorrência 1 = 21,15 partes/s; 2 = 42,13; 4 = 84,35; 8 = 84,19. Pico ativo 1/2/4/4, respeitando um slot por bot. Fairness: dispersão de primeiro início 30,5 ms para 4 fluxos/2 bots. FLOOD_WAIT: bot em cooldown foi ignorado e o segundo bot recebeu a próxima parte.
- `git diff --check`: **PASS**; somente avisos Git conhecidos de normalização CRLF/LF.
- Compilação também foi executada pelo benchmark e pelo gate QA.

### Limites operacionais explícitos (não mascarados como testes aprovados)
- Não foi executado benchmark contra Telegram real: exige ambiente e contas/bots de teste autorizados, não disponíveis nesta execução. O default permanece 1.
- Cooldown FLOOD_WAIT permanece em memória; após restart, o primeiro RPC pode receber novo FLOOD_WAIT e reconstruir o deadline. A proteção do servidor Telegram continua autoritativa, mas não há cooldown local persistido.
- Telemetria por método/peer ainda não é um agregado dedicado do scheduler; logs atuais distinguem os caminhos de upload e mantêm identidades sensíveis fora de snapshots.
- Coordenação é process-wide no processo Electron principal. Não há lock distribuído/IPC para múltiplos processos independentes que tentem publicar com as mesmas credenciais.
- Resposta tardia de RPC real após cancelamento e ciclo de vida com runtime Telegram real não foram exercitados; testes locais cobrem retenção conservadora de lease, ambiguidade, recuperação, drenagem, cancelamento de waiter e crash/restart do journal.

**Conclusão:** implementação e gates automatizados locais concluídos e aprovados. As limitações acima são dependências de validação/arquitetura externa, não falhas ocultadas. Nenhum commit, PR, merge ou tag foi criado.

## Atualização da execução — 2026-12-31 (correção de RANDOM_ID_DUPLICATE)

### Correção aplicada
- `sendFileWithRandomId` não classifica mais `RANDOM_ID_DUPLICATE` como rejeição RPC definitiva. Esse erro permanece `unknown`/ambíguo, mantém `randomId` e impede reassociação automática do owner/lease.
- Foi adicionado teste de regressão que comprova a transição `sending -> unknown` e a sinalização `isMediaCommitAmbiguous=true` para `RANDOM_ID_DUPLICATE`.
- O teste foi executado primeiro contra a implementação anterior e falhou; após a correção, passou.

### Evidências após a correção
- Testes focados scheduler/BotPool/PUT/checkpoint/SendMedia/arquivo grande: **42/42 PASS**.
- `npm test`: **2.076 testes, 2.073 PASS, 0 FAIL, 3 SKIP**.
- `npm run check`: **PASS**.
- `npm run qa`: **PASS**, 22/22 gates; validação de protótipos com 0 erros e 0 alertas.
- `npm run benchmark:logical-parts`: **PASS**. Medianas: 21,09 / 42,13 / 84,39 / 84,51 partes/s para concorrência configurada 1 / 2 / 4 / 8; pico de bots ativos 1 / 2 / 4 / 4. Fairness: dispersão de primeiro início 31 ms em 4 fluxos/2 bots. FLOOD_WAIT isolado corretamente.
- `git diff --check`: **PASS**.

### Limitações que continuam abertas — não declarar como 100% concluído
- Não foi implementada ainda a reconciliação durável de `UpdateMessageID` via `updates.getDifference` com cursor pts/date/qts persistido; uma publicação `unknown` continua retendo o lease e exigindo resolução conservadora.
- A validação de retomada verifica existência de mensagem com mídia, mas não baixa e verifica hash do conteúdo remoto nem autentica todos os blocos GCM antes de promover a parte.
- Cooldown FLOOD_WAIT não sobrevive a reinício; telemetria dedicada por método/peer permanece limitada.
- A coordenação global é singleton no processo Electron principal; não há lock/IPC distribuído entre processos independentes.
- Não houve teste de carga Telegram real nem prova de resposta RPC tardia real após cancelamento; dependem de contas/bots de teste autorizados.

O QA automatizado local está aprovado. Os itens acima permanecem lacunas explícitas de confiabilidade/reconciliação e validação externa; portanto, o plano amplo de correção definitiva não deve ser marcado como integralmente concluído.
