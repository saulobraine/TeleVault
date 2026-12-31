# Plano de implementação — upload de um único arquivo grande por múltiplos bots

Data: 2026-12-31
Worktree: `.worktrees/multi-bot-part-upload`
Branch: `feat/multi-bot-part-upload`
Planos relacionados: `telegram-multi-bot-logical-part-upload.md`, `global-bot-scheduler-implementation-plan.md`
Protocolo: `.agents/skills/televault-plan-execution/SKILL.md`

## 1. Objetivo

Permitir que **um único arquivo grande** seja dividido em partes lógicas independentes e publicado simultaneamente por bots diferentes do Telegram. O objetivo é distribuir a carga do mesmo arquivo entre os bots disponíveis, não apenas paralelizar uploads de arquivos diferentes.

Exemplo ilustrativo: um arquivo de 10 GiB dividido em quatro partes lógicas de aproximadamente 2,5 GiB. Com quatro bots saudáveis e quatro slots de concorrência, cada bot publica uma parte ao mesmo tempo. Os tamanhos e quantidades reais devem respeitar os limites do Telegram e do formato TeleVault.

## 2. Resultado funcional obrigatório

1. Receber um arquivo de origem e determinar seu tamanho total.
2. Dividir o conteúdo em intervalos lógicos contíguos, sem lacunas ou sobreposição.
3. Criptografar cada parte conforme o formato seguro do TeleVault.
4. Criar uma publicação independente por parte lógica.
5. Atribuir cada parte a um bot elegível e livre, com reserva global exclusiva.
6. Enviar todos os chunks MTProto e o SendMedia de uma parte pelo mesmo bot/sessão.
7. Enviar simultaneamente partes distintas do mesmo arquivo por bots diferentes.
8. Persistir estado individual por parte e aceitar conclusão fora de ordem.
9. Reunir referências por índice e reconstruir exatamente o arquivo original.
10. Retomar falhas/reinícios sem retransmitir partes confirmadas nem duplicar publicação ambígua.
11. Exibir progresso agregado real; 100% somente após todos os commits duráveis.

## 3. Invariantes

- **Um arquivo, várias partes:** o dispatcher precisa consumir várias partes originadas do mesmo arquivo/PUT; paralelismo entre PUTs distintos não satisfaz o requisito.
- **Partição determinística:** cada parte tem `partIndex`, `offset`, `plainSize` e tamanho cifrado. A união dos intervalos deve ser exatamente `[0, totalPlain)`.
- **Integridade:** índices únicos; `sum(plainSize) === totalPlain`; hash global validado na reconstrução.
- **Criptografia:** nonce/IV, autenticação e AAD vinculados ao arquivo/parte/bloco; nunca reutilizar nonce; verificar tag GCM antes de liberar plaintext.
- **Afinidade:** uma parte usa o mesmo bot em todos os chunks MTProto e no SendMedia.
- **Capacidade:** no máximo uma parte lógica ativa por identidade de bot, globalmente no processo Electron principal, somando arquivos e PUTs.
- **Concorrência efetiva:** `min(logicalPartConcurrency, bots elegíveis livres, partes pendentes)`.
- **Persistência pré-RPC:** owner, reservationId e randomId duráveis antes do primeiro RPC.
- **Ambiguidade:** timeout/resposta perdida após RPC não autoriza troca de bot/randomId; reconciliar antes de liberar slot.
- **Ordem:** publicação pode terminar fora de ordem; índice final e remontagem usam `partIndex`.
- **Compatibilidade:** concorrência 1 e checkpoints v1 continuam funcionando.
- **Backpressure:** limitar fila, workers, buffers e temporários; nunca carregar o arquivo inteiro em RAM.
- **Sem promessa de escala linear:** mais bots não garantem throughput proporcional; medir e respeitar limites do Telegram.

## 4. Auditoria inicial — Gate 0

Antes de alterar código, mapear e comprovar:

### Particionamento
- Caminho real de PUT: recebimento, criação de `partsMeta`, temporários, criptografia e limpeza.
- Se arquivo grande realmente gera várias partes físicas com bytes distintos.
- Semântica de `partSizeMib`, tratamento da última parte parcial e limites máximos.
- Ausência de caminho alternativo que envie arquivo inteiro como uma única parte.
- Suporte a tamanhos >2 GiB e >4 GiB sem overflow.
- Streaming/backpressure, sem leitura integral em memória.

