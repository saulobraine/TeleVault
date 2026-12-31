# Plano de correção — concorrência global de uploads em pastas locais

**Data:** 31/12/2026
**Status:** Concluído; Pull Request #268 aberta para revisão
**Prioridade:** Crítica
**Escopo:** Sincronização de pastas adicionadas fora do SyncRoot e pastas adicionadas em caminhos personalizados
**Branch de implementação observada anteriormente:** `fix/local-folder-sync-upload-concurrency`

## 1. Objetivo

Eliminar a serialização indevida dos uploads de arquivos nas pastas locais sincronizadas, garantindo que arquivos elegíveis sejam enviados em paralelo até o limite configurado em `transfersSimultaneas`, com um orçamento global compartilhado entre todas as raízes gerenciadas pelo processo.

A correção deve abranger os dois cenários reportados:

1. Pastas locais adicionadas fora do SyncRoot.
2. Pastas adicionadas em caminhos personalizados, inclusive quando existem várias raízes ativas ao mesmo tempo.

O limite deve representar o total de uploads simultâneos do subsistema de pastas locais, e não um limite independente por pasta. Assim, com limite 4 e três raízes ativas, a soma de uploads em voo nunca poderá ultrapassar 4.

## 2. Diagnóstico inicial

### 2.1 Ponto de serialização identificado

No fluxo de sincronização local, `LocalFolderSyncManager._uploadLocalChanges()` percorre os arquivos alterados e aguarda `_uploadOne()` dentro do próprio loop. Esse padrão impede o início do upload seguinte até a conclusão do anterior.

O comportamento atual equivale a:

- localizar um arquivo alterado;
- iniciar upload;
- aguardar sua conclusão;
- atualizar journal/retry;
- só então examinar/iniciar o próximo arquivo.

Isso explica a execução de apenas um upload por vez dentro de uma raiz.

### 2.2 Concorrência entre raízes

O manager inicia sincronizações de raízes distintas de forma independente (`start()`, `addRoot()`, watchers e `syncRoot()`). Se cada raiz ganhar seu próprio pool sem coordenação, a concorrência total poderá multiplicar-se pelo número de raízes e exceder a configuração global.

É obrigatório, portanto, que a aquisição de slots seja compartilhada por toda a instância de `LocalFolderSyncManager`.

### 2.3 Configuração existente

A configuração `transfersSimultaneas` já é normalizada por `clampTransfers()`, com faixa atual de 1 a 100 e valor padrão definido em `src/tuning.ts`. O wiring do Engine deve fornecer esse valor ao manager local, sem criar uma segunda configuração independente nem duplicar regras de clamp.

### 2.4 Arquivos e componentes a confirmar integralmente antes da implementação

- `apps/desktop/src/local-sync/manager.ts` — ciclo de vida das raízes, `syncRoot()`, uploads, retries e journal.
- `apps/desktop/src/local-sync/manager.js` — artefato JavaScript correspondente, caso seja mantido/consumido diretamente pela suíte Node.
- `apps/desktop/src/engine/engine-wiring.ts` e artefato JS correspondente — composição do manager e injeção da configuração.
- `apps/desktop/src/tuning.ts` — clamp e semântica de `transfersSimultaneas`.
- `apps/desktop/src/local-sync/remote-client.ts` — contrato e comportamento de `uploadFile()`.
- `apps/desktop/tests/local-sync.test.js` e testes correlatos — fakes e cobertura atual.
- Fluxos de SyncRoot/CFAPI e caminhos personalizados que possam usar outro dispatcher; confirmar se compartilham o mesmo manager ou se há um segundo gargalo.

Não assumir que a correção no loop local cobre qualquer fluxo de upload que use uma fila independente. A fase de inventário deve provar a ligação dos dois cenários relatados ao caminho corrigido.

## 3. Resultado arquitetural esperado

### 3.1 Orçamento global compartilhado

Implementar ou reutilizar um mecanismo de aquisição de slots de upload pertencente à instância do manager, compartilhado por todas as raízes.

Invariantes:

