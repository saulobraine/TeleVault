# Plano: downloads multibot por chunks MTProto

**Status:** implementacao concluida em codigo; QA automatizada aprovada. Validacao Telegram real pendente.
**Escopo:** motor de leitura MTProto, distribuiÃ§Ã£o de chunks entre bots e integraÃ§Ã£o com o download WebDAV jÃ¡ consolidado.
**Base de referÃªncia:** branch `fix/download-transfer-ui` (commit `4ac0192`).
**Arquitetura relacionada:** implementaÃ§Ã£o de upload multibot em `.worktrees/multi-bot-part-upload` (branch `feat/multi-bot-part-upload`), ainda com alteraÃ§Ãµes nÃ£o commitadas na inspeÃ§Ã£o inicial de 31/12/2026.
**Regra de isolamento:** nÃ£o modificar nem incorporar automaticamente alteraÃ§Ãµes nÃ£o commitadas de outras worktrees. A integraÃ§Ã£o com o scheduler de upload deverÃ¡ ocorrer somente apÃ³s revisÃ£o dos commits/contratos que forem efetivamente integrados.

## 1. Objetivo

Implementar downloads multibot reais no TeleVault: um mesmo arquivo lÃ³gico deve poder ter seus chunks MTProto baixados simultaneamente por diferentes bots elegÃ­veis, aproveitando a banda e a capacidade de mais de uma sessÃ£o Telegram.

O download deve continuar aparecendo como **um Ãºnico item por arquivo** na interface, com progresso consolidado, sem duplicaÃ§Ã£o de bytes, sem corrupÃ§Ã£o, sem perda de chunks e sem declarar conclusÃ£o antes da validaÃ§Ã£o e gravaÃ§Ã£o de todos os dados.

A implementaÃ§Ã£o deve preservar o comportamento atual quando sÃ³ existir uma conta/bot elegÃ­vel ou quando a concorrÃªncia estiver configurada como 1.

## 2. DiagnÃ³stico confirmado

### 2.1 Caminho atual de leitura

- `apps/desktop/src/webdav/download.ts` atende GET/Range e consome `storage.readRange()`.
- `apps/desktop/src/telegram/reader.ts` implementa `readPlainRange()` e `readEncryptedRange()`, ambos usando `storage._trecho()` para obter chunks.
- `_trecho()` consulta cache de previews/read-ahead e, em cache miss, chama `_getChunk()`.
- `_getChunk()` atualmente usa `this.client` (conta principal) para obter mensagem, resolver sender, executar `Api.upload.GetFile` e tratar CDN.
- `_downloadLimiterFor()` mantÃ©m um limitador global por instÃ¢ncia de `TelegramStorage`, com concorrÃªncia baseada em `readParallelism` e bucket de banda compartilhado.
- O caminho atual jÃ¡ trata FILE_REFERENCE, migraÃ§Ã£o de DC, FLOOD_WAIT, CDN, descriptografia CDN, retry e fallback sem CDN.
- O `BotPool` existente foi construÃ­do principalmente para upload e seleÃ§Ã£o/lease de owners de publicaÃ§Ã£o. NÃ£o se deve assumir que seu contrato atual atende a leituras concorrentes de chunks.
- A UI jÃ¡ possui agregaÃ§Ã£o de requisiÃ§Ãµes Range por arquivo na worktree de referÃªncia; o multibot nÃ£o deve criar trackers por bot ou por chunk.

### 2.2 Arquitetura multibot existente a avaliar

HÃ¡ uma implementaÃ§Ã£o de upload multibot em outra worktree, incluindo `BotPool` e `GlobalBotScheduler`. A inspeÃ§Ã£o identificou um scheduler global de capacidade Ãºnica por identidade de bot, pensado para reservar um bot por publicaÃ§Ã£o lÃ³gica de upload.