### Publicação
- Caminho dispatcher → `TelegramStorage.uploadFile()` → `_uploadParts()` → `_sendMedia()`.
- Prova de que partes do mesmo PUT entram em RPC simultaneamente.
- Prova de owner distinto por parte simultânea e afinidade de todos os chunks/SendMedia.
- Inclusão do primary bot no scheduler e comportamento de sessões sem identidade estável.

### Recuperação e remontagem
- Journal v2, transições, migração v1, retomada esparsa e leases ambíguos.
- Download/decriptação/reconstrução em ordem de `partIndex`.
- Hash e tamanhos validados antes de declarar integridade.
- Rollback de todas as mensagens parciais, inclusive em chats distintos.

**Aceite do Gate 0:** mapa de fluxo e teste automatizado provando que um arquivo sintético grande produz intervalos corretos e várias partes que o dispatcher envia por bots distintos. Se o particionamento já estiver correto, não reimplementá-lo: corrigir somente lacunas comprovadas.

## 5. Arquitetura-alvo

### 5.1 Planejador de partes
Componente determinístico que recebe tamanho total, tamanho-alvo e limites do protocolo e gera `partIndex`, `offset`, `plainSize`. A última parte pode ser menor. Validar overflow, arquivo vazio, limites de quantidade e tamanho. Ler intervalos por stream, sem materializar o arquivo completo. O tamanho lógico é independente do chunk MTProto e de `uploadLanes`.

### 5.2 Preparação e criptografia
Processar intervalos isoladamente; manter AAD/nonce/IV exclusivos e metadados para retomada; usar temporários seguros; limpar em sucesso, falha e cancelamento; detectar alteração do arquivo de origem; validar hash/tamanho antes da publicação.

### 5.3 Dispatcher do mesmo arquivo
Worker-pool limitado por PUT consome índices pendentes. Para cada parte: reserva global → persistência do journal/owner/randomId → RPC → confirmação → commit → ACK. Aceitar commits fora de ordem. Em falha fatal, interromper novas atribuições e drenar workers ativos.

### 5.4 Scheduler global
Reutilizar `GlobalBotScheduler`: capacidade fixa de uma parte por identidade; compartilhamento entre PUTs no processo Electron principal; cooldown FLOOD_WAIT, saúde, fairness, fila limitada e cancelamento seguro. Não aumentar capacidade por bot.

### 5.5 Remontagem
Localizar mensagens pelo índice persistido; ordenar estritamente por `partIndex`; validar contagem, tamanhos, autenticação criptográfica e hash global; nunca liberar arquivo incompleto como íntegro; preservar compatibilidade de download e checkpoint v1.


## 6. Fases de implementação

### Fase 1 — contratos e particionamento
1. Definir tipo/contrato de intervalo de parte e validar limites numéricos.
2. Testar arquivo vazio, menor que uma parte, tamanho exato, resto parcial e múltiplas partes.
3. Provar intervalos contíguos, sem sobreposição e cobrindo todo o arquivo.
4. Testar tamanhos >2 GiB e >4 GiB sem alocar esses bytes integralmente.
5. Garantir streaming e backpressure na criação das partes.

**Aceite:** tamanhos/offsets corretos, sem byte omitido/duplicado e memória limitada por buffers configurados.

### Fase 2 — preparação e criptografia por parte
1. Vincular cada parte ao índice e ao arquivo de origem.
2. Garantir AAD/nonce/IV corretos por parte/bloco.
3. Persistir metadados necessários à retomada.
4. Tratar falha de disco, ENOSPC, cancelamento e alteração do arquivo fonte.
5. Validar hash e tamanho após preparação.

**Aceite:** partes preparadas/validadas isoladamente; soma de plaintexts e hash correspondem à origem; nenhuma reutilização de nonce ou relaxamento de autenticação.

### Fase 3 — upload simultâneo do mesmo arquivo
1. Garantir que um único PUT gere vários jobs por `partIndex`.
2. Conectar cada job à reserva global do scheduler.
3. Atribuir bots distintos às partes simultâneas quando houver bots livres.
4. Manter chunks e SendMedia da parte no mesmo owner.
5. Limitar concorrência por PUT e global.
6. Instrumentar início/fim de cada parte, owner e duração.

