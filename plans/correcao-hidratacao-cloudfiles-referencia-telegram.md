# Plano: correção da hidratação resiliente de arquivos do Telegram no Cloud Files

**Data da análise:** 31/12/2026
**Origem:** logs reais do perfil TeleVault e inspeção do código-fonte em `G:\projetos\teledrive`
**Status:** implementação concluída na branch fix/hidratacao-cloudfiles-telegram, baseada na versão atualizada de origin/develop.
**Prioridade:** crítica — falha de leitura remota impede hidratação de arquivos sob demanda.

## 1. Objetivo

Eliminar falhas de hidratação causadas por referências expiradas do Telegram e garantir que erros transitórios de leitura sejam recuperados sem corromper arquivos, perder progresso ou deixar o Cloud Files em estado inconsistente.

O fluxo deve:
- renovar corretamente metadados/referências Telegram quando necessário;
- repetir a leitura do intervalo exato com limites e classificação de erro;
- preservar a integridade dos bytes e o progresso já confirmado;
- devolver ao Windows resultados/NTSTATUS coerentes quando a recuperação não for possível;
- manter a sincronização de outros arquivos ativa;
- produzir logs suficientes para distinguir erro Telegram, transporte HTTP local, Cloud Files e indisponibilidade de rede.

## 2. Evidências e diagnóstico

### 2.1 Evidência direta nos logs

Em `%APPDATA%\televault\dados\logs\main-2026-12-31.7.log`, em 31/12/2026:

```text
19:10:16.301 Falha ao ler /Outros/2021/ghs.21.02.18.Tabor.5th.visit.1080p.mp4
400: FILE_REFERENCE_EXPIRED (caused by upload.GetFile)

19:10:16.308 Erro de hidratação:
invalid HTTP response from DriveServer

19:10:16.308 FETCH_DATA failed
(Outros/2021/ghs.21.02.18.Tabor.5th.visit.1080p.mp4 0-524287):
invalid HTTP response from DriveServer
```

A primeira faixa solicitada, bytes 0–524287 (512 KiB), falhou. O erro Telegram `FILE_REFERENCE_EXPIRED` é a causa direta observada; a resposta inválida do DriveServer é a falha subsequente que chegou ao sidecar.

### 2.2 Pressão concorrente observada

No mesmo log foram contabilizados:
- 113 ocorrências de `FLOOD_WAIT detectado`;
- 4.783 registros `stalled=true`;
- uma ocorrência explícita de `FILE_REFERENCE_EXPIRED`;
- uma ocorrência explícita de `FETCH_DATA failed`.

Esses totais são contagens de linhas/eventos do log, não necessariamente operações únicas. Há evidência de pressão/latência, mas não prova de que ela tenha causado a referência expirada.

### 2.3 Código atual relevante

- `apps/desktop/src/telegram/reader.ts`
  - `_getMessage`: consulta a mensagem e mantém cache por chat/mensagem.
  - `_handleChunkError`: marca `state.refRefresh` para erros `FILE_REFERENCE*`.
  - `_getChunk`: tenta até cinco vezes e solicita mensagem fresca após erro.
- `apps/desktop/src/telegram/protocol.ts`: tipo `ChunkState`, incluindo `refRefresh`.
- `apps/desktop/vendor/televault-cfapi/src/hydration_pool.rs`
  - executa o GET de intervalo ao DriveServer;
  - em erro, conclui a transferência com NTSTATUS de falha e emite `hydrationError`.
- `apps/desktop/src/cfapi/protocol.ts`: decodifica eventos `hydrationError`.
- `apps/desktop/src/main/cfapi-runtime.ts`: registra erros de hidratação.
- `apps/desktop/tests/mtproto-p0-p1.test.js`: já contém testes de `_getChunk`, CDN e fallback, mas a cobertura específica de expiração/renovação precisa ser ampliada.

**Hipótese a validar:** o código possui renovação por nova consulta da mensagem, mas a ocorrência real não foi recuperada. É necessário provar se a consulta fresca foi realizada, se retornou nova referência, se a nova referência também foi rejeitada, se o cache foi invalidado corretamente e se as tentativas se esgotaram. Não presumir que a lógica atual é suficiente apenas porque existe um sinalizador `refRefresh`.

## 3. Invariantes obrigatórios