Esse contrato **nÃ£o pode ser reutilizado cegamente para downloads**: downloads podem precisar de vÃ¡rias requisiÃ§Ãµes de chunk simultÃ¢neas por bot, enquanto uploads exigem afinidade de uma parte lÃ³gica a um owner e reserva exclusiva. A implementaÃ§Ã£o deverÃ¡ definir explicitamente se haverÃ¡ capacidade por bot, leases por chunk ou um coordenador separado, sem quebrar o isolamento do upload.

## 3. Invariantes obrigatÃ³rios

1. **DistribuiÃ§Ã£o real:** chunks diferentes do mesmo arquivo podem ser solicitados por sessÃµes/bots diferentes e em paralelo.
2. **Afinidade por requisiÃ§Ã£o:** cada RPC GetFile e seus retries relacionados permanecem associados a uma sessÃ£o/identidade definida para aquela tentativa; nÃ£o trocar a sessÃ£o no meio de uma operaÃ§Ã£o ambÃ­gua.
3. **Identidade de arquivo:** todos os bots devem obter uma localizaÃ§Ã£o Telegram vÃ¡lida para o mesmo documento/foto e para o mesmo conteÃºdo lÃ³gico.
4. **Acesso:** somente bots autenticados, habilitados, saudÃ¡veis e com acesso efetivo Ã  mensagem/canal podem receber chunks.
5. **Metadados e fileReference:** nÃ£o presumir que `fileReference`, `accessHash` ou localizaÃ§Ã£o obtidos pela conta principal sejam aceitos por todas as contas. Validar isso experimentalmente; preferir resolver/atualizar a mensagem com a prÃ³pria sessÃ£o que farÃ¡ o GetFile quando necessÃ¡rio.
6. **Integridade:** cada chunk deve ser validado quanto ao offset/tamanho esperado antes de ser entregue ao consumidor; a ordenaÃ§Ã£o final deve ser por offset, nunca pela ordem de conclusÃ£o das RPCs.
7. **Sem dupla contagem:** progresso considera bytes Ãºnicos efetivamente entregues ao stream/arquivo; retry nÃ£o incrementa progresso duas vezes.
8. **Criptografia:** chunks cifrados continuam sendo montados e decifrados com os mesmos offsets, limites de bloco e contexto criptogrÃ¡fico atuais.
9. **CDN:** redirecionamento, chave/IV, offsets CTR, GetCdnFile e fallback sem CDN devem funcionar por bot sem reutilizar incorretamente sender ou estado de outra sessÃ£o.
10. **Limites globais:** respeitar concorrÃªncia global de chunks, capacidade por bot, orÃ§amento de banda e limite de transferÃªncias simultÃ¢neas.
11. **FLOOD_WAIT isolado:** cooldown deve afetar o bot que recebeu o flood; chunks novos devem poder usar outro bot saudÃ¡vel e elegÃ­vel.
12. **Cancelamento/pausa:** cancelar ou pausar uma transferÃªncia deve parar novos despachos e drenar/abortar as RPCs em andamento com liberaÃ§Ã£o correta dos leases.
13. **Fallback seguro:** se nÃ£o houver bot auxiliar elegÃ­vel, usar a conta principal conforme polÃ­tica explÃ­cita; nÃ£o bloquear indefinidamente esperando bot indisponÃ­vel.
14. **Compatibilidade:** com um bot ou concorrÃªncia 1, preservar resultado, ordenaÃ§Ã£o, cache, retries e semÃ¢ntica atuais.
15. **Telemetria Ãºnica:** um tracker por arquivo lÃ³gico, sem trackers expostos por bot, chunk ou requisiÃ§Ã£o Range.
16. **Sem regressÃ£o de uploads:** mudanÃ§as em BotPool/scheduler devem manter invariantes de upload e seus testes existentes.

## 4. Fase 0 â€” InventÃ¡rio e prova de viabilidade MTProto

### Atividades