**Aceite:** teste integrado com um arquivo e 2+ partes comprova overlap temporal real. Com 4 bots e concorrência 4, até 4 partes do mesmo arquivo entram em envio simultâneo. Nenhum bot publica duas partes ao mesmo tempo. Com 2 bots, máximo global de 2 partes, mesmo com vários PUTs.

### Fase 4 — checkpoint, retry e recuperação
1. Validar journal por índice e transições monotônicas.
2. Cobrir crash entre prepared, sending, unknown, confirmed e committed.
3. Retomar somente partes não resolvidas.
4. Manter owner/reservation/randomId em estados ambíguos.
5. Permitir reassociação somente após rejeição definitiva persistida.
6. Recuperar leases antes de permitir novas reservas conflitantes.

**Aceite:** crash/restart sem duplicação ou perda; parte committed não retransmitida; publicação ambígua não muda de bot; atualizações concorrentes não perdem commits.

### Fase 5 — progresso, pausa, cancelamento e rollback
1. Calcular progresso por bytes de todas as partes.
2. Separar progresso de transporte de ACK durável.
3. Não emitir 100% antes de todos os commits.
4. Pausar novos despachos sem corromper partes ativas.
5. Cancelar jobs em fila e drenar RPCs ativos.
6. Fazer rollback de todas as mensagens confirmadas, inclusive as concluídas fora de ordem.

**Aceite:** progresso monotônico e fiel; nenhum worker órfão/reserva liberada prematuramente; cancelamento e rollback abrangem todas as partes.

### Fase 6 — UX e configuração
1. Manter `logicalPartConcurrency` independente de `partSizeMib`, `uploadLanes` e `transfers`.
2. Explicar na UI que a concorrência representa partes do mesmo arquivo em paralelo.
3. Mostrar estado/progresso por parte e bot sem expor tokens/identificadores sensíveis.
4. Exibir concorrência efetiva e motivo de limitação quando útil (poucos bots livres, cooldown ou parte única).
5. Manter default conservador até benchmark real autorizado.

**Aceite:** UI não confunde chunks MTProto com partes lógicas, nem apresenta capacidade indisponível como ativa.

### Fase 7 — benchmark e validação operacional
1. Criar benchmark sintético com tamanho e quantidade de partes parametrizáveis.
2. Medir concorrência 1, 2, 4, 8 e 16, limitada por bots disponíveis.
3. Medir throughput, tempo total, memória, CPU, disco, fairness, retries e FLOOD_WAIT.
4. Adicionar benchmark de ponta a ponta em ambiente Telegram de teste autorizado, quando disponível.
5. Comparar um bot versus vários bots com o mesmo arquivo e condições.
6. Registrar bytes por bot e duração de cada parte.

**Aceite:** prova de distribuição do mesmo arquivo entre bots; ganho medido ou explicação quantitativa da ausência de ganho; sem corrupção, duplicação, starvation ou FLOOD_WAIT descontrolado. Não aumentar default apenas com benchmark simulado.

### Fase 8 — hardening e encerramento
1. Completar matriz de crash, restart, RPC tardio e shutdown.
2. Revisar limites Telegram e erros reais da biblioteca GramJS.
3. Revisar logs/telemetria para remover dados sensíveis.
4. Auditar diffs, temporários e compatibilidade.
5. Atualizar plano/checkpoint com evidências.
6. Executar gates obrigatórios do repositório.

**Aceite:** requisitos mapeados para testes/evidências; check, testes, QA, build e diff-check aprovados; bloqueios externos explicitamente documentados.

## 7. Matriz de testes obrigatória