1. Uma referência expirada nunca pode ser reutilizada indefinidamente após o Telegram sinalizar `FILE_REFERENCE_EXPIRED`.
2. A renovação consulta a mensagem original usando a conta/sessão e o peer corretos.
3. A referência renovada deve vir de metadados atuais; não inventar nem reconstruir `fileReference`.
4. Erros permanentes (mensagem apagada, mídia inexistente, permissão negada) não entram em retry infinito.
5. `FLOOD_WAIT` respeita o tempo informado, com teto operacional documentado e sem retry agressivo.
6. O intervalo solicitado permanece idêntico durante a recuperação; não avançar offset sem confirmar bytes.
7. Nenhum byte parcial é reportado como concluído. O tamanho e o intervalo recebidos devem ser validados antes de responder ao sidecar.
8. Cada FETCH_DATA termina exatamente uma vez: sucesso, cancelamento ou falha.
9. Falha de hidratação de um arquivo não bloqueia uploads/downloads independentes nem a fila inteira de sincronização.
10. Logs não expõem tokens, sessões, conteúdo de arquivos ou credenciais.
11. Compatibilidade com cache, CDN, migração de DC, seek aleatório, prefetch, cancelamento e limites de download deve ser preservada.

## 4. Plano de implementação por etapas

### Etapa 0 — Reproduzir e instrumentar o caminho atual

**Arquivos:** `reader.ts`, testes de Telegram e servidor WebDAV/DriveServer.

Tarefas:
- Mapear a cadeia completa: callback FETCH_DATA → hydration pool → HTTP Range GET → handler DriveServer → readRange → Telegram `_getChunk`.
- Confirmar como erros do Telegram são serializados pelo DriveServer: status HTTP, corpo, headers e encerramento da conexão.
- Instrumentar cada tentativa de chunk com identificador de correlação, caminho anonimizado/normalizado, msgId, chat/peer não sensível, offset, tamanho, número da tentativa, uso de cache, renovação solicitada, DC, classe/código do erro e duração.
- Registrar explicitamente cache hit/miss, consulta fresca e mudança/validade da referência sem registrar o valor da referência.
- Confirmar se `_handleChunkError` é chamado para erros lançados pelo `invokeWithSender` e também para falhas de fallback CDN.
- Separar contagem de operações, tentativas, chunks e erros no diagnóstico.

**Aceite:** teste ou fixture reproduz a sequência `FILE_REFERENCE_EXPIRED → refresh → retry`; os logs tornam inequívoco se houve refresh e o resultado de cada etapa.

### Etapa 1 — Renovação robusta da referência Telegram

**Arquivo principal:** `apps/desktop/src/telegram/reader.ts`.

Tarefas:
- Rever o ciclo de vida de `_msgCache` e invalidar a entrada correspondente assim que surgir `FILE_REFERENCE_EXPIRED`/variante reconhecida.
- Garantir que a tentativa subsequente force `getMessages` e não possa reutilizar a mesma entrada expirada por TTL ou por corrida concorrente.
- Avaliar coalescência de refresh por chave chat/mensagem para evitar rajadas de consultas simultâneas, sem fazer uma chamada compartilhar resultado inválido entre sessões/contas diferentes.
- Validar que a mensagem retornada ainda contém documento/foto e metadados necessários, que o ID corresponde à mensagem solicitada e que a referência atual é usada na próxima chamada.
- Tratar de forma explícita variantes de erros de referência (expirada, inválida, ausente), sem classificar genericamente todo erro como renovável.
- Definir orçamento de tentativas separado por categoria: refresh limitado, retry transitório limitado e espera `FLOOD_WAIT` respeitada.
- Após refresh bem-sucedido, reconstruir `InputDocumentFileLocation`/`InputPhotoFileLocation` com os novos metadados.
- Se a mensagem foi removida ou a mídia deixou de existir, encerrar com erro permanente identificável.
- Rever estado `ChunkState.refRefresh` para evitar sinalizador permanentemente verdadeiro, refresh repetido desnecessário ou estado compartilhado entre chunks.

**Aceite:** referência expirada seguida de referência nova conclui o mesmo intervalo; referência repetidamente expirada termina com erro classificado, sem loop e sem bytes falsos.

### Etapa 2 — Retry e classificação de erros de leitura

**Arquivos:** `reader.ts`, `protocol.ts` e módulos de transporte/DriveServer que conectam `readRange` ao HTTP.