- Mapear a criaÃ§Ã£o e o ciclo de vida de `BotSessionManager`, `BotPool`, clients e pools de sender; identificar como recuperar o client de cada bot para leitura.
- Verificar como os bots sÃ£o adicionados aos canais de armazenamento e como a aplicaÃ§Ã£o detecta permissÃµes/acesso.
- Construir teste de viabilidade com pelo menos duas sessÃµes de bot e uma mensagem de arquivo real de teste:
  - obter a mensagem/metadados com a conta principal e com cada bot;
  - comparar a validade de `InputDocumentFileLocation`/ `InputPhotoFileLocation` entre sessÃµes;
  - executar GetFile em offsets distintos usando bots diferentes;
  - validar respostas diretas e CDN;
  - testar FILE_REFERENCE expirado e refresh por sessÃ£o;
  - confirmar limites e erros para bot sem acesso ao canal.
- Determinar se cada bot precisa buscar sua prÃ³pria mensagem e construir sua prÃ³pria localizaÃ§Ã£o.
- Medir latÃªncia/throughput com 1, 2 e 3 bots, sem alterar o fluxo de produÃ§Ã£o.
- Definir tratamento para mÃ­dia antiga, referÃªncia expirada e DC migration.

### Aceite

- EvidÃªncia reproduzÃ­vel de que dois bots conseguem obter chunks diferentes do mesmo arquivo, ou identificaÃ§Ã£o objetiva da limitaÃ§Ã£o de Telegram/GramJS que impeÃ§a isso.
- Contrato explÃ­cito de metadados por sessÃ£o, elegibilidade, CDN e fallback.
- Nenhuma mudanÃ§a funcional no caminho de produÃ§Ã£o nesta fase.

## 5. Fase 1 â€” Arquitetura de leases e scheduler de download

### Atividades

- Definir contrato prÃ³prio de lease para leitura, contendo identidade do bot, client, pool/sender, DC, capacidade e liberaÃ§Ã£o idempotente.
- Avaliar integraÃ§Ã£o com `GlobalBotScheduler` sem compartilhar cegamente a reserva exclusiva de upload. OpÃ§Ãµes a avaliar:
  - estender scheduler para capacidades/slots por identidade e tipo de operaÃ§Ã£o;
  - criar coordenador de leitura separado que compartilhe somente registro de identidade/saÃºde/cooldown;
  - manter leases de upload exclusivos e capacidade de leitura configurÃ¡vel independente.
- Preferir uma abstraÃ§Ã£o que evite duplicar gestÃ£o de sessÃ£o e saÃºde dos bots, mas mantenha polÃ­ticas de concorrÃªncia distintas.
- Implementar seleÃ§Ã£o fair/least-busy entre bots elegÃ­veis, com round-robin para desempate.
- Definir participaÃ§Ã£o da conta principal e fallback: preservar compatibilidade atual e evitar que a conta principal seja excluÃ­da sem motivo.
- Isolar FLOOD_WAIT por bot e permitir que novos chunks migrem para outro bot; manter a tentativa corrente presa ao lease atÃ© settlement.
- Definir limites:
  - concorrÃªncia total de chunks de download;
  - slots mÃ¡ximos por bot;
  - concorrÃªncia por arquivo;
  - limite agregado de banda;
  - mÃ¡ximo de fila e polÃ­tica de backpressure.
- Adicionar cancelamento de espera na fila e shutdown limpo.

### Aceite

- Testes unitÃ¡rios provam limites globais e por bot, distribuiÃ§Ã£o justa, cooldown isolado, cancelamento e ausÃªncia de leases Ã³rfÃ£os.
- Scheduler de upload continua com semÃ¢ntica de capacidade exclusiva por publicaÃ§Ã£o.

## 6. Fase 2 â€” Transporte GetFile multibot

### Atividades