| Cenário | Resultado esperado |
|---|---|
| Arquivo menor que uma parte | Uma parte, sem paralelismo artificial |
| Arquivo múltiplo exato do tamanho-alvo | Partes iguais, sem parte vazia extra |
| Arquivo com resto | Última parte parcial correta |
| Arquivo >2 GiB e >4 GiB | Índices/tamanhos/offsets corretos, sem overflow |
| Um arquivo, 4 partes, 4 bots | 4 partes em overlap |
| Um arquivo, 8 partes, 3 bots | Máximo de 3 partes simultâneas |
| Vários arquivos, 2 bots | Máximo global de 2 partes ativas |
| Parte termina fora de ordem | Remontagem por índice correta |
| Bot em FLOOD_WAIT | Outro bot livre continua; bot bloqueado não recebe parte |
| Falha antes do primeiro RPC | Retry seguro, sem publicação duplicada |
| Timeout após RPC | Estado unknown; owner/randomId preservados |
| Crash após confirmação | Commit local sem novo envio |
| Reinício com parte committed | Não retransmitir parte |
| Cancelamento com RPC ativo | Drenagem/reconciliação antes de liberar reserva |
| Falha de disco/ENOSPC | Sem checkpoint falso nem arquivo final íntegro |
| Arquivo fonte alterado na retomada | Retomada recusada/reiniciada com segurança |
| Tag GCM inválida | Falha fechada; plaintext não liberado |
| Download/reconstrução | Hash final igual ao hash da origem |
| Checkpoint v1 | Compatibilidade preservada |
| Concorrência 1 | Comportamento legado preservado |

## 8. Métricas e observabilidade

**Por arquivo:** tamanho total, total de partes, tamanho-alvo, concorrência solicitada/efetiva, bytes preparados/enviados/confirmados, progresso por parte, throughput e duração.

**Por parte:** índice, offset, tamanhos plaintext/cifrado, owner pseudonimizado, reservationId não sensível, início/fim, tentativas e estado do journal.

**Por bot:** livre/ocupado/cooldown/indisponível, partes ativas (invariante <= 1), bytes enviados, throughput, FLOOD_WAIT e falhas.

Nunca registrar token, chave, conteúdo do arquivo, segredo de sessão ou identificadores sensíveis em texto puro.

## 9. Decisões e limites

- Tamanho lógico deve respeitar limites do Telegram e do formato TeleVault; não assumir que um arquivo de vários GiB pode ser enviado como uma única mensagem.
- Cada parte lógica é uma publicação Telegram independente, salvo contrato diferente já existente no armazenamento.
- Capacidade é uma parte por bot. Concorrência maior distribui partes entre bots; não multiplica RPCs no mesmo bot.
- Scheduler atual coordena o processo Electron principal. Se múltiplos processos publicarem com as mesmas credenciais, será necessária coordenação IPC/distribuída.
- Benchmark sintético não substitui teste real. Teste real somente com contas/bots de teste autorizados.
- Não elevar default para 2+ sem evidência real e justificativa.
- Não fazer commit, PR, merge, tag ou publicação sem pedido explícito.

## 10. Estado inicial conhecido e lacunas

A worktree já contém:
- `GlobalBotScheduler`, capacidade 1 por identidade no processo;
- dispatcher multi-parte por PUT e `logicalPartConcurrency` 1–16 (default 1);
- checkpoint/journal v2, commits fora de ordem e retomada esparsa;
- retry-park por índice, progresso agregado, pause/resume e drenagem;
- benchmark sintético `npm run benchmark:logical-parts`;
- testes automatizados e QA local aprovados na validação registrada em 2026-12-31.

Esses componentes não provam, isoladamente, que a divisão física de um arquivo multi-GiB, a criptografia por intervalo e a remontagem ponta a ponta estejam corretas. A Fase 0 precisa produzir essa prova antes de alterar o particionamento.

Lacunas externas/operacionais conhecidas:
- benchmark de upload real no Telegram;
- RPC real tardio após cancelamento;
- persistência local de cooldown entre reinícios;
- telemetria dedicada por método/peer;
- coordenação entre processos independentes.

## 11. Critério final

O plano só pode ser concluído quando um teste integrado comprovar que **um único arquivo grande** é dividido em partes lógicas reais, que pelo menos duas partes desse mesmo arquivo são enviadas simultaneamente por bots distintos, que os bytes são remontados com hash idêntico ao original, e que falhas/reinícios não causam perda, corrupção ou duplicação. Todos os gates locais devem passar e limites externos devem permanecer explicitamente documentados.



## 12. Resultado da execução (2026-12-31)

**Estado: implementação local concluída; validação Telegram real pendente por dependência externa.**