Tarefas:
- Criar classificação tipada para: referência expirada, flood wait, migração de DC, timeout, conexão resetada, erro de CDN, mensagem removida, permissão, cancelamento e erro desconhecido.
- Fazer retry apenas de falhas transitórias/recuperáveis; respeitar `seconds` de `FLOOD_WAIT` e `newDc` de migração.
- Não converter `FILE_REFERENCE_EXPIRED` em erro genérico sem status/código; preservar código interno até a fronteira HTTP.
- Garantir fallback CDN → origem sem perder a renovação de referência. Se a origem rejeitar a referência, atualizar metadados antes de tentar novamente.
- Validar tamanho do buffer retornado e tratar resposta vazia/incompleta como falha transitória ou protocolo inválido, conforme o caso.
- Manter o mesmo offset e limite em todos os retries.
- Adicionar backoff limitado com jitter para falhas transitórias de transporte, sem aplicar backoff genérico a erro permanente.

**Aceite:** cada classe segue a decisão esperada; nenhuma falha permanente é repetida e nenhuma falha transitória recuperável encerra prematuramente a hidratação.

### Etapa 3 — Resposta HTTP e mapeamento Cloud Files

**Arquivos:** handler DriveServer/WebDAV, `apps/desktop/vendor/televault-cfapi/src/hydration_pool.rs`, protocolos/eventos CFAPI.

Tarefas:
- Inspecionar e corrigir a serialização do erro no DriveServer. A mensagem `invalid HTTP response` deve ser substituída pelo status/código real quando a resposta HTTP estiver bem formada; detectar separadamente resposta truncada, conexão fechada antes dos headers e corpo incompleto.
- Definir contrato HTTP para Range GET: sucesso parcial com status 206 e tamanho exato; falha com status não-206 e corpo estruturado seguro contendo código estável e mensagem sanitizada.
- Garantir que o parser Rust lide corretamente com headers, status, corpo e encerramento da conexão, sem classificar todo erro de aplicação como `NetworkUnavailable`.
- Mapear falha permanente de arquivo, indisponibilidade transitória, cancelamento e falha interna para NTSTATUS apropriados e documentados; não mascarar erro Telegram como falha de rede.
- Em falha transitória, permitir nova tentativa controlada no nível correto (preferencialmente no serviço de leitura, mantendo o callback CFAPI único); não duplicar transferência nem concluir duas vezes o mesmo request.
- Preservar o comportamento de `CfReportProviderProgress`: só reportar bytes efetivamente entregues.
- Emitir `hydrationError` com código estável e categoria, mantendo compatibilidade do consumidor TypeScript.
- Verificar se `CfSetInSyncState 0x80070178` é apenas ruído secundário ou se existe caminho de estado que precisa ser corrigido. Não tratar esse HRESULT como causa raiz de FILE_REFERENCE_EXPIRED.

**Aceite:** o sidecar recebe sucesso completo ou erro tipado; nenhum erro Telegram é apresentado como `invalid HTTP response` sem diagnóstico; callback termina uma única vez.

### Etapa 4 — Resiliência, concorrência e isolamento

**Arquivos:** leitor, limiter de download, pool de contas e engine de sincronização.

Tarefas:
- Auditar o `ChunkRateLimiter` de download para confirmar que flood de uma conta não bloqueia desnecessariamente downloads de contas saudáveis.
- Confirmar isolamento de `FLOOD_WAIT` por sessão/conta e afinidade correta de requisições em andamento.
- Limitar concorrência efetiva de hidratação e read-ahead considerando orçamento global, sem zerar o paralelismo útil.
- Evitar tempestade de refresh da mesma mensagem com deduplicação segura por sessão/peer/msgId.
- Cancelar retries e waits imediatamente quando o FETCH_DATA for cancelado.
- Garantir que uma hidratação com falha não impeça outros arquivos de serem hidratados ou sincronizados.
- Verificar backpressure entre callbacks CFAPI, DriveServer e operações Telegram.

**Aceite:** múltiplas hidratações simultâneas com flood/timeout em uma conta não paralisam arquivos independentes; cancelamento libera recursos e não deixa workers órfãos.

### Etapa 5 — Observabilidade e diagnóstico operacional

Tarefas:
- Padronizar eventos estruturados: `hydration.start`, `telegram.chunk.attempt`, `telegram.reference.refresh`, `telegram.chunk.retry`, `hydration.progress`, `hydration.completed`, `hydration.failed` e `hydration.cancelled`.
- Incluir correlationId, intervalo, tentativa, classe/código, conta identificada por alias interno, duração e resultado; nunca incluir token/session/fileReference.
- Registrar contadores distintos de refresh, refresh sem alteração, retry, flood wait, timeout, bytes confirmados e falha terminal.
- No popup/log de erro, apresentar motivo compreensível: referência renovada, arquivo removido, Telegram limitou temporariamente, conexão local interrompida ou falha inesperada.
- Adicionar amostragem/limite para eventos repetidos e evitar logs excessivos sob alta concorrência.