- Refatorar `_getChunk()` para receber/resolver explicitamente o lease/owner de leitura em vez de acessar implicitamente `this.client`.
- Implementar resoluÃ§Ã£o de mensagem e localizaÃ§Ã£o por sessÃ£o, com cache de metadados segregado por identidade de bot quando a API exigir.
- Garantir que `getMessages`, `getSender` e `invokeWithSender` sejam executados no client correto.
- Manter estado de retry por tentativa/lease: `refRefresh`, DC migration, FLOOD_WAIT e recuperaÃ§Ã£o de sender.
- Tratar erros de autenticaÃ§Ã£o, bot removido do canal, sessÃ£o invÃ¡lida, canal privado, referÃªncia expirada e migraÃ§Ã£o de DC como condiÃ§Ãµes de elegibilidade/recuperaÃ§Ã£o.
- Isolar pools de conexÃ£o e senders entre bots; nunca passar sender de um client para outro.
- Adaptar caminho CDN:
  - obter sender CDN com o client/lease correto;
  - manter chave/IV e offset CTR da resposta de redirect;
  - atribuir o consumo de banda ao mesmo limite global;
  - fazer fallback para GetFile sem CDN na sessÃ£o apropriada.
- Preservar o caminho single-account atual como fallback e referÃªncia de equivalÃªncia.
- Evitar que prewarm/read-ahead contorne scheduler, limites ou cancelamento.

### Aceite

- Testes de transporte demonstram chamadas reais/mocks com clients distintos para offsets diferentes.
- Nenhum estado de sessÃ£o, sender, fileReference ou DC Ã© compartilhado indevidamente.
- CDN, fallback, FILE_REFERENCE, DC migration, FLOOD_WAIT e retries permanecem cobertos.

## 7. Fase 3 â€” Dispatcher de chunks e integraÃ§Ã£o com reader

### Atividades

- Introduzir dispatcher limitado de chunks para ranges plaintext e encrypted.
- Reservar offset antes de iniciar worker; manter no mÃ¡ximo o orÃ§amento configurado em voo.
- Permitir que chunks de um mesmo arquivo sejam baixados por bots distintos e concluÃ­dos fora de ordem.
- Entregar os buffers ao consumidor estritamente em ordem de offset.
- Manter paralelismo adaptativo de leitura, mas aplicar um orÃ§amento global real entre arquivos, Range requests e prewarm.
- Evitar duplicaÃ§Ã£o de downloads para o mesmo offset quando houver requisiÃ§Ãµes Range sobrepostas ou cache miss concorrente; avaliar single-flight de chunk.
- Definir deduplicaÃ§Ã£o e cache key sem misturar identidade de sessÃ£o quando os metadados/fileReference forem especÃ­ficos.
- Integrar com `readPlainRange()`, `readEncryptedRange()` e `_trecho()` sem alterar a semÃ¢ntica dos offsets.
- Garantir que o cancelamento de um consumidor nÃ£o mate uma operaÃ§Ã£o compartilhada que ainda tenha outros consumidores.
- Preservar a regra de pausa/resume da transferÃªncia WebDAV.

### Aceite

- Um arquivo com N chunks usa pelo menos dois bots simultaneamente quando elegÃ­vel e configurado.
- Chunks fora de ordem sÃ£o entregues em ordem, sem bytes ausentes ou duplicados.
- ConcorrÃªncia global nÃ£o excede o limite sob mÃºltiplos arquivos e mÃºltiplas requisiÃ§Ãµes Range.

## 8. Fase 4 â€” Progresso, telemetria e controles WebDAV

### Atividades

- Manter o tracker consolidado por arquivo implementado em `download-transfer.ts`.
- Atualizar progresso com bytes Ãºnicos jÃ¡ entregues ao stream, nÃ£o com bytes apenas solicitados ou ainda pendentes.
- Expor mÃ©tricas internas de diagnÃ³stico por bot/chunk sem criar itens de UI separados:
  - bot escolhido;
  - chunks em voo/concluÃ­dos;
  - retries e FLOOD_WAIT;
  - throughput e latÃªncia;
  - cache hit/miss e CDN/direct.
- Garantir que pausa bloqueie novos chunks e pause a entrega ordenada; retomar deve continuar sem duplicar progresso.
- Garantir que cancelamento/fechamento do socket propague AbortSignal ao dispatcher e libere leases apÃ³s settlement.
- Preservar a conclusÃ£o Ãºnica somente apÃ³s todos os bytes do Range/arquivo lÃ³gico exigido estarem entregues.

### Aceite