1. `activeUploads <= clampTransfers(config.transfersSimultaneas)` em todos os momentos.
2. Todas as raízes usam o mesmo orçamento.
3. Uma raiz não pode reservar todos os slots indefinidamente enquanto outras aguardam; a fila deve ser FIFO ou oferecer justiça equivalente.
4. Um slot é liberado em `finally`, tanto em sucesso quanto em falha, exceção ou cancelamento.
5. Alterações dinâmicas do limite devem ser respeitadas sem criar novos slots acima do teto. Se o limite diminuir, operações já em voo podem terminar, mas novas aquisições aguardam até o total ficar abaixo do novo teto.
6. Nenhum worker fica aguardando indefinidamente após erro/cancelamento da sincronização que o originou.
7. O mecanismo não deve manter fila de espera órfã após remoção/pausa de raízes ou encerramento do manager.

### 3.2 Worker pool por raiz

Substituir o loop serial por despacho concorrente limitado. Cada raiz pode ter workers suficientes para alimentar o orçamento global, mas os workers precisam adquirir o slot global antes de chamar `remote.uploadFile()`.

Evitar criar um pool fixo de tamanho máximo por raiz: isso desperdiça workers e pode criar filas internas enormes. Preferir uma fila de tarefas pendentes por sincronização, com workers limitados pelo orçamento atual e pelo número de arquivos elegíveis.

A seleção de arquivos deve ocorrer antes do despacho:

- ignorar retries ainda não elegíveis;
- preservar arquivos sem alteração;
- adicionar apenas arquivos efetivamente alterados à fila;
- manter a associação estável entre chave do journal e arquivo.

### 3.3 Integridade do journal e dos retries

Cada arquivo deve atualizar seu próprio estado somente após o resultado correspondente do upload:

- sucesso: persistir entrada no journal e remover retry;
- arquivo bloqueado: registrar retry/backoff individual sem abortar uploads independentes;
- falha fatal: interromper novos despachos daquela sincronização, aguardar os uploads já iniciados e propagar o primeiro erro;
- não marcar como sincronizado arquivo cujo upload falhou;
- não perder atualizações de journal quando múltiplos workers concluem próximos uns dos outros.

Confirmar se o journal é mutado apenas em memória por um único fluxo de sync por raiz e se `syncRoot()` impede reentrância. Caso haja mutações concorrentes ou salvamento em paralelo, serializar o read-modify-write/persistência sem serializar os uploads de rede.

### 3.4 Pausa, remoção e encerramento

- Pausar uma raiz deve impedir novos despachos para ela.
- Remover uma raiz não deve liberar slots ainda usados por uploads em andamento.
- `stop()` deve aguardar a drenagem dos uploads ativos, respeitando a semântica de encerramento já existente.
- Cancelamento/erro de uma raiz não deve cancelar uploads pertencentes a outras raízes.
- Slots liberados devem acordar o próximo waiter elegível sem starvation.

### 3.5 Limite e escopo

A configuração `transfersSimultaneas` será a fonte de verdade para o subsistema coberto. Não aumentar o valor automaticamente nem contornar limites do Telegram, do servidor WebDAV local, do pool de bots ou de recursos do host.

Distinguir claramente:
- concorrência de arquivos/transferências;
- concorrência de partes/chunks dentro de um upload;
- limites do transporte e do BotPool.

Esta correção trata o primeiro nível. Não alterar paralelismo de partes MTProto ou tuning de chunks sem evidência de que isso é necessário para remover a serialização reportada.

## 4. Fases de execução

### Fase 0 — Baseline e inventário dos fluxos

- [ ] Confirmar branch, HEAD, worktrees e estado da árvore antes de editar.
- [ ] Preservar todas as alterações preexistentes; não fazer checkout/reset/clean em worktrees alheias.
- [ ] Ler integralmente os arquivos listados na seção 2.4 e instruções locais aplicáveis.
- [ ] Executar `npm run check` e `npm test` antes da alteração, registrando falhas preexistentes separadamente.
- [ ] Mapear o caminho completo de uma pasta fora do SyncRoot até `remote.uploadFile()`.
- [ ] Mapear o caminho completo de uma pasta em caminho personalizado até `remote.uploadFile()`.
- [ ] Confirmar se ambos passam pelo mesmo `LocalFolderSyncManager`; caso contrário, identificar o dispatcher adicional e incluí-lo no escopo.
- [ ] Confirmar se o limite `transfersSimultaneas` já é usado em outro scheduler e se há mecanismo global reutilizável.
- [ ] Registrar comportamento atual com teste que demonstre o upload sequencial.