**Aceite:** um único fluxo pode ser reconstruído do FETCH_DATA até o Telegram sem expor segredos nem depender de inferência por mensagens genéricas.

### Etapa 6 — Testes de regressão e integração

Adicionar testes determinísticos, com cliente Telegram, DriveServer e sidecar simulados.

**Matriz obrigatória:**

| Cenário | Resultado esperado |
|---|---|
| Referência expirada na primeira chamada; refresh fornece nova referência | Chunk retorna bytes corretos |
| Referência expirada após cache hit | Cache invalidado; mensagem consultada novamente |
| Refresh concorrente da mesma mensagem | Consultas coalescidas com resultado válido |
| Refresh retorna mensagem sem documento/foto | Erro permanente claro; sem retry infinito |
| Referência expira repetidamente | Limite de tentativas respeitado; erro tipado |
| `FLOOD_WAIT` | Espera correta; sem loop apertado |
| `FILE_MIGRATE` | Sender/DC atualizado e leitura retomada |
| CDN redirect falha | Fallback para origem; renovação ainda funciona |
| Origem rejeita referência depois de fallback CDN | Refresh e retry do mesmo offset |
| Timeout/ECONNRESET no DriveServer | Retry transitório limitado |
| HTTP truncado/sem headers/corpo incompleto | Erro de protocolo diferenciado de erro Telegram |
| Mensagem apagada/permissão negada | Falha permanente sem repetição |
| Cancelamento durante retry/FLOOD_WAIT | Termina prontamente, sem callback duplicado |
| Leitura parcial e seek aleatório | Offset e conteúdo corretos, sem bytes duplicados/perdidos |
| Duas ou mais hidratações simultâneas | Falha isolada não bloqueia as demais |
| Erro terminal no CFAPI | NTSTATUS/evento correto; progresso não avança falsamente |

Executar testes específicos de reader/MTProto, testes de transporte/HTTP, testes Rust do sidecar e suíte completa do desktop.

**Aceite:** toda a matriz passa; sem regressão em CDN, prefetch, seek, cache, cancelamento, limites e sincronização.

### Etapa 7 — Validação real e rollout

Tarefas:
- Validar em ambiente controlado com arquivo remoto grande e leitura sob demanda de intervalos inicial, intermediário e final.
- Simular referência expirada quando possível por fixture/injeção de erro; não depender de provocar expiração real no Telegram.
- Testar com concorrência baixa e alta, incluindo respostas `FLOOD_WAIT`.
- Confirmar que o arquivo hidratado tem tamanho e hash idênticos ao conteúdo de origem.
- Observar logs por período suficiente e comparar taxas de refresh, retry e falha terminal.
- Habilitar gradualmente, mantendo possibilidade de rollback.

**Aceite:** leitura sob demanda se recupera de referência expirada sem intervenção do usuário; arquivos concluídos passam em hash; nenhuma regressão de sincronização ou estabilidade.

## 5. Critérios globais de conclusão

O plano só estará concluído quando todos os itens abaixo forem verdadeiros:

- [ ] A causa do caso de 31/12/2026 está reproduzida por teste determinístico.
- [ ] O refresh invalida cache e obtém metadados atuais de forma comprovável.
- [x] A leitura repete exatamente o intervalo falho e valida os bytes recebidos.
- [ ] Flood wait, migração de DC, CDN, timeout, cancelamento e erros permanentes têm tratamento explícito.
- [ ] DriveServer e Rust/CFAPI preservam o código real e não confundem erro de aplicação com falha de rede.
- [x] FETCH_DATA valida tamanho/range e evita progresso falso; testes de regress?o passaram.
- [ ] Uma falha de hidratação não paralisa a sincronização de outros arquivos.
- [ ] A matriz de testes passa e a suíte completa não apresenta regressões.
- [ ] Compilação TypeScript, testes Rust, build do sidecar e CI ficam verdes.
- [ ] Logs e documentação operacional estão atualizados.
- [ ] Commit e PR usam Conventional Commits em português brasileiro correto.
- [ ] A PR só é considerada pronta após CI verde; falhas de CI devem ser investigadas e corrigidas, não ignoradas.

## 6. Riscos e cuidados