- A interface exibe um item por arquivo, com progresso monotÃ´nico e coerente.
- MÃ©tricas confirmam distribuiÃ§Ã£o entre bots, sem expor chunks como transferÃªncias individuais.
- Nenhum lease permanece ativo apÃ³s conclusÃ£o/cancelamento/falha.

## 9. Fase 5 â€” ConfiguraÃ§Ã£o e ativaÃ§Ã£o gradual

### Atividades

- Definir tuning separado para:
  - `downloadChunkConcurrency` global;
  - `downloadChunksPerBot`;
  - polÃ­tica/limite de bots elegÃ­veis;
  - eventual limite por arquivo, se necessÃ¡rio.
- Reutilizar `readParallelism` somente se sua semÃ¢ntica permanecer inequÃ­voca; caso contrÃ¡rio migrar/alias com compatibilidade de configuraÃ§Ã£o.
- Clamp e validar valores; nÃ£o permitir que `transfers Ã— readParallelism Ã— bots` multiplique a concorrÃªncia sem orÃ§amento global.
- Persistir tuning, defaults, migraÃ§Ã£o e UI de forma coerente com opÃ§Ãµes existentes.
- ComeÃ§ar com concorrÃªncia conservadora e fallback para 1; sÃ³ habilitar multibot automaticamente apÃ³s prova de viabilidade e benchmark.
- Documentar requisitos de acesso dos bots aos canais.

### Aceite

- ConfiguraÃ§Ãµes antigas continuam vÃ¡lidas.
- UsuÃ¡rio com um Ãºnico bot mantÃ©m comportamento compatÃ­vel.
- ConfiguraÃ§Ã£o multibot tem limite previsÃ­vel e observÃ¡vel.

## 10. Fase 6 â€” QA, resiliÃªncia e benchmark

### Matriz mÃ­nima

| CenÃ¡rio | Resultado esperado |
|---|---|
| 1 bot, concorrÃªncia 1 | EquivalÃªncia com leitura atual |
| 2 bots, 2 chunks | Chunks simultÃ¢neos em clients distintos |
| 3 bots, N chunks | DistribuiÃ§Ã£o sem exceder slots |
| 2 arquivos simultÃ¢neos | OrÃ§amento global respeitado |
| Ranges sobrepostos | Sem dupla contagem; single-flight quando aplicÃ¡vel |
| Chunks terminam fora de ordem | Entrega por offset correto |
| Bot sem acesso ao canal | ExcluÃ­do/isolado; outro bot continua |
| FILE_REFERENCE expirado | Refresh seguro na sessÃ£o correta |
| DC migration | Sender/DC resolvido no client correto |
| FLOOD_WAIT em Bot A | Bot B continua atendendo novos chunks |
| Sender desconectado | RecuperaÃ§Ã£o sem lease Ã³rfÃ£o |
| CDN redirect | Bytes descriptografados corretamente |
| CDN indisponÃ­vel | Fallback direto correto |
| Arquivo cifrado | Blocos e offsets plaintext/ciphertext corretos |
| Pause/resume | Sem avanÃ§o indevido nem deadlock |
| Cancelamento/socket close | Workers cancelados/drenados e leases liberados |
| Falha em um chunk | Retry/fallback sem corromper sequÃªncia |
| Cache/prewarm | NÃ£o viola orÃ§amento global nem afinidade |
| BotPool upload | RegressÃµes de upload inexistentes |
| Shutdown | Fila rejeitada/drenada sem timers ou leases pendentes |

### Gates obrigatÃ³rios

- `npm run check`
- `npm test`
- `npm run qa`
- testes direcionados de reader, CDN, bot-pool, scheduler, ranges, crypto, cache e WebDAV;
- benchmark comparativo com 1, 2 e 3+ bots, incluindo throughput, latÃªncia, FLOOD_WAIT, CPU, memÃ³ria e bytes retransmitidos;
- revisÃ£o de diff e `git diff --check`.

### Aceite