**Aceite:** ambos os fluxos estão ligados a componentes e símbolos concretos; baseline documentado; nenhum arquivo alterado nesta fase.

### Fase 1 — Testes de regressão (TDD — vermelho)

Criar testes com fakes e barreiras controladas, sem rede, Telegram real, disco real ou Electron real.

- [ ] Uma raiz com pelo menos três arquivos alterados: com limite 2, comprovar que dois uploads entram em voo antes de qualquer um terminar.
- [ ] Uma raiz com limite 1: comprovar comportamento sequencial compatível.
- [ ] Duas ou mais raízes sincronizadas simultaneamente: comprovar que o total global nunca ultrapassa o limite.
- [ ] Limite 4 com mais de 4 arquivos distribuídos entre raízes: comprovar que o quarto slot pode ser usado e os demais aguardam.
- [ ] Limite reduzido enquanto existem uploads em voo: não iniciar novas operações acima do teto atualizado.
- [ ] Um upload falha enquanto outros estão em voo: parar novos despachos da raiz, drenar operações já iniciadas e propagar erro.
- [ ] Arquivo bloqueado: registrar retry individual e permitir que outros arquivos prossigam.
- [ ] Garantir que journal só registra sucesso confirmado e que falhas não são marcadas como sincronizadas.
- [ ] Pausa/remoção/stop: validar liberação de slots, drenagem e ausência de waiter órfão.

Executar os testes antes da implementação e verificar que falham pelo motivo correto, sem falhas causadas por import, dependência ausente ou fixture inválida.

**Aceite:** testes reproduzem serialização por raiz e ausência de teto global, com evidência de falha esperada.

### Fase 2 — Implementar o scheduler global

- [ ] Definir interface pequena para obter o limite atual e adquirir/liberar slots.
- [ ] Implementar fila compartilhada FIFO ou política de justiça equivalente.
- [ ] Garantir que a reserva do slot seja atômica no event loop e que waiters sejam acordados corretamente.
- [ ] Tratar alteração dinâmica do limite sem oversubscription.
- [ ] Tratar encerramento e cancelamento de waiters sem liberar slots de uploads ainda ativos.
- [ ] Injetar `getMaxConcurrent` no manager via composição do Engine, usando `clampTransfers(engine.config.transfersSimultaneas)`.
- [ ] Evitar dependência circular entre tuning, manager e Engine.
- [ ] Manter fallback seguro para testes/consumidores que não injetem a configuração, conforme contrato explícito e compatível com a configuração padrão.

**Aceite:** scheduler isolado testável; teto global demonstrado; sem vazamento de slot nem starvation nos testes.

### Fase 3 — Substituir upload serial por despacho concorrente

- [ ] Construir lista de arquivos alterados e elegíveis a retry.
- [ ] Despachar arquivos em workers concorrentes que adquirem o slot global.
- [ ] Manter no máximo o necessário de workers aguardando; não criar uma Promise ilimitada por arquivo sem backpressure.
- [ ] Atualizar journal e retry por arquivo, sem compartilhar variáveis mutáveis de progresso entre workers.
- [ ] Definir política de falha: interromper novos despachos, drenar em voo e propagar erro fatal.
- [ ] Preservar tratamento especial de arquivo bloqueado e backoff.
- [ ] Preservar ordem/semântica das etapas posteriores de mirror (exclusões e downloads) até todos os uploads da raiz concluírem.
- [ ] Verificar reentrância de `syncRoot()` e consistência do estado runtime.

**Aceite:** arquivos de uma raiz são enviados em paralelo; raízes diferentes compartilham o mesmo teto; operações pós-upload só iniciam depois da drenagem.

### Fase 4 — Integrar e cobrir os dois caminhos de uso