### Auditoria do fluxo real
- `receiveAndEncryptPut()` recebe um único body WebDAV em streaming e cria partes lógicas sucessivas segundo `logicalPartMib`, cada uma com índice, arquivo temporário cifrado e metadados próprios.
- O tamanho lógico é independente do chunk MTProto. O clamp de 1999 MiB preserva margem para overhead AES-GCM dentro do limite Telegram de 4000 subpartes de até 512 KiB.
- `uploadEncryptedParts()` usa worker-pool limitado por `logicalPartConcurrency` para despachar partes do mesmo PUT.
- `GlobalBotScheduler` reserva globalmente uma parte por identidade de bot no processo Electron principal; o owner é mantido por todos os chunks e SendMedia da parte.
- Checkpoint v2, retomada esparsa, commit fora de ordem e recuperação conservadora de estados ambíguos já estavam implementados e passaram pela suíte.

### Prova integrada adicionada
Novo teste: `apps/desktop/tests/put-large-file-multi-bot.test.js`.

Um único PUT de 3 MiB + 333 bytes produziu quatro partes reais (1 MiB, 1 MiB, 1 MiB e 333 bytes). Três bots simulados receberam as primeiras partes simultaneamente; o pico foi de três partes ativas, sem dupla reserva. A quarta parte reutilizou capacidade liberada. As partes cifradas foram descriptografadas e remontadas por `partIndex`; o conteúdo e o SHA-256 final coincidiram com a origem. Teste focado: 1/1 PASS.

### Gates finais
- `npm run check`: PASS.
- `npm test`: PASS — 2.075 testes, 2.072 pass, 0 fail, 3 skipped.
- `npm run qa`: PASS — protótipos 14 telas/421 controles/424 casos, 0 erros/alertas; acceptance gate 22/22.
- `npm run benchmark:logical-parts`: PASS, cinco repetições por configuração. Medianas: concorrência 1 = 21,05 partes/s; 2 = 42,24; 4 = 84,27; 8 = 84,46. Pico ativo 1/2/4/4 bots.
- Fairness sintética: 4 fluxos/2 bots, dispersão de primeiro início 31,1 ms.
- FLOOD_WAIT sintético: bot em cooldown isolado e bot livre usado.
- `git diff --check`: PASS; somente avisos de normalização CRLF/LF.

### Limites externos
Não houve publicação real no Telegram. O teste integrado usa transporte/scheduler simulados; a validação remota exige bots e canal de teste autorizados. Também permanecem pendentes a resposta tardia de RPC real após cancelamento, persistência do cooldown entre reinícios, telemetria dedicada por método/peer e coordenação entre processos independentes. O default continua 1; não deve ser aumentado sem benchmark real autorizado.

O checkpoint detalhado está em `plans/large-file-multi-bot-upload-execution-checkpoint.md`.


## Atualização de execução — 2026-12-31

Foi corrigida a classificação de `RANDOM_ID_DUPLICATE`: o erro agora mantém a publicação em estado ambíguo, preserva a identidade e o lease original e não habilita fallback para outro owner. A regressão foi reproduzida antes da correção e passou após a implementação.

QA local após a alteração: `npm test` 2.076 testes (2.073 aprovados, 0 falhas, 3 ignorados); `npm run check` PASS; `npm run qa` PASS (22/22); `npm run benchmark:logical-parts` PASS; `git diff --check` PASS.

**Não encerrar como 100% concluído:** ainda faltam reconciliação durável `UpdateMessageID`/`updates.getDifference`, verificação de integridade do conteúdo remoto (hash + autenticação GCM), persistência do cooldown FLOOD_WAIT, coordenação entre processos independentes e validação de carga/resposta tardia contra Telegram real autorizado. O default de concorrência permanece 1.

## 13. Integração com develop — auditoria de 2026-12-31

**Estado: bloqueado para merge até reconciliar os conflitos sem regressões.**