Todos os gates passam; nenhum teste ignorado inesperadamente; ganho de throughput demonstrado em cenÃ¡rio de rede apropriado; sem regressÃ£o de integridade, criptografia, upload ou estabilidade.

## 11. Riscos e decisÃµes em aberto

1. **Acesso de bots aos canais:** bots auxiliares podem nÃ£o ter acesso a mensagens antigas ou canais privados. A viabilidade deve ser comprovada antes da arquitetura final.
2. **Validade de fileReference:** referÃªncias podem ser especÃ­ficas/renovÃ¡veis por sessÃ£o; nÃ£o compartilhar sem evidÃªncia.
3. **Capacidade por bot:** scheduler de upload reserva um bot por publicaÃ§Ã£o; download pode exigir slots mÃºltiplos. Separar polÃ­ticas.
4. **GramJS sender/MTProto:** clients e senders devem permanecer isolados por sessÃ£o e DC.
5. **CDN:** redirecionamentos e tokens podem exigir tratamento especÃ­fico por client; nÃ£o assumir equivalÃªncia entre contas.
6. **FLOOD_WAIT e fairness:** um bot limitado nÃ£o pode bloquear os demais nem gerar retry storm.
7. **Cache/read-ahead:** cache compartilhado pode esconder a distribuiÃ§Ã£o real ou produzir corrida; medir e testar single-flight.
8. **Criptografia:** paralelismo nÃ£o pode mudar mapeamento de ranges, ordem de blocos ou contexto.
9. **Sobrecarga:** multiplicar paralelismo por bots, arquivos e ranges sem orÃ§amento global pode saturar CPU, rede ou Telegram.
10. **Compatibilidade:** preservar o caminho atual quando multibot nÃ£o for elegÃ­vel.

DecisÃµes devem ser fechadas na Fase 0 com evidÃªncia, nÃ£o por suposiÃ§Ã£o.

## 12. CritÃ©rios finais de conclusÃ£o

A funcionalidade sÃ³ serÃ¡ considerada concluÃ­da quando:

- o mesmo arquivo puder baixar chunks simultaneamente por pelo menos dois bots distintos;
- o uso de cada bot for comprovado por testes/telemetria;
- a ordem dos bytes e a integridade do arquivo forem preservadas;
- os limites globais e por bot forem respeitados em mÃºltiplos arquivos e ranges;
- CDN, retries, FILE_REFERENCE, DC migration, FLOOD_WAIT, cancelamento, pausa, cache e criptografia estiverem cobertos;
- a interface continuar mostrando um Ãºnico download consolidado por arquivo;
- a conta principal/um bot continuar funcionando sem regressÃ£o;
- uploads multibot e demais fluxos nÃ£o sofrerem regressÃ£o;
- `npm run check`, `npm test` e `npm run qa` passarem;
- benchmark comprovar benefÃ­cio real e ausÃªncia de amplificaÃ§Ã£o descontrolada de trÃ¡fego.

## 13. Fora de escopo

- Alterar o protocolo de upload, identidade de publicaÃ§Ã£o ou checkpoint de upload, exceto ajustes estritamente necessÃ¡rios e compatÃ­veis para compartilhar infraestrutura de scheduler.
- Alterar criptografia/formato dos arquivos.
- Alterar semÃ¢ntica de indexaÃ§Ã£o ou publicaÃ§Ã£o no Telegram.
- Reescrever o sistema de cache sem evidÃªncia de necessidade.
- Exibir cada chunk/bot como transferÃªncia independente na interface.

## 14. Registro da implementação — 31/12/2026

### Implementado