- [ ] Validar o fluxo de pastas fora do SyncRoot com teste de integração do manager e remote fake.
- [ ] Validar o fluxo de caminhos personalizados com o mesmo cenário de concorrência.
- [ ] Validar inicialização automática, inclusão de raiz durante execução e watcher/debounce.
- [ ] Validar várias raízes já cadastradas na inicialização.
- [ ] Validar alteração de `transfersSimultaneas` em runtime, se a aplicação permite alterar a opção sem reiniciar.
- [ ] Confirmar que uploads de outros subsistemas não são indevidamente bloqueados nem ultrapassam seus próprios contratos.
- [ ] Atualizar testes/fixtures para refletir a fonte real de configuração, sem enfraquecer asserções.

**Aceite:** os dois cenários reportados têm evidência de concorrência real e compartilham o mesmo orçamento.

### Fase 5 — Validação de integridade e regressões

- [ ] Testar sucesso parcial e falha no meio do lote.
- [ ] Testar retry de arquivos bloqueados em conjunto com uploads saudáveis.
- [ ] Testar journal após concorrência e reinicialização do manager.
- [ ] Testar modo backup: não apagar nem sobrescrever remoto/local indevidamente.
- [ ] Testar modo mirror: exclusões e downloads continuam condicionados à conclusão correta dos uploads.
- [ ] Testar exclusões, caminhos protegidos, symlinks e filtros sem alteração de semântica.
- [ ] Testar stop, pausa, remoção e reativação de raiz.
- [ ] Executar `git diff --check`.
- [ ] Executar `npm run check`, testes focados e `npm test`.
- [ ] Executar `npm run qa` e gates adicionais aplicáveis ao desktop.

**Aceite:** zero regressões de consistência, journal, retries, backup/mirror, cancelamento ou proteção de caminhos.

### Fase 6 — Benchmark e observabilidade

- [ ] Medir tempo total com 1, 2, 4 e limite configurado de transferências.
- [ ] Medir cenários com uma raiz e múltiplas raízes.
- [ ] Verificar que o pico de uploads ativos nunca excede o teto.
- [ ] Verificar ganho de throughput sem saturar CPU, disco, memória, conexões ou serviço remoto.
- [ ] Adicionar logs agregados e sem dados sensíveis para limite, uploads ativos, aguardando slot, duração e falhas.
- [ ] Não registrar tokens, conteúdo, credenciais ou caminhos locais sensíveis.
- [ ] Confirmar que telemetria não altera o caminho crítico nem produz logs excessivos.

**Aceite:** ganho reproduzível e teto observado respeitado; ausência de regressão relevante de recursos/estabilidade.

### Fase 7 — Entrega

- [ ] Revisar diff completo e confirmar que só contém alterações relacionadas.
- [ ] Atualizar este plano com resultados reais, decisões e itens não aplicáveis.
- [ ] Criar commit Conventional Commit em PT-BR, explicando a causa e o impacto.
- [ ] Fazer push da branch dedicada.
- [ ] Abrir PR com título em PT-BR e descrição completa em Markdown (contexto, causa, solução, decisões, testes, impacto, riscos e instruções).
- [ ] Informar URL, branch de origem/destino e checks.
- [ ] Não fazer merge automaticamente.

**Aceite:** correção testada, commit e PR verificáveis, sem misturar mudanças preexistentes.

## 5. Matriz mínima de aceitação

| Cenário | Limite | Resultado obrigatório |
|---|---:|---|
| 1 raiz, 5 arquivos | 1 | Apenas 1 upload ativo |
| 1 raiz, 5 arquivos | 2 | 2 uploads ativos antes de qualquer conclusão |
| 1 raiz, 8 arquivos | 4 | Até 4 uploads ativos |
| 3 raízes, 9 arquivos | 4 | Total agregado máximo 4, nunca 4 por raiz |
| 2 raízes, limite alterado 4 → 2 | 2 após alteração | Não iniciar novas operações enquanto 2 ou mais estiverem ativas |
| 1 upload falha com outros ativos | 3 | Drenar os já iniciados; não despachar novos para a raiz com falha |
| Arquivo bloqueado e arquivos saudáveis | 3 | Retry individual; demais uploads continuam |
| Stop com uploads ativos | qualquer | Aguardar conclusão/liberação sem slot órfão |