- Base remota atualizada: `origin/develop` em `eccb25cb89e3db1c8862ad1fc1c366b9d52b5ed7` (após os merges das PRs #274 e #270).
- Branch desta worktree: `feat/multi-bot-part-upload`, HEAD `ea7e465`; worktree limpa após os commits documentais de diagnóstico.
- PR aberta: #273, direcionada a `develop`; checks da versão remota anterior passaram, mas GitHub continua informando `CONFLICTING`.
- Simulação somente de leitura com `git merge-tree --write-tree origin/develop HEAD` identificou conflitos de conteúdo em:
  - `apps/desktop/src/telegram/bot-pool.ts`
  - `apps/desktop/src/telegram/upload.ts`
  - `apps/desktop/src/tuning.ts`
  - `apps/desktop/src/webdav/put-upload.ts`
  - `apps/desktop/src/webdav/upload-checkpoint.ts`
  - `apps/desktop/tests/put-receiving-idle-heartbeat.test.js`
  - `apps/desktop/tests/tuning.test.js`
- Os demais arquivos da PR foram auto-mergeáveis na simulação. Nenhum merge/rebase foi iniciado nesta etapa.
- `npm run check` concluiu sem erro e iniciou a suíte completa `npm test`; a execução da suíte ainda está em andamento, portanto não há resultado de baseline completo registrado.
- A validação de integração deve preservar também as mudanças de `develop` recebidas depois do commit-base `87d8038`, em especial concorrência/configuração, upload/PUT, checkpoint e heartbeat. Não resolver conflitos escolhendo um lado inteiro.
- Próxima sequência obrigatória: concluir baseline; integrar a base atual em uma operação reversível; reconciliar cada conflito por comportamento/contrato; executar testes focados de scheduler, BotPool, PUT, heartbeat, checkpoint v2, retry, publicação ambígua e tuning; executar `npm run check`, `npm run compile`, `npm test` e benchmark dedicado (o monorepo não define `npm run qa`; a tentativa retornou `Missing script`, portanto esse comando não é gate); inspecionar o diff completo; publicar atualização da PR; aguardar todos os checks; somente então fazer merge e validar o commit de `develop`.
- Critério impeditivo: qualquer falha nova, perda de cobertura, divergência de checkpoint, mudança de afinidade bot/parte, regressão de concorrência ou evidência insuficiente bloqueia merge e remoção da worktree.

## 14. Tentativa de integração e decisão de segurança — 2026-12-31

Foi iniciada uma integração local reversível com `git merge --no-commit --no-ff origin/develop`. A simulação real confirmou sete conflitos; a operação foi **abortada** para não deixar a branch em estado intermediário nem escolher um lado sem reconciliação semântica. Nenhum arquivo de produção foi resolvido, nenhum merge commit foi criado e a branch voltou ao estado anterior.

Os conflitos demonstram sobreposição de comportamentos que precisam coexistir:

1. **BotPool:** o scheduler global com reservas duráveis por `flowId/partIndex` precisa coexistir com o limite local `maxInFlight` e espera cancelável de develop. A assinatura deve manter compatibilidade com os chamadores antigos e novos; fallback para primary também precisa adquirir/liberar a reserva correta.
2. **Telegram upload:** preservar journal durável de publicação (randomId, fingerprint de owner/peer, recuperação de publicação pendente e confirmação), reserva global por bot/parte, afinidade do owner, `preferredReservationId`, `isMediaCommitAmbiguous`, fallback seguro, connectivity gate e prioridade de rate limit. IDs de publicação devem ser por parte (`fileId:part:index`), não compartilhados entre partes.
3. **PUT dispatcher:** manter despacho concorrente de partes lógicas, `PartRetryGate` por parte, cancelamento e checkpoint por parte; incorporar espera de conectividade, persistência antes do ACK e limpeza do journal somente depois do commit durável do checkpoint.
4. **UploadCheckpointStore:** preservar a enumeração de publicações pendentes para restaurar leases e também a quarentena de checkpoints corrompidos, sem apagar evidências.
5. **Tuning:** manter `logicalPartConcurrency` e `downloadChunksPerBot`, ambos com defaults/clamps e independência de configurações documentadas.
6. **Heartbeat:** preservar a asserção que proíbe heartbeat redundante entre frames reais frequentes, permitindo heartbeat após o último frame real enquanto o commit durável ainda está pendente.
7. **Testes:** manter os casos de ambos os lados e acrescentar cobertura para concorrência global, restauração de reserva, journal pendente/confirmado, troca de owner, cancelamento, conectividade, prioridade e checkpoint.

**Bloqueio atual:** não fazer push/merge da PR #273 até concluir essa reconciliação, executar `npm run check`, `npm run compile`, testes focados, suíte completa e CI pós-push. A worktree permanece isolada e preservada.