- O adaptador de sessão de bot agora expõe `getMessages` e `invokeWithSender`, permitindo resolver metadados e executar GetFile/CDN pela sessão que recebeu o lease.
- `_getChunk()` passou a reservar o slot do limitador global antes de adquirir o bot. Cada chunk seleciona um owner independente por least-busy/round-robin e executa a leitura integral (metadados, GetFile e CDN) na sessão desse owner.
- Para canais, a mensagem e o `fileReference` são obtidos pela própria sessão do bot. O caminho de download exige peer resolvido com identidade do bot; não reutiliza silenciosamente o accessHash da conta principal. A API de resolução mantém o fallback anterior para consumidores de upload.
- Bots sem acesso ao canal ou com sessão inválida são desabilitados para a rotação de leitura; a conta principal permanece como fallback.
- FLOOD_WAIT de bot aplica cooldown ao owner correspondente e o chunk pode ser retomado por outro owner. Falhas transitórias de transporte tentam recuperar a sessão do bot.
- CDN, descriptografia AES-CTR e fallback GetFile sem CDN agora usam o client do owner do chunk.
- `BotPool.acquireEntry()` aceita limite de in-flight por owner e aguarda slot disponível, mantendo a semântica anterior quando o limite não é informado. A aquisição respeita a capacidade também no fallback para a conta principal.
- O limitador global de downloads cobre metadados + GetFile + CDN, evitando que filas de arquivos adquiram leases antecipadamente e excedam o orçamento de leitura.
- `ChunkRateLimiter` aceita alteração dinâmica de concorrência sem interromper chunks ativos; o engine propaga `readParallelism` e mantém o limite agregado de banda.
- Novo tuning `downloadChunksPerBot` (padrão 2, faixa 1–16), persistido junto aos demais tunings e exposto na seção Leitura das opções. O paralelismo global continua limitado por `readParallelism`.
- A interface e o tracker WebDAV continuam consolidados por arquivo; não foi introduzido tracker por bot ou chunk.

### Testes adicionados

- `download-multibot.test.js`: distribuição de chunks de um mesmo arquivo entre sessões distintas; integração por `readRange()` com ordem dos buffers; fallback quando bot não tem acesso; isolamento de FLOOD_WAIT; capacidade máxima por bot.
- `chunk-rate-limiter-cancel.test.js`: atualização dinâmica do orçamento global sem interromper operações em andamento.
- `options-view-tuning.test.js`: espelho do novo tuning, default e faixa HTML.

### Validação executada nesta etapa

- `npm run check`: aprovado.
- `npm run compile`: aprovado.
- Testes direcionados de downloads multibot, BotSessionManager/BotPool, tuning e ChunkRateLimiter: 31 aprovados, 0 falhas.

### Limitação de validação externa

A prova de distribuição entre sessões foi executada com clients MTProto simulados, incluindo sessões independentes, peer próprio, GetFile concorrente e erros de acesso/FLOOD_WAIT. Não foi executado teste com bots reais e canal de produção nesta sessão; essa validação depende de tokens e de bots efetivamente administradores do canal de armazenamento. A implementação falha de forma conservadora para bot sem acesso e mantém fallback pela conta principal.

A validação completa da suíte e QA do repositório ainda deve ser registrada antes do encerramento.
## 15. Validacao final - 31/12/2026

- npm run check: PASS.
- npm run compile: PASS.
- npm run qa: PASS, 22/22 criterios; 424 casos de prototipos, 0 erros e 0 alertas; 17/17 capturas; 38/38 regioes; 252/252 tokens.
- npm test: PASS, 2061 aprovados, 0 falhas, 3 ignorados (2064 no total).
- Testes direcionados: distribuicao concorrente por sessoes diferentes; readRange com ordem dos bytes; CDN usando a sessao proprietaria; single-flight de chunks sobrepostos; fallback de acesso; FLOOD_WAIT isolado; slots por bot; tuning e limite global dinamico.
- git diff --check: PASS.

### Limite externo remanescente

A suite comprova o contrato de transporte com clients MTProto independentes simulados, mas nao executa uma transferencia contra um canal Telegram de producao. Essa verificacao requer tokens de bots ativos e permissao de leitura no canal real. Sem essas credenciais/ambiente, nao e correto afirmar ganho de throughput real de rede. Em runtime, bots sem acesso sao desabilitados e a conta principal permanece como fallback.

**Resultado:** implementacao e gates automatizados concluidos. Validacao de rede real e benchmark com contas Telegram ativas ficam como verificacao operacional externa, sem bloquear o caminho single-account.