## 6. Riscos e mitigação

| Risco | Mitigação obrigatória |
|---|---|
| Concorrência multiplicada pelo número de raízes | Semáforo/dispatcher global na instância do manager |
| Slot vazado em exceção | Liberação em `finally` e teste de falha |
| Journal com lost update | Garantir mutações isoladas; serializar persistência se necessário |
| Retry bloqueado impedir arquivos saudáveis | Retry/backoff individual por arquivo |
| Falha de um arquivo abortar incorretamente outros uploads | Parar novos despachos e drenar operações em voo |
| Pausa/remoção deixar waiter pendurado | Cancelamento/remoção explícita de waiters e teste de ciclo de vida |
| Aumento de carga superar capacidade remota | Respeitar teto configurado e validar com benchmark |
| Apenas um dos caminhos ser corrigido | Testes de integração separados para fora do SyncRoot e caminhos personalizados |
| Alteração em JS/TS divergente | Confirmar pipeline de build e manter artefatos gerados coerentes com a prática do repositório |

## 7. Critérios finais de Definition of Done

- [ ] Ambos os caminhos reportados usam concorrência real.
- [ ] O número total de uploads ativos respeita globalmente `transfersSimultaneas`.
- [ ] O valor 1 preserva o comportamento serial.
- [ ] O valor N permite até N uploads simultâneos quando há trabalho elegível.
- [ ] O limite é compartilhado entre raízes e respeita alterações dinâmicas.
- [ ] Retries, journal, backup, mirror, pausa, cancelamento e encerramento permanecem consistentes.
- [ ] Testes comprovam overlap real com barreiras controladas, não apenas inspeção de código.
- [ ] `npm run check`, `npm test`, `npm run qa` e `git diff --check` aprovados, ou bloqueios documentados com evidência.
- [ ] Benchmark confirma ganho de throughput sem ultrapassar o teto.
- [ ] Commit e PR concluídos conforme as convenções do projeto.

## 8. Registro de execução

### Fase 0 — baseline e inventário (concluída)

- Worktree: `worktrees/local-folder-sync-upload-concurrency`.
- Branch: `fix/local-folder-sync-upload-concurrency`; HEAD inicial: `8a628704`.
- Estado inicial preservado: alterações anteriores em `manager.ts`, `engine-wiring.ts` e `local-sync.test.js`.
- Dependências restauradas com `npm ci --no-audit --no-fund` (648 pacotes).
- Baseline com a tentativa experimental preservada: `npm run check` aprovado; `npm test` aprovado (2.206 testes, 2.200 aprovados, 6 ignorados, 0 falhas).
- Fluxo de inclusão de pasta personalizada: IPC `handleAddLocalRoot` → `engine.localSync.addRoot` → `LocalFolderSyncManager.addRoot` → `syncRoot` → `_runSyncCycle` → `_applySyncDiff` → `_uploadLocalChanges` → `_uploadOne` → `remote.uploadFile`.
- Pastas externas ao SyncRoot são raízes do mesmo `LocalRootStore`; o caminho de sincronização usa a mesma instância de `LocalFolderSyncManager`. Não foi identificado dispatcher de upload alternativo nesse fluxo.
- Teste de regressão executado contra a versão de `manager.ts` do HEAD (temporariamente restaurada e depois reposta): falhou pelo motivo correto, com apenas 1 upload iniciado quando o teste exigia 2; o arquivo de wiring e a implementação experimental foram restaurados e recompilados.
- Observação: o baseline não é uma árvore limpa, pois a worktree já continha a implementação experimental; o teste temporário contra o HEAD confirmou a regressão original.

### Fase 1 — testes de regressão (concluída)