- Não aumentar simplesmente o número de retries: isso pode agravar `FLOOD_WAIT` e mascarar erros permanentes.
- Não trocar de conta/sessão no meio de uma leitura sem validar peer, acesso à mensagem e afinidade do contexto.
- Não reutilizar `fileReference` antigo após erro explícito.
- Não tratar qualquer HTTP inválido como problema de rede; primeiro identificar se o servidor local encerrou a conexão ou devolveu erro de aplicação malformado.
- Não alterar dados locais do usuário, placeholders ou arquivos sincronizados como parte de testes.
- Preservar alterações pré-existentes e worktrees do repositório; executar a implementação em branch/worktree isolada e integrar sem sobrescrever trabalho alheio.

## 7. Escopo fora deste plano

Este plano trata a hidratação/leitura sob demanda Telegram → DriveServer → Cloud Files. A redução geral de `FLOOD_WAIT`, otimização de upload paralelo, pool de contas e correção de falhas de upload devem permanecer nos respectivos planos, exceto nos pontos de integração que afetam diretamente a leitura e a hidratação.

## 8. Registro da implementação

- Renovação da referência: invalidação do cache primário, consulta forçada de metadados, validação de identidade/mídia e coalescência de consultas frescas por mensagem.
- Isolamento: estado de renovação e migração de DC por chunk, evitando que chunks paralelos compartilhem sinalizadores ou esgotem o orçamento uns dos outros.
- Limites: no máximo duas renovações por chunk; FLOOD_WAIT respeita o tempo informado e os waits/retries são canceláveis.
- Integridade: validação do tamanho esperado do chunk em respostas de origem, CDN e fallback.
- DriveServer: solicitações internas de hidratação são limitadas a 1 MiB e recebem resposta JSON estruturada antes de os headers serem enviados; erros não encerram a conexão com uma resposta HTTP inválida.
- Sidecar: diferencia timeout, headers ausentes, corpo truncado e erro HTTP de aplicação; HTTP 502 é classificado como falha de aplicação, não como indisponibilidade de rede.
- Testes adicionados: refresh de referência, limite de refresh, coalescência de consulta fresca e resposta estruturada do DriveServer.
- Validação pendente: suíte completa, build release do sidecar, validação Cloud Files real e CI remoto.

### Validações executadas

- TypeScript: npm run check aprovado.
- Compilação: npm run compile aprovado.
- Testes focados: 71 aprovados, 0 falhas, 1 ignorado por depender de ativação explícita do Cloud Files.
- Sidecar: cargo test --locked aprovado (58 testes).
- Release: npm run build:cfapi aprovado; permanece um aviso preexistente de método has_snapshot sem uso em callbacks.rs.
- Cloud Files real: TELEVAULT_CFAPI_E2E=1 com 13 aprovados e 0 falhas, incluindo hidratação de placeholder e leitura esparsa de 1,8 GiB.
- A suíte completa npm test foi concluída: 2.290 aprovados, 0 falhas e 6 ignorados.

### Encerramento

A implementação e as validações locais previstas foram concluídas. O teste real do Windows Cloud Files foi executado com fixture local e passou. Não foi feita uma leitura de mídia da conta Telegram real do usuário para provocar novamente a referência expirada original; essa validação operacional depende de uma mídia acessível e de uma sessão autenticada, portanto não foi simulada como se fosse um teste real. A recuperação equivalente foi coberta por testes determinísticos de referência expirada, renovação, limite, concorrência e migração de DC.


## 8. Registro de valida??o da integra??o (01/01/2027)

- Branch fix/hidratacao-cloudfiles-telegram atualizada com origin/develop (17 commits); conflitos em protocol.ts, reader.ts e teste CLI conciliados preservando mudan?as de ambos os lados.
- npm ci: conclu?do com sucesso. O ambiente inicial n?o possu?a node_modules; a primeira chamada de build:cfapi na raiz falhou porque o script pertence ao workspace desktop. O comando correto foi executado em apps/desktop e passou.
- npm run check: aprovado.
- npm run compile: aprovado.
- npm test: 2.342 aprovados, 0 falhas, 6 ignorados.
- cargo test --locked --manifest-path vendor/televault-cfapi/Cargo.toml: 58 aprovados.
- npm run build:cfapi em apps/desktop: aprovado; aviso dead_code em has_snapshot permanece como warning n?o bloqueante.
- Teste E2E Windows Cloud Files com TELEVAULT_CFAPI_E2E=1: 2.345 aprovados, 0 falhas, 3 ignorados; ciclo real de registro SyncRoot e hidrata??o de placeholder passou.
- git diff --check: aprovado.
- Limita??o operacional: n?o foi feita leitura de m?dia real da conta Telegram do usu?rio; a valida??o cobre fixtures e API Windows local, n?o a sess?o remota autenticada.
- Commit, push, PR e CI remoto ainda n?o realizados.