- Foram adicionados testes para limites 1, 2 e 4; orçamento agregado entre raízes; justiça FIFO; aumento dinâmico; falha fatal com drenagem; pausa/stop com cancelamento de espera; e retry de arquivo bloqueado sem bloquear arquivos saudáveis.
- Prova vermelho: contra o código original, o teste de uma raiz iniciou somente 1 upload em vez de 2. Contra a tentativa experimental, os testes de aumento dinâmico, pausa e stop falharam (3 falhas comportamentais específicas).
- Após a implementação experimental existente, os 11 testes focados passaram.
- `npm run check` passou; `npm run qa` passou depois de gerar os artefatos de visual/tokens/paridade ausentes (22/22 critérios).
- A suíte completa registrou 1 falha intermitente fora do escopo (`cfapi-periodic-scan.test.js`); o teste isolado passou na repetição. Reexecutar a suíte completa na validação final.

### Fase 2 — scheduler global (implementada)

- Orçamento global FIFO compartilhado pela instância do manager; a reserva é contabilizada antes de iniciar `remote.uploadFile()`.
- O limite é obtido dinamicamente de `transfersSimultaneas` e normalizado com `clampTransfers()`.
- Waiters carregam `AbortSignal`, são removidos da fila ao cancelar e não liberam slots de operações já em voo.
- Mudanças de configuração notificam o scheduler e os batches ativos; crescimento e redução do limite são cobertos por testes.

### Fase 3 — despacho concorrente (implementada)

- `_uploadLocalChanges()` seleciona apenas arquivos alterados e retries elegíveis, então alimenta workers limitados ao teto atual.
- Falha fatal cancela novos despachos daquele batch, drena uploads já iniciados e propaga o primeiro erro; outras raízes não são canceladas.
- Arquivos bloqueados mantêm retry individual e não interrompem arquivos saudáveis.
- Journal continua sendo atualizado por arquivo após sucesso confirmado e salvo após a drenagem do batch.
- Pausa, stop e remoção cancelam waiters; remoção aguarda uploads ativos antes de apagar o prefixo remoto.
- Logs agregados registram quantidade, despachados, limite, ativos, fila, duração e resultado, sem caminhos ou conteúdo local.

### Fase 4 — integração dos caminhos (implementada)

- `createLocalSyncManager()` injeta `clampTransfers(engine.config.transfersSimultaneas)`.
- `OptionsManager.onTransfersChange` notifica o manager para expandir/reduzir workers em batches ativos.
- Teste de integração cria raízes personalizadas pelo IPC `handleAddLocalRoot` e comprova uploads simultâneos no mesmo manager; as raízes fora do SyncRoot também passam pelo mesmo `LocalRootStore`/manager.

### Fase 5 — integridade e regressões (concluída; gates aprovados)

- Cobertura focada inclui sucesso concorrente, journal, falha com drenagem, retry EBUSY, limite dinâmico, FIFO, pause, stop, remoção e isolamento entre raízes.
- Os testes existentes de backup/mirror e proteção de caminhos permanecem na suíte completa.
- A suíte completa passou na validação final: 2.218 testes, 2.212 aprovados, 6 ignorados, 0 falhas. Uma execução anterior apresentou falha isolada/intermitente em `cfapi-periodic-scan.test.js`; repetição focada passou.

### Fase 6 — benchmark e observabilidade (concluída)

Benchmark sintético determinístico (`npm run bench:local-sync`), com 25 ms por upload, 12 arquivos por raiz:

| Raízes | Arquivos | Limite | Pico ativo | Duração | Speedup |
|---:|---:|---:|---:|---:|---:|
| 1 | 12 | 1 | 1 | 383,0 ms | 1,00x |
| 1 | 12 | 2 | 2 | 190,1 ms | 2,01x |
| 1 | 12 | 4 | 4 | 94,4 ms | 4,06x |
| 3 | 36 | 1 | 1 | 1.148,6 ms | 1,00x |
| 3 | 36 | 2 | 2 | 570,2 ms | 2,01x |
| 3 | 36 | 4 | 4 | 284,7 ms | 4,03x |

O pico nunca excedeu o limite global e o throughput ficou próximo do ganho linear esperado. O benchmark usa fakes e mede concorrência do subsistema de arquivos, não transporte/chunks MTProto.

### Fase 7 — entrega (concluída)

- Branch publicada: `fix/local-folder-sync-upload-concurrency`.
- Base da PR: `feat/local-folder-drive-sync` (HEAD de origem `8a628704`).
- Pull Request: https://github.com/saulobraine/TeleVault/pull/268.
- Cinco commits de fase foram publicados; o commit final de documentação registra esta entrega.
- Nenhum merge foi executado automaticamente.

## 9. Registro de execução

| Item | Estado |
|---|---|
| Ponto de serialização em `_uploadLocalChanges()` | Corrigido e coberto por regressão |
| Necessidade de orçamento global entre raízes | Implementada com fila FIFO |
| Fonte de configuração `transfersSimultaneas` | Injetada e normalizada com `clampTransfers()` |
| Ligação exata de ambos os fluxos reportados | Confirmada: ambos usam `LocalFolderSyncManager` |
| Testes de regressão | 14 testes focados; cenários de limite, falha, IPC e ciclo de vida cobertos |
| Scheduler global | Implementado; cancelamento e justiça cobertos |
| Integração dos dois caminhos | Coberta por teste IPC e manager |
| Validação completa | `npm run check`, `npm test`, `npm run qa` (22/22) e `git diff --check` aprovados |
| Commit/PR | Branch publicada e PR #268 aberta; merge não realizado |

**Nota de segurança operacional:** alterações anteriores da worktree foram preservadas e revisadas; nenhum arquivo da árvore principal ou de outras worktrees foi modificado.

## 10. Consolidação direta em develop — 2026-12-31

**Estado atual: base atual de develop integrada localmente; nenhum conflito de código. Houve somente conflito documental add/add, resolvido preservando a versão mais completa do plano da branch.**

- `origin/develop`: `eccb25cb89e3db1c8862ad1fc1c366b9d52b5ed7` (após PRs #274 e #270).
- Branch: `fix/local-folder-sync-upload-concurrency`, HEAD `22268f3`; worktree limpa.
- A branch contém 7 commits exclusivos em relação a `develop`; diff: 6 arquivos, 1.290 inserções e 19 remoções.
- A PR #268 foi mergeada na branch-pai `feat/local-folder-drive-sync`; a PR #269 também integrou a variante de sincronização local em `develop`. A comparação atual `git diff origin/develop...HEAD` mostra **somente este plano** (18 linhas adicionadas) e nenhuma diferença em `apps/desktop`; portanto, o código funcional desta worktree já está presente em `develop`. Não abrir uma PR de código duplicada; abrir uma PR documental para preservar o plano no repositório.
- `git merge-tree --write-tree origin/develop HEAD`: árvore calculada sem conflitos de código.
- Merge local real com `origin/develop`: sem conflitos em código; houve apenas conflito add/add no plano, resolvido mantendo a versão da branch, que continha o plano-base e a atualização de integração.
- `npm run check`: PASS após o merge.
- `npm run compile`: PASS após o merge.
- `apps/desktop/tests/local-sync.test.js`: **39/39 PASS** após o merge.
- Benchmark pós-merge `npx tsx scripts/bench-local-sync-concurrency.ts`: PASS; pico nunca excedeu o teto. Resultados: 1 raiz/12 arquivos — limite 1: 372,3 ms; 2: 185,7 ms (2,00x); 4: 93,0 ms (4,00x). 3 raízes/36 arquivos — limite 1: 1.116 ms; 2: 557,2 ms (2,00x); 4: 285,3 ms (3,91x).
- QA da aplicação executado pelo workspace: `npm --workspace=apps/desktop run qa`: **21/21 PASS**, 0 falhas; 17/17 capturas visíveis, 0 erros de console/renderer e 252/252 tokens conformes.
- A suíte completa pós-merge será validada pelo CI da nova PR antes de qualquer merge em `develop`.
- Próximas etapas: integrar `origin/develop` de forma reversível; executar `npm run check`, `npm run compile`, suíte completa e benchmark; revisar diffs; criar PR diretamente para `develop`; aguardar CI verde; mergear; validar os fluxos de sincronização local em `develop`; remover a worktree somente quando estiver limpa e todo o conteúdo estiver integrado.
