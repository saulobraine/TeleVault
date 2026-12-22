# Plano mestre — Cobertura completa dos comandos de contexto

## Objetivo

Garantir que **todos os comandos apresentados nos menus de contexto do TeleVault** funcionem de forma consistente para arquivos e pastas, tanto no menu nativo do Windows Explorer (Shell Extension) quanto no menu de contexto interno da aplicação.

O plano preserva os IDs e contratos públicos já existentes sempre que possível, corrige divergências entre menus e camadas, e define comportamento explícito para seleção de arquivos, pastas, árvores aninhadas, estados pendentes e falhas parciais.

## Contexto e inventário confirmado

### A. Menu nativo do Windows Explorer

A Shell Extension expõe os quatro comandos abaixo. Os IDs são contratos estáveis e não devem ser renomeados:

| ID/comando | Rótulo | Intenção |
|---|---|---|
| `pin` | Sempre manter neste dispositivo | Fixar e hidratar o item selecionado |
| `unpin` | Liberar espaço | Desafixar e desidratar conteúdo sincronizado |
| `sync` | Sincronizar agora | Solicitar reconciliação/sincronização do item |
| `open` | Ver no TeleVault | Abrir o item correspondente na aplicação |

Fluxo atual identificado:
`Shell Extension/COM → Named Pipe → ShellSocketServer → createShellCommandHandler → CfApiRuntime/Engine`.

### B. Menu de contexto interno do TeleVault

O renderer `apps/desktop/renderer/modules/files-renderers.ts` contém ações adicionais. Elas também entram no escopo deste plano para evitar que o menu interno e o Explorer apresentem comportamentos divergentes:

| ID/ação | Rótulo atual | Tipo de item / observação |
|---|---|---|
| `open` | Abrir pasta | Pasta; navegação interna |
| `openInExplorer` | Abrir no Explorador | Arquivo/pasta; abrir localização no Windows |
| `pin` | Manter em cache offline | Arquivo; deve suportar pasta |
| `dehydrate` | Liberar espaço / Remover do cache local | Arquivo/pasta |
| `syncFolder` | Sincronizar canal | Pasta; sincronização do escopo selecionado |
| `verifyHash` | Verificar hash SHA-256 / árvore SHA-256 | Arquivo/pasta |
| `copy` | Copiar caminho | Arquivo/pasta; operação local no renderer |
| `deleteItem` | Excluir do cofre | Arquivo/pasta; operação destrutiva com confirmação |

Observação: `open` no menu interno é navegação da aplicação; `open` no menu nativo é o comando IPC que chama `onOpenInApp`. Os dois devem convergir para a mesma intenção sem confundir seus contratos.

### C. Comandos internos de infraestrutura

Não são ações visíveis do menu, mas precisam ser integrados corretamente:
- Sidecar: `hydratePlaceholder`, `dehydratePlaceholder`, `hydrateRecursive`, `dehydrateRecursive`.
- Criação/materialização: `createPlaceholder`.
- Estado: `getPlaceholderInfo`, atualização de estado e notificações do Explorer.
- Lifecycle: eventos `fileClosed`, `deleteCompleted`, `renameCompleted`.
- IPC do renderer: `pin`, `dehydrate`, `verifyHash`, `syncFolder`, `deleteItem`, `openInExplorer`.

## Limites de worktree e propriedade dos arquivos

- A implementação Rust (`vendor/televault-cfapi`) pertence a uma worktree diferente, conforme confirmação explícita do usuário. Não editar, testar, copiar, cherry-pickar nem incorporar alterações Rust durante este ciclo.
- Qualquer estado Git que aparente incluir `vendor/televault-cfapi/src/placeholders.rs` deve ser tratado como discrepância de ambiente/worktree e não como autorização para trabalhar nesse código. A execução atual concentra-se no TypeScript/JavaScript e nas integrações desta worktree.
- A validação Rust só poderá ocorrer no contexto da worktree Rust correta, em ciclo separado ou após indicação explícita do usuário.

## Estado inicial conhecido

- Worktree: `G:\projetos\teledrive\worktrees\televault-windows-native`.
- Branch: `fix/windows-native-workthree`.
- HEAD observado antes das alterações recentes: `50ddc3b`.
- A implementação Rust já possui `hydrateRecursive` e `dehydrateRecursive`.
- O handler nativo já reconhece `pin`, `unpin`, `sync` e `open`.
- Antes deste plano, `pin` e `unpin` eram essencialmente tratados como operações de arquivo no runtime; `sync` encaminhava `fileClosed` mesmo quando o item podia ser uma pasta.
- A tentativa anterior de ligar desidratação recursiva alterou arquivos, mas a validação ficou inconclusiva por timeout da ferramenta. Tratar as alterações como **não validadas** e revisar o diff antes de continuar.
- Não presumir que o estado atual do Git continua limpo; revalidar branch, HEAD e working tree antes de editar.

## Princípios obrigatórios

1. **Contrato único por intenção:** menus diferentes podem ter IDs diferentes, mas devem chamar serviços de domínio comuns.
2. **Arquivo e pasta são casos distintos:** toda ação deve classificar o alvo de forma segura, sem depender exclusivamente de o diretório já estar materializado.
3. **Recursividade explícita:** ações aplicáveis a árvores devem percorrer subpastas em profundidade, incluindo níveis arbitrários.
4. **Segurança de dados:** nunca remover ou desidratar alterações locais ainda não sincronizadas.
5. **Confinamento:** caminhos devem permanecer dentro da SyncRoot; rejeitar traversal, caminhos absolutos, symlinks/reparse points e junctions que escapem do escopo.
6. **Falha parcial é visível:** não converter erro parcial em sucesso integral; retornar contagens e erros por item.
7. **Idempotência:** repetir uma ação não pode corromper estado nem duplicar uploads/deletes.
8. **Concorrência controlada:** ações concorrentes sobre caminhos iguais ou ancestrais/descendentes devem ser serializadas ou rejeitadas com estado ocupado.
9. **Observabilidade:** registrar início, fim, duração, caminho, contagens e falhas, sem registrar conteúdo sensível.
10. **Compatibilidade:** preservar IDs de menu, Named Pipe protocol e ações existentes; qualquer evolução de schema deve ser retrocompatível.

## Matriz funcional — menu nativo do Explorer

| ID | Arquivo | Pasta | Regra de implementação | Estado |
|---|---|---|---|---|
| `pin` | `hydratePlaceholder` | `hydrateRecursive` | Materializar alvo, fixar diretórios e hidratar arquivos em toda a árvore | [ ] |
| `unpin` | `dehydratePlaceholder` | `dehydrateRecursive` | Desafixar; desidratar somente arquivos elegíveis/sincronizados | [ ] |
| `sync` | Reconciliação do arquivo | Reconciliação recursiva da pasta | Não simular fechamento de arquivo para diretório; usar serviço de sync por escopo | [ ] |
| `open` | Abrir/selecionar arquivo na aplicação | Navegar para pasta na aplicação | Resolver caminho canônico e manter destino/seleção | [ ] |

### Contrato esperado por ação

#### 1. `pin` — Sempre manter neste dispositivo
- Arquivo: materializar placeholder, enviar `hydratePlaceholder`, confirmar estado pinned.
- Pasta: materializar placeholder raiz, enviar `hydrateRecursive`; incluir todos os descendentes elegíveis e níveis arbitrários.
- Diretórios devem receber pin state antes/de acordo com a ordem exigida pela CfAPI.
- Retornar `hydratedCount`, `skippedCount`, `errors[]` e `ok`.
- Se um arquivo falhar, continuar os demais quando seguro e informar resultado parcial.
- Não marcar pasta inteira como pinned se houver falha semântica que impeça garantir o estado agregado.

#### 2. `unpin` — Liberar espaço
- Arquivo: manter `dehydratePlaceholder`.
- Pasta: enviar `dehydrateRecursive`.
- Só desidratar arquivos limpos e sincronizados (`IN_SYNC`).
- Arquivos pendentes, em conflito, em upload ou com alterações locais devem ser preservados e contados como ignorados.
- Retornar `dehydratedCount`, `skippedCount`, `errors[]` e `ok`.
- Não atualizar FolderStatus para online-only se o sidecar não confirmar o estado correspondente.

#### 3. `sync` — Sincronizar agora
- Arquivo: solicitar reconciliação/sync do arquivo selecionado, respeitando o estado de placeholder e o journal.
- Pasta: percorrer o escopo da pasta e solicitar reconciliação de seus descendentes; não disparar um único evento `fileClosed` apontando para um diretório.
- Reutilizar lifecycle/sync jobs existentes sempre que possível; não criar um segundo mecanismo de upload.
- Evitar sync global do vault quando o usuário selecionou somente um arquivo/pasta, salvo se a arquitetura provar que o backend só suporta sync global; nesse caso, documentar e apresentar resultado explícito.
- Não baixar/hidratar arquivos apenas porque o usuário pediu sincronização, salvo se a política de sync atual exigir isso.
- Retornar itens examinados, sincronizados, sem alteração, ignorados e falhos.
- Distinguir operação aceita/enfileirada de operação efetivamente concluída.

#### 4. `open` — Ver no TeleVault
- Arquivo: abrir o arquivo ou sua visualização correspondente no TeleVault.
- Pasta: navegar para a pasta, expandir ancestrais e selecionar o diretório correto.
- Resolver caminhos com separadores Windows/Unix e codificação Unicode sem alterar o nome real.
- Se a aplicação estiver fechada, abrir/ativar a janela e só então executar a navegação.
- Se o item não existir mais no índice, retornar erro recuperável e atualizar a listagem.
- Não hidratar conteúdo apenas para navegar/abrir a referência do item.

## Matriz funcional — menu de contexto interno

| Ação | Arquivo | Pasta | Critério de aceite | Estado |
|---|---|---|---|---|
| `open` | Abrir/selecionar arquivo conforme UX existente | Navegar para pasta | Não confundir navegação com abertura de conteúdo | [ ] |
| `openInExplorer` | Selecionar arquivo no Explorer | Abrir pasta no Explorer | Caminho existe/é resolvido; falha apresentada ao usuário | [ ] |
| `pin` | Hidratar arquivo | Hidratar recursivamente | Mesmo serviço usado pelo comando nativo `pin` | [ ] |
| `dehydrate` | Desidratar arquivo | Desidratar recursivamente | Mesmo serviço usado pelo comando nativo `unpin` | [ ] |
| `syncFolder` | Definir comportamento de sync do arquivo ou ocultar ação se não aplicável | Sincronizar escopo da pasta | Não executar sync global silenciosamente | [ ] |
| `verifyHash` | Verificar hash do arquivo | Verificar árvore inteira recursivamente | Relatório com verificados, divergentes, ausentes e erros | [ ] |
| `copy` | Copiar caminho de exibição/canônico conforme rótulo | Copiar caminho da pasta | Clipboard contém caminho correto; feedback de sucesso/erro | [ ] |
| `deleteItem` | Excluir arquivo | Excluir árvore da pasta | Confirmação, política de descendentes e resultado parcial/rollback definidos | [ ] |

### Regras especiais para ações internas

- `verifyHash`: preservar algoritmo SHA-256 e formato atual; para pasta, verificar toda a árvore de forma determinística. Não confundir hash do índice/manifesto com hash de conteúdo se forem métricas diferentes.
- `deleteItem`: operação destrutiva. Exigir confirmação clara para pasta não vazia, contabilizar descendentes, tratar falhas de Telegram/índice/placeholder e não deixar estado divergente. Definir explicitamente se exclusão é permanente ou vai para lixeira conforme o comportamento já suportado.
- `copy`: não requer sidecar; validar apenas que o texto copiado corresponde ao caminho escolhido e que o feedback é acessível.
- `openInExplorer`: deve funcionar para arquivos e pastas e tratar caminhos não materializados/indisponíveis sem criar conteúdo local indevidamente.
- Ações sem semântica válida para determinado tipo de item devem ser ocultadas ou desabilitadas com motivo; nunca podem executar um fallback perigoso.

## Contrato de resposta comum

Criar/normalizar um contrato de resultado para operações de contexto, compatível com respostas atuais:

- `ok: boolean` — sucesso integral, não apenas comando recebido.
- `accepted?: boolean` — operação enfileirada/aceita, quando aplicável.
- `action: string`.
- `path: string` — caminho relativo canônico.
- `itemType?: 'file' | 'dir'`.
- `processedCount?: number`.
- `successCount?: number`.
- `skippedCount?: number`.
- `failedCount?: number`.
- `errors?: Array<{ path?: string; code?: string; message: string }>`.
- `operationId?: string` para operações longas/progressivas.

Requisitos:
- Não quebrar consumidores antigos sem migração coordenada.
- Validar payloads recebidos pelo Named Pipe/IPC.
- Limitar tamanho de listas de erros e mensagens.
- Nunca retornar paths absolutos fora da SyncRoot.
- Propagar erro de RPC; não usar `.catch(() => {})` para esconder falhas de ação solicitada pelo usuário.

## Arquitetura-alvo

```text
Windows Explorer Shell Extension
  └─ COM command (pin | unpin | sync | open)
      └─ Named Pipe (ShellSocketServer)
          └─ ShellCommandHandler
              └─ ContextActionService (domínio único)
                  ├─ PathResolver / ItemClassifier
                  ├─ PinService
                  │   ├─ hydratePlaceholder
                  │   └─ hydrateRecursive
                  ├─ DehydrateService
                  │   ├─ dehydratePlaceholder
                  │   └─ dehydrateRecursive
                  ├─ SyncScopeService
                  │   ├─ syncFile
                  │   └─ syncTree
                  └─ OpenInAppService

Renderer context menu
  └─ IPC actions
      └─ mesmos serviços de domínio sempre que aplicável
          ├─ verifyHash
          ├─ deleteItem
          ├─ copy (renderer/local)
          └─ openInExplorer
```

Não é obrigatório criar uma classe com esse nome se a arquitetura existente já oferecer uma composição equivalente. O requisito é centralizar semântica e evitar implementações duplicadas.

## Segurança e integridade

- Normalizar caminhos relativos uma única vez e rejeitar `..`, prefixos de unidade, UNC, NUL, caminhos absolutos e nomes inválidos.
- Confirmar que o caminho resolvido permanece dentro da SyncRoot após canonicalização.
- Não seguir symlinks, junctions ou reparse points durante operações recursivas; não permitir que a raiz selecionada seja um reparse point.
- Evitar TOCTOU: revalidar o alvo ao abrir handles e antes de operações destrutivas.
- Para diretórios, percorrer com pilha/iterador sem limite artificial de profundidade; aplicar limites operacionais configuráveis para quantidade/tempo, sem truncar silenciosamente.
- Arquivos em estado não sincronizado nunca podem ser desidratados.
- Exclusões devem ter política explícita para falhas parciais e atualização do índice.
- Serializar ações sobre caminhos sobrepostos (ex.: pin em pasta e dehydrate em subarquivo).
- Cancelamento, se suportado, deve parar novas operações sem deixar estado de pin incoerente.

## Checklist de implementação por etapa

### E0 — Baseline e auditoria
- [x] Confirmar worktree, branch e HEAD: `fix/windows-native-workthree`, `50ddc3b3eaefdab94594e1f384888c1342155607`.
- [x] Registrar working tree existente: alterações em `engine-types.ts`, `cfapi-runtime.ts`, `cfapi-runtime-wiring.test.js`, estado reportado em `vendor/televault-cfapi/src/placeholders.rs` e diretório `plans/`. Não descartar nem reverter alterações.
- [x] Revisar alterações TypeScript/JavaScript não validadas. A lógica de desidratação recursiva está no TS, mas os testes executam o JS correspondente e ainda observam o fluxo antigo.
- [x] Mapear menu nativo, menu interno, IDs, labels e callbacks reais.
- [x] Documentar contratos atuais de IPC, Named Pipe, sidecar, lifecycle, index e sync jobs.
- [ ] Auditar Rust: fora do escopo desta worktree; o usuário confirmou que a implementação Rust pertence a outra worktree. Não tocar nem validar aqui.
- [x] Definir comportamento arquivo/pasta esperado no plano; gaps observados foram registrados abaixo.

#### Evidências E0
- `git status --short --branch`: branch e alterações acima.
- `git rev-parse HEAD`: `50ddc3b3eaefdab94594e1f384888c1342155607`.
- `git diff --check`: sem erros de whitespace.
- `git diff --ignore-space-at-eol --numstat`: alterações funcionais identificadas; os diffs grandes de testes/Rust incluem normalização de finais de linha. Rust não será manipulado nesta worktree.
- Teste executado: `node --test tests/cfapi-runtime-wiring.test.js tests/cfapi-shell-command-handler.test.js tests/stitch-backend-ipc.test.js` em `apps/desktop`: 21 aprovados, 2 falharam. Os dois testes novos de desidratação falham porque o módulo JS carregado pelos testes ainda chama `dehydratePlaceholder` em vez de `dehydrateRecursive`.
- TypeScript: `npm run check` não produziu saída verificável nesta sessão; invocação direta de `tsc` não foi possível porque `apps/desktop/node_modules/typescript` não está presente. Check de tipos permanece pendente, não aprovado.
- Arquitetura observada:
  - Explorer: `ShellSocketServer` valida comandos `pin|unpin|sync|open`; handler mapeia pin/unpin para runtime, sync para `fileClosed` e open para navegação na aplicação.
  - Renderer: ações definidas em `files-renderers.ts`; execução em `files-view.ts`; IPC em `main/ipc/drive-actions.ts`.
  - `syncFolder` chama `engine.sincronizar()` global.
  - `verifyHash` chama `verificarIntegridade()` global sem escopo.
  - `deleteDriveItem` remove índice antes de confirmar operação remota e ignora erro de `performFileAction('syncFolder')`.
  - `openInExplorer` no handler IPC chama `openDriveFolder` ou retorna um caminho resolvido; confirmar integração real do opener na próxima auditoria.
  - `pin` no runtime ainda chama `hydratePlaceholder` sem classificação de diretório.
- Decisão: seguir com E1 no TypeScript/JavaScript desta worktree; manter Rust explicitamente fora do escopo.

### E1 — Contratos e serviços comuns
- [x] Definir resultado tipado comum e erros estruturados (compatibilidade preservada para mensagens antigas em `errors[]`).
- [x] Criar/reutilizar classificador de item que funcione para placeholders materializados e não materializados (índice autoritativo; fallback por `lstat`; symlink final rejeitado).
- [x] Centralizar normalização e validação de caminho em `src/cfapi/context-actions`; IPC e runtime usam o mesmo contrato.
- [x] Definir política de locks/concorrência para caminhos sobrepostos; operações iguais/ancestrais/descendentes são serializadas e caminhos disjuntos podem prosseguir.
- [x] Garantir compatibilidade de protocolo com a Shell Extension instalada; IDs e payloads públicos do Named Pipe não foram alterados e os testes do handler permanecem aprovados.

#### Evidências E1
- Novos arquivos: `src/cfapi/context-actions.ts` e `.js`; testes: `tests/context-actions.test.js`.
- Integrações: `src/main/ipc/drive-actions.ts/.js` usa normalização compartilhada; `src/main/cfapi-runtime.ts/.js` usa classificador e lock por caminho.
- Contrato: `ContextActionResult` e `ContextActionError` definidos em `src/engine/engine-types.ts`; runtime tipado com o contrato comum.
- Comando: `node --test tests/context-actions.test.js tests/cfapi-runtime-wiring.test.js tests/cfapi-shell-command-handler.test.js tests/stitch-backend-ipc.test.js` — **26 aprovados, 0 falhas**.
- Sintaxe JS: `node --check` nos três módulos alterados — aprovado.
- TypeScript typecheck: **pendente**. O ambiente desta worktree não expõe `apps/desktop/node_modules/typescript/bin/tsc`; a tentativa anterior de `npm run check` executou no workspace raiz e não forneceu evidência válida. Não declarar compilação TypeScript aprovada.
- Rust continua fora do escopo desta worktree.

### E2 — Pin recursivo
- [x] Ligar comando `pin` a `hydrateRecursive` para pastas no runtime TypeScript/JavaScript.
- [x] Manter `hydratePlaceholder` para arquivos.
- [x] Materializar a raiz/placeholder selecionado antes da operação, sem hidratar a árvore via materialização local.
- [x] Corrigir retorno de contagens, ignorados e falhas parciais usando `hydratedCount`, `skippedCount` e `errors[]`.
- [x] Atualizar FolderStatus para `pinned` somente após confirmação recursiva sem erros.
- [ ] Confirmar o contrato real do sidecar e a implementação Rust na worktree Rust correta; não validado neste escopo.
- [x] Garantir que a ação esteja visível no menu interno para pastas; o ID `pin` segue o mesmo `fileContextAction`/`performFileAction` do runtime.

#### Evidências E2 (implementação TypeScript/JavaScript)
- `CfApiRuntime.performFileAction('pin', path)` classifica o alvo; arquivos usam `hydratePlaceholder`, diretórios usam `hydrateRecursive`.
- Resposta recursiva sem confirmação (`hydratedRecursive !== true`) falha explicitamente.
- Erros parciais mantêm `ok: false`; diretório não recebe estado agregado `pinned` se houver erro.
- Testes adicionados: pin recursivo confirmado e pin parcial sem falso estado agregado.
- Comando direcionado da E1/E2: 29 testes aprovados, 0 falhas; `node --check` dos módulos JS aprovados. Teste de regressão confirma a opção `pin` no menu de pastas.
- Limitação: testes usam resposta simulada do sidecar; a verificação do binário Rust real pertence à worktree Rust e permanece pendente.

### E3 — Unpin/desidratação recursiva
- [x] Ligar comando `unpin` a `dehydrateRecursive` para pastas no runtime TypeScript/JavaScript.
- [x] Manter `dehydratePlaceholder` para arquivos.
- [ ] Confirmar no sidecar real que arquivos não sincronizados/conflitantes são preservados (Rust está em outra worktree).
- [x] Fortalecer a validação do alvo: classificador rejeita symlink/junction no alvo e nos ancestrais materializados.
- [ ] Validar traversal interno do sidecar contra symlinks/reparse points/junctions na worktree Rust.
- [x] Propagar contagens, ignorados e erros parciais da resposta recursiva.
- [x] Reutilizar a mesma implementação no menu interno para pastas e arquivos.

#### Evidências E3 (camada TypeScript/JavaScript)
- A ação de pasta envia `dehydrateRecursive` e exige `dehydratedRecursive === true`; arquivo usa `dehydratePlaceholder`.
- `ok` permanece falso quando o sidecar reporta erros; FolderStatus só é atualizado para arquivo após confirmação.
- Classificador verifica a raiz e cada ancestral existente com `lstat`; não confia apenas no índice quando encontra symlink/junction.
- Testes direcionados: 29 aprovados, 0 falhas; sintaxe JS aprovada.
- Limite: preservação de estado não sincronizado e traversal recursivo interno dependem do sidecar Rust e não podem ser validados nesta worktree.

### E4 — Sincronização por escopo
- [x] Definir semântica distinta: arquivo usa lifecycle `fileClosed`; pasta usa jobs bidirecionais por escopo.
- [x] Não emitir `fileClosed` para diretórios; o handler nativo classifica o item antes de despachar.
- [x] Reutilizar `SyncJobService`, preview, revisão do plano, start e polling de status.
- [x] Fazer sync de pasta incluir descendentes por meio do planner com `scope.kind='selected'` e o caminho da pasta.
- [x] Evitar sincronização global; renderer e IPC falham fechado se a integração de escopo não estiver disponível.
- [x] Reportar estados busy/started/completed/partial/failed e impedir que `ok:false` seja apresentado como sucesso.
- [ ] Validar em Windows Explorer real os overlays/notificações durante e após jobs; teste de integração visual permanece pendente.
- [x] Serializar sync por pasta com o mesmo lock de caminhos usado por pin/desidratação.
- [x] Rejeitar caminho que não classifique como pasta antes de gerar qualquer plano.

#### Evidências E4
- `node --test tests/cfapi-sync-job-ipc.test.js tests/stitch-backend-ipc.test.js tests/cfapi-runtime-wiring.test.js tests/cfapi-shell-command-handler.test.js tests/context-actions.test.js` — **47 aprovados, 0 falhas**.
- Cobertura adicional: sync nativo diferencia arquivo/pasta; diretório nunca gera `fileClosed`; sync por pasta rejeita arquivos; caminhos selecionados são executados nas duas direções com `hydrate:false`; conflitos permanecem como resultado parcial; renderer apresenta falha e não recai em sync global.
- `npm run check` — aprovado (TypeScript main e renderer); um erro de tipo no retorno do handler foi corrigido antes da aprovação.
- `npm run compile` — aprovado; JavaScript gerado a partir das fontes TypeScript.
- `node --check` nos módulos JavaScript gerados/alterados — aprovado.
- `git diff --check` — aprovado.
- Teste real da Shell Extension/Explorer e validação visual dos overlays permanecem pendentes.
- Rust continua fora do escopo desta worktree.

### E5 — Navegação e abertura
- [x] Comando nativo `open` encaminha arquivo/pasta ao TeleVault sem hidratar o conteúdo.
- [x] Menu interno `open` seleciona o item na listagem; `openInExplorer` abre pastas e revela arquivos no Explorer.
- [x] A janela principal é restaurada, exibida e focada antes de enviar a navegação ao renderer (bootstrap existente).
- [x] Navegação expande os ancestrais da árvore e seleciona/foca a linha do item.
- [x] Item removido/renomeado ou listagem indisponível não seleciona dados antigos; caminho Unicode coberto por teste.
- [ ] Validar caminhos longos/limite de caminho em Windows real e Explorer real.
- [x] Não há hidratação de arquivo para navegar/abrir referência.
- [x] `openInExplorer` não retorna sucesso sem abrir; diretórios usam `shell.openPath`, arquivos usam `shell.showItemInFolder`, links simbólicos e itens ausentes falham fechado.

#### Evidências E5
- `npm run check` — aprovado (TypeScript main e renderer).
- `npm run compile` — aprovado; JavaScript gerado.
- `node --test tests/open-transfer-target.test.js tests/stitch-backend-ipc.test.js tests/cfapi-sync-job-ipc.test.js tests/cfapi-shell-command-handler.test.js` — **35 aprovados, 0 falhas**.
- Testes cobrem abertura real via mock Electron (pasta aberta, arquivo revelado, traversal/ausente rejeitados), falha do opener propagada, seleção/expansão de pasta, caminho Unicode e corrida entre refresh de tela e navegação do Explorer.
- `npm test` (suíte desktop completa) foi iniciado após a compilação, mas excedeu o limite de execução de 300 s; não houve resumo final e o resultado global permanece inconclusivo. A suíte direcionada acima concluiu normalmente.
- Validação manual com Explorer/Windows e caminho longo permanece pendente.

### E6 — Ações complementares do menu interno
- [x] `verifyHash` em arquivo limitado ao caminho selecionado.
- [x] `verifyHash` em pasta limitado à árvore selecionada; arquivo é escopo exato, pasta inclui descendentes.
- [x] `copy` usa caminho de exibição correto para arquivo/pasta e reporta sucesso/falha da Clipboard API.
- [x] `deleteItem` em arquivo exige confirmação, executa DELETE autenticado no DriveServer e só conclui após resposta 2xx.
- [x] `deleteItem` em pasta exige confirmação explícita e remove a subárvore em uma única operação WebDAV.
- [x] Exclusão CFAPI ocorre sob o lock de caminho e reconcilia placeholders; falhas/arquivos locais alterados são preservados e reportados.
- [x] Reconciliação de exclusão processa filhos antes dos pais e mantém ancestrais de descendentes locais dirty.
- [x] Ações aplicáveis estão disponíveis em arquivos e pastas; menus usam IDs de domínio consistentes.

#### Evidências E6
- `npm run check` — aprovado.
- `npm run compile` — aprovado.
- `node --test tests/integrity-checker-scope.test.js tests/cfapi-reconciler.test.js tests/stitch-backend-ipc.test.js tests/context-actions.test.js tests/cfapi-sync-job-ipc.test.js tests/cfapi-runtime-wiring.test.js` — **65 aprovados, 0 falhas**.
- Cobertura: hash por arquivo/pasta; cópia com sucesso/falha; confirmação/cancelamento de exclusão; DELETE autenticado; erro HTTP sem remoção otimista do índice; exclusão recursiva; reconciliação CFAPI; placeholders dirty preservados; remoção em ordem deepest-first.
- Validação manual de conteúdo no Telegram, Explorer e overlays permanece pendente.

### E7 — Integração de menus e UX
- [x] Preservados os IDs nativos `pin`, `unpin`, `sync`, `open`; nenhuma alteração ao protocolo/IDs do Explorer.
- [x] Explorer e renderer continuam usando o runtime/serviços canônicos; handler nativo deduplica operações idênticas no mesmo caminho.
- [x] Labels de pasta/arquivo alinhados: `Manter neste dispositivo`, `Sincronizar pasta`, `Liberar espaço`; IDs internos permanecem estáveis.
- [x] Renderer apresenta estado em andamento e diferencia conclusão, falha, conflito e resultado parcial.
- [x] Bloqueio de ações concorrentes no mesmo caminho no renderer; deduplicação no handler nativo por comando/caminho.
- [x] Menu possui nome acessível (`aria-label`) e navegação por setas, Home e End.
- [x] Mensagens de falha e confirmação localizadas; fallback não anuncia sucesso quando a integração está ausente.
- [x] Envelope IPC de ações parciais preserva apenas campos permitidos (contagens, estado/direções e resultado), sem propagar campos arbitrários.

#### Evidências E7
- `npm run check` — aprovado (TypeScript main e renderer).
- `npm run compile` — aprovado; JavaScript gerado a partir do TypeScript.
- `node --test tests/cfapi-sync-job-ipc.test.js tests/cfapi-runtime-wiring.test.js tests/cfapi-shell-command-handler.test.js tests/ipc-envelope-error.test.js tests/context-actions.test.js tests/stitch-backend-ipc.test.js tests/cfapi-reconciler.test.js tests/integrity-checker-scope.test.js` — **80 aprovados, 0 falhas** (inclui cobertura Home/End).
- `node --test tests/cfapi-shell-command-handler.test.js tests/ipc-envelope-error.test.js tests/context-actions.test.js tests/stitch-backend-ipc.test.js` — **26 aprovados, 0 falhas**.
- Cobertura adicional: deduplicação nativa por caminho case-insensitive/separadores normalizados; ações concorrentes na UI; progresso; falhas parciais; whitelist do envelope IPC; navegação Home/End.
- A suíte desktop completa e validação visual/manual permanecem para E8.

### E8 — Testes e validação
- [x] Testes unitários dos handlers e serviços TS/JS de ações contextuais, runtime e IPC.
- [x] Testes de arquivo, pasta vazia, pasta aninhada e árvore profunda; placeholders testados em múltiplos níveis e diretórios vazios.
- [x] Testes com arquivos sincronizados, pendentes, conflitantes e em upload (planner, lifecycle, journal e reconciliação).
- [x] Testes de falha parcial/falha de transporte em runtime e handlers simulados; integração do sidecar Rust real continua pendente na worktree própria.
- [x] Testes de traversal, symlink, junction/reparse point e TOCTOU no escopo TS/JS e safe-open.
- [x] Testes de concorrência em caminhos iguais/ancestrais e deduplicação de comandos.
- [x] Testes do Named Pipe: comandos válidos/inválidos, path inválido, limite de payload e falha/desconexão do handler.
- [x] Testes IPC do menu interno para sync, hash, pin, dehydrate, open, copy e delete.
- [x] Regressão de IDs do Shell e labels internos; IDs nativos não foram alterados.
- [x] TypeScript typecheck: `npm run check` aprovado.
- [x] Suíte desktop: **307 arquivos de teste executados em 9 lotes, 1.591 testes, 1.588 aprovados, 0 falhas e 3 skips opcionais**. O comando monolítico `npm test` excedeu 300 s; os mesmos arquivos foram executados em lotes completos com Node test runner.
- [ ] `cargo fmt --check`, `cargo test` e build Rust para Windows — pertencem à worktree Rust separada; não executados nem alterados nesta worktree.
- [x] Build/package desktop Windows x64: `npm run pack` aprovado (electron-builder gerou `dist/win-unpacked`).
- [x] QA estático: `npm run qa` — aprovado, 14 PASS, 0 FAIL, 4 N/A.
- [x] Tokens: `npm run tokens` — 20/20 verificações aprovadas.
- [ ] Captura visual completa: `npm run visual` capturou 9 telas, mas 8 permaneceram ocultas sem estado autenticado/montado; comando saiu com erro. `npm run parity` não tinha capturas do Stitch e avaliou 0 regiões (não é evidência de paridade visual).
- [ ] Teste real em Windows Explorer: arquivo e pasta em todos os quatro comandos.
- [ ] Teste manual do menu interno para todas as ações.
- [ ] Verificar logs, estado de sync, overlays e conteúdo no Telegram após operações reais.

#### Evidências E8
- `npm run check` — aprovado.
- `npm run compile` — aprovado.
- Lotes Node executados sobre índices `0..34`, `35..69`, `70..104`, `105..139`, `140..174`, `175..209`, `210..244`, `245..279`, `280..306`; todos os 307 arquivos foram cobertos. Três skips são testes opcionais de integração/ambiente.
- Após corrigir a fixture de IPC e o rótulo esperado, o lote final `280..306` concluiu com **153/153 aprovados**.
- `npm run pack` — empacotamento Windows x64 aprovado; sem certificado de assinatura configurado, portanto os executáveis não foram assinados.
- `npm run qa` — veredito aprovado para critérios estáticos.
- `npm run tokens` — aprovado; validação visual e comparação com Stitch permanecem incompletas.
- Rust e validação manual no Explorer permanecem explicitamente pendentes, sem interferir na worktree separada.

### E9 — Revisão final
- [x] Revisado o diff semântico desde o baseline: 25 arquivos, todos relacionados às ações de contexto, runtime CFAPI, menus, testes e plano; `git diff --check` aprovado.
- [x] Confirmado que não há alterações de produto fora do escopo. O único arquivo de código restante modificado é `apps/desktop/vendor/televault-cfapi/src/placeholders.rs`, pertencente à worktree Rust separada e deliberadamente não incluído nos commits.
- [x] Checklists E0–E8 atualizados com comandos, contagens e resultados observados.
- [x] Riscos residuais registrados: validação Rust separada, execução manual do Explorer/CFAPI, testes manuais do menu interno e conteúdo real no Telegram.
- [x] Branch confirmada: `fix/windows-native-workthree`; commits locais de implementação registrados abaixo.
- [x] Nenhum push, PR, merge ou deploy realizado.
- [ ] Revisão manual de código morto e aceite operacional final após testes reais no Explorer.

#### Commits locais
- `6aa5608` — contratos, ações contextuais e pin recursivo.
- `724e148` — abertura e navegação no Explorador.
- `6fbd9d5` — integridade por escopo e exclusão segura.
- `22feb5a` — feedback de contexto, deduplicação e acessibilidade.
- `70d9402` — alinhamento de expectativas de labels dos testes.
- `221e208` — distinção entre sincronização solicitada e concluída.

#### Limite de conclusão
E9 permanece parcialmente aberta. A implementação TS/JS e validação automatizada estão aprovadas; o aceite global depende dos testes manuais Windows/Explorer e da validação Rust na worktree correspondente. Não declarar a entrega global concluída antes dessas evidências.

## Critérios globais de aceite

A implementação só será considerada concluída quando:

1. Os quatro comandos nativos `pin`, `unpin`, `sync` e `open` funcionarem para arquivo e pasta.
2. Todas as ações aplicáveis do menu interno funcionarem para arquivo e pasta, com ações incompatíveis ocultadas/desabilitadas corretamente.
3. Operações recursivas alcançarem todos os níveis da árvore sem escapar da SyncRoot.
4. Nenhum arquivo pendente ou conflitante for perdido por pin/unpin/sync/delete.
5. Erros e resultados parciais forem reportados sem falso sucesso.
6. Menus nativo e interno compartilharem a mesma semântica de domínio.
7. Testes automatizados, build e validação real no Explorer forem aprovados.
8. Checklists e evidências estiverem completos.

## Fora do escopo desta entrega

- Share Handler, Copy Hook e Search Handler do Windows Shell, que são extensões COM distintas e não são comandos atuais do menu.
- Novos comandos/IDs visíveis no Explorer.
- Alterações cosméticas amplas na Shell Extension.
- Commit, push, PR, merge ou deploy sem autorização.

## Riscos e mitigação

| Risco | Mitigação |
|---|---|
| Índice não contém item ou está desatualizado | Classificar com índice + metadados/CFAPI e falhar de forma segura se ambíguo |
| Pasta ainda não materializada | Criar somente placeholders necessários antes da ação |
| Arquivos não sincronizados na árvore | Preservar e reportar como ignorados |
| Operações recursivas longas | Progresso, contagens, cancelamento seguro e limites explícitos |
| Sync de pasta dispara upload indevido | Usar serviço de reconciliação por escopo e respeitar journal/estados |
| Exclusão parcial deixa índice divergente | Definir ordem, compensação/reconciliação e relatório por item |
| Menus duplicam regras | Serviços comuns e testes de contrato compartilhados |
| Shell Extension e app fora de versão | Protocolo retrocompatível e validação de versão/capacidade |

## Evidências de execução

| Etapa | Comando/teste | Resultado | Evidência |
|---|---|---|---|
| Baseline | Git status/branch/HEAD | Pendente | — |
| TypeScript | Check do desktop | Pendente | — |
| Unit/integration | Testes de contexto e IPC | Pendente | — |
| Rust | fmt/test/build Windows | Pendente | — |
| Package | Build/package desktop | Pendente | — |
| QA | QA do repositório | Pendente | — |
| Explorer | Teste manual dos quatro comandos em arquivo/pasta | Pendente | — |
| Renderer | Teste manual de todas as ações internas | Pendente | — |

## Estado atual do plano — retificação em 2026-12-20

As evidências detalhadas das etapas E0–E9 acima prevalecem sobre este resumo histórico. Estado atual:

- Implementação TypeScript/JavaScript E1–E7 concluída; E8 automatizada aprovada conforme evidências registradas.
- Branch confirmada: fix/windows-native-workthree; HEAD fb30c8e; git diff --check aprovado.
- Reexecução nesta sessão: 80 testes direcionados aprovados, 0 falhas; npm run compile aprovado.
- npm run check não pôde ser aprovado nesta sessão: electron-builder está ausente na instalação local, causando TS2307 em build/afterPack.ts. Revalidar após restaurar dependências.
- A única alteração no working tree é apps/desktop/vendor/televault-cfapi/src/placeholders.rs, pertencente à worktree Rust separada. Não foi editada, testada, staged ou commitada.
- Rust fmt/test/build, validação real no Windows Explorer/CFAPI, menu interno autenticado, overlays e conteúdo real no Telegram permanecem pendentes.
- Captura visual/paridade continua inconclusiva.
- Não houve push, PR, merge ou deploy.

Próxima etapa: aceite operacional no Windows e validação Rust na worktree proprietária. A entrega global permanece aberta até essas evidências.

### Atualização da retomada — correção do harness visual (2026-12-20)

- Causa raiz do G11 identificada em `apps/desktop/scripts/visual-capture.js`: `installFakeApi` criava um `Proxy`, mas o retornava sem atribuí-lo a `window.api`. O valor de retorno de `page.addInitScript` não substitui a bridge no renderer; métodos IPC não simulados ficavam ausentes e a inicialização da aplicação interrompia antes de renderizar as telas.
- Correção: o `Proxy` agora é atribuído diretamente a `window.api`; a captura também espera uma tela inicial ficar visível antes de acionar a navegação. O script aceita `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` como caminho alternativo de Chromium.
- Correção equivalente de configuração aplicada a `scripts/token-conformance.js`, para permitir executar a medição de estilos com o navegador Chromium compatível disponível no host.
- Navegador usado nesta validação: Microsoft Edge em `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`, informado por variável de ambiente. Nenhum download do Chromium foi necessário.
- `npm run visual`: **9/9 telas visíveis e capturadas** (entrar-no-telegram, unidade-montada, desbloquear-cofre, arquivos-no-drive, transferencias, sincronizar, opcoes, registro e auditoria).
- `npm run tokens`: **20/20 verificações aprovadas**.
- `npm run qa`: **17 PASS, 0 FAIL, 1 N/A**; G11 e G12 aprovados com 9/9. G18 continua N/A porque não existem frames/regiões Stitch disponíveis; `npm run parity` executou, mas avaliou 0 regiões, portanto não comprova paridade visual.
- Validação funcional direcionada: 8 arquivos de teste, **43 aprovados, 0 falhas** (ações contextuais, handler Shell, classificação/locks, DriveView, hash por escopo, envelope IPC, menu interno e sync preview-only).
- `npm run check`, `npm run compile`, `node --check` nos dois scripts alterados e `git diff --check`: aprovados.
- `npm run pack`: aprovado; Electron Builder gerou `dist/win-unpacked` para Windows x64. Assinatura de código foi ignorada por ausência de certificado configurado.
- Os scripts visuais continuam usando Chromium Playwright por padrão; para este host, repetir com `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` apontando para o Edge instalado.
- Não foram executadas ações destrutivas no cofre nem operações reais de pin/unpin/sync no Explorer. A validação manual Windows/CFAPI e o teste do menu interno autenticado permanecem pendentes.
- Rust permanece intocado e não validado nesta worktree; `cargo fmt --check`, `cargo test` e build Windows devem ser executados na worktree proprietária.
- O arquivo `vendor/televault-cfapi/src/placeholders.rs` continua fora do escopo e não deve entrar no commit.


### Atualização da retomada — 2026-12-20

- Dependências restauradas com `npm ci --ignore-scripts --no-audit --no-fund` (658 pacotes); o lockfile não foi alterado.
- `npm run check` e `npm run compile` executados na raiz/workspace Desktop: ambos aprovados após a restauração das dependências.
- Suíte direcionada de integração: 80 aprovados, 0 falhas.
- `npm run qa` executado em `apps/desktop`: reprovado em G11 porque o manifesto visual existente informa apenas 1/9 telas visíveis. G18 permanece N/A sem regiões Stitch.
- `npm run tokens`/captura visual não puderam ser executados: Chromium do Playwright não está instalado. A tentativa de instalar Chromium excedeu o tempo limite; nenhuma alteração de código foi feita para mascarar essa pendência.
- A alteração em `vendor/televault-cfapi/src/placeholders.rs` continua intocada e fora do escopo desta worktree.

### Retomada de implementação e plano de fechamento — 2026-12-20

#### Baseline desta retomada
- Worktree: `G:\\projetos\\teledrive\\worktrees\\televault-windows-native`.
- Branch: `fix/windows-native-workthree`.
- HEAD inicial: `ee0efd6` (`fix(qa): restore visual capture harness`).
- `git status`: única alteração pré-existente em `apps/desktop/vendor/televault-cfapi/src/placeholders.rs`; arquivo pertence à worktree Rust externa, não foi lido para revisão funcional, editado, testado, staged ou commitado.
- `git diff --check`: aprovado.

#### Implementação desta retomada
- [x] Criar teste de regressão `tests/visual-harness-contract.test.js`.
- [x] Verificar que o fake bridge é instalado em `window.api`, antes da navegação do renderer.
- [x] Verificar que a captura espera a primeira tela visível antes de interagir com os controles de navegação.
- [x] Verificar que captura e conformidade de tokens respeitam `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.
- [x] Manter o comportamento padrão do Playwright quando a variável de ambiente não estiver definida.
- [x] Executar `npm run check` e `npm run compile`.
- [x] Executar 9 arquivos de teste focados: **46 aprovados, 0 falhas** (43 testes funcionais existentes + 3 novos contratos do harness).
- [x] Executar `npm run visual` com Microsoft Edge instalado: **9/9 telas capturadas e visíveis**.
- [x] Executar `npm run tokens`: **20/20 verificações aprovadas**.
- [x] Executar `npm run qa`: **17 PASS, 0 FAIL, 1 N/A**; G11/G12 aprovados (9/9).
- [x] Executar `npm run parity`: ferramenta executou, mas não havia capturas de referência Stitch nem regiões app comparáveis; resultado **0/0**, sem evidência de paridade e não considerado aprovação substantiva.
- [x] `git diff --check` aprovado antes do commit.

#### Comandos reprodutíveis da validação visual no host Windows
Executar em `apps/desktop`:
```powershell
$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
npm run visual
npm run tokens
npm run qa
npm run parity
```
Se o Edge mudar de local ou não estiver instalado, ajustar a variável para um Chromium compatível; não alterar os gates para contornar ausência de navegador ou de referências Stitch.

#### Plano restante — ordem de execução e critérios de aceite
1. **E8.1 — Regressão automatizada local**
   - [x] Contrato do harness coberto por testes.
   - [x] Typecheck, compile, testes focados, captura visual, tokens e QA executados.
   - [ ] Executar novamente a suíte desktop completa em lotes e registrar a contagem final desta revisão; não confundir execução anterior de 307 arquivos com uma execução nesta retomada. Tentativa desta retomada enumerou 308 arquivos e iniciou lotes de 35, mas a execução agregada excedeu 300 s e não produziu resumo global confiável; tratar como inconclusiva e repetir em invocações menores se for necessário fechar este gate.
2. **E8.2 — Paridade visual**
   - [ ] Obter/exportar as capturas de referência Stitch correspondentes às telas atuais.
   - [ ] Confirmar que o manifesto de comparação identifica regiões reais e que `npm run parity` avalia quantidade maior que zero.
   - Critério: comparação não vazia, diferenças documentadas e tolerância aprovada; 0/0 deve continuar sendo N/A.
3. **E8.3 — Validação nativa/Rust (outra worktree)**
   - [ ] Na worktree Rust proprietária: `cargo fmt --check`.
   - [ ] Na worktree Rust proprietária: `cargo test`.
   - [ ] Build do sidecar para Windows x64 e confirmação da versão/binário consumido pelo Desktop.
   - [ ] Testes reais de pin/unpin recursivos, inclusive dirty, conflitos, upload em andamento, symlinks/reparse points e falhas parciais.
   - Restrição: não executar esses comandos nem modificar `vendor/televault-cfapi` nesta worktree.
4. **E8.4 — Aceite operacional Windows**
   - [ ] Em SyncRoot descartável com dados sintéticos: Explorer > pin arquivo e pasta aninhada.
   - [ ] Explorer > unpin arquivo e pasta; comprovar preservação de arquivos dirty/conflitantes.
   - [ ] Explorer > sync arquivo e pasta; comprovar escopo selecionado, lifecycle e resultado parcial.
   - [ ] Explorer > open arquivo e pasta; comprovar navegação/seleção no TeleVault.
   - [ ] Menu interno: abrir, abrir no Explorer, pin, liberar espaço, sync, hash, copiar e excluir; validar confirmação, feedback e erros.
   - [ ] Confirmar overlays Cloud Files, notificações e estado do índice após cada operação.
   - [ ] Confirmar conteúdo remoto/Telegram e integridade após operações; não usar dados reais sem autorização e backup.
5. **E9 — Fechamento**
   - [ ] Revisar diff final e ausência de código gerado/artefatos indevidos.
   - [ ] Confirmar working tree limpa exceto alterações externas explicitamente preservadas.
   - [ ] Consolidar logs, versões, comandos e resultados neste plano.
   - [ ] Não declarar concluído enquanto os itens 2, 3 e 4 não tiverem evidências.

#### Estado ao final desta retomada
- Implementação local do harness e teste de regressão concluídos; validações locais focadas aprovadas.
- G18 continua N/A: faltam referências Stitch.
- Suíte desktop completa precisa ser repetida nesta revisão para fechar E8.1.
- Validação Rust e aceite operacional Explorer/CFAPI não podem ser concluídos nesta worktree; são dependências explícitas de outra worktree e do ambiente Windows com SyncRoot operacional.
- Nenhum push, PR, merge ou deploy foi realizado.

### Atualização da retomada — execução em lotes da suíte desktop (2026-12-20)

#### Baseline e segurança
- HEAD inicial: `289bf37` (`test(qa): guard visual harness initialization`), branch `fix/windows-native-workthree`.
- `git diff --check` aprovado no baseline.
- A única alteração preexistente era `apps/desktop/vendor/televault-cfapi/src/placeholders.rs`, pertencente à worktree Rust separada. Permaneceu intocada e fora de qualquer stage/commit.
- Foram identificados vários processos Node ativos de outras tarefas/worktrees, além de uma instalação Playwright em andamento. Nenhum processo foi encerrado ou sinalizado; a execução integral da suíte foi adiada para evitar concorrência e interferência.

#### Implementação desta retomada
- [x] Criado `apps/desktop/scripts/run-tests-batched.js`: enumera recursivamente testes `*.test.js`, ordena caminhos, divide em lotes configuráveis e executa cada lote em processo Node separado.
- [x] Cada lote usa concorrência limitada a 2, timeout individual de teste configurável (padrão 60 s) e timeout externo por lote (padrão 150 s).
- [x] O runner agrega contagens TAP, interrompe a sequência no primeiro lote com falha/timeout/resumo inválido e grava relatório JSON fora do repositório (por padrão no diretório temporário do sistema).\n- [x] O runner rejeita resumos TAP ausentes, vazios ou com contagens classificadas inconsistentes; um lote sem testes não pode ser contado como aprovado.
- [x] Configuração por ambiente: `TELEVAULT_TEST_BATCH_SIZE`, `TELEVAULT_TEST_BATCH_TIMEOUT_MS`, `TELEVAULT_TEST_TIMEOUT_MS` e `TELEVAULT_TEST_BATCH_REPORT`.
- [x] Adicionado comando `npm run test:batched` no workspace Desktop. O comando padrão `npm test` permanece inalterado.
- [x] Criados 4 testes unitários para particionamento sem perda/duplicação, validação do tamanho do lote, rejeição de suíte vazia e parsing do resumo TAP.

#### Validação realizada
- `node --check` no runner e no teste: aprovado.
- `node --test --test-force-exit --test-concurrency=1 tests/test-batch-runner.test.js`: **5 aprovados, 0 falhas**.
- Smoke test do executor chamando o próprio runner com um lote isolado: **5 testes, 5 aprovados, 0 falhas**; relatório temporário gerado com sucesso.
- Inventário atual: **309 arquivos de teste**, distribuídos em **16 lotes de até 20 arquivos**.
- `git diff --check`: aprovado.
- A suíte completa de 309 arquivos **não foi executada** nesta retomada, pois havia execuções Node concorrentes no host. Não declarar E8.1 aprovada com base apenas no smoke test.

#### Próximas etapas
1. [ ] Quando o host estiver livre, executar `npm run test:batched` na worktree e guardar o relatório JSON gerado; se necessário, reduzir `TELEVAULT_TEST_BATCH_SIZE` para 10.
2. [ ] Investigar e corrigir falhas reais por lote, mantendo a execução limitada e repetível.
3. [ ] Obter capturas Stitch e executar comparação visual com regiões reais (>0); 0/0 continua N/A.
4. [ ] Executar `cargo fmt --check`, `cargo test` e build do sidecar na worktree Rust proprietária, sem mover ou editar código Rust nesta worktree.
5. [ ] Realizar aceite operacional em SyncRoot descartável no Explorer e menu interno, documentando overlays, estados, resultados parciais e integridade remota.
6. [ ] Revisar diff final e consolidar evidências antes do fechamento E9.

#### Atualização da retomada — auditoria de continuidade (2026-12-20)

##### Baseline revalidado
- Branch: `fix/windows-native-workthree`.
- HEAD: `69034e3 test(qa): validate batched TAP summaries`.
- `git diff --check`: aprovado.
- Working tree: somente `apps/desktop/vendor/televault-cfapi/src/placeholders.rs` modificado; pertence à worktree Rust externa e permanece intocado, fora do stage e fora de commits.
- Inventário independente por PowerShell: **309 arquivos `*.test.js`** em `apps/desktop/tests`.
- O runner continua configurado para lotes de 20 por padrão (16 lotes), concorrência 2, timeout individual 60 s e timeout externo por lote 150 s.

##### Condição operacional observada
- Há múltiplos processos Node ativos simultaneamente em diferentes worktrees, incluindo execuções de testes gerais, testes focados, TypeScript e instalação do Chromium Playwright.
- Processos observados na worktree atual incluem a instalação Playwright e seu processo de download. Não foram encerrados, sinalizados ou modificados.
- **E8.1 não foi iniciada nesta retomada**: executar outra bateria enquanto o host está ocupado poderia competir por CPU/IO e produzir falsos timeouts. A suíte integral de 309 arquivos continua pendente; os 5 testes unitários do runner e o smoke isolado anteriormente registrados não substituem essa evidência.

##### Revisão estática do runner
- Revisados `scripts/run-tests-batched.js` e `tests/test-batch-runner.test.js`.
- O runner enumera recursivamente, ordena os caminhos, rejeita inventário vazio, limita concorrência/timeout, exige resumo TAP completo e consistente, interrompe no primeiro lote inválido e grava relatório fora do repositório.
- Nenhuma falha de implementação foi confirmada nesta revisão estática; não foi alterado código de produção nem o runner.
- `package.json` mantém `test:batched` como compile seguido pelo executor, sem alterar o comando padrão `npm test`.

##### Próximas ações
1. [ ] Aguardar o término natural das execuções concorrentes e da instalação Playwright; reconsultar processos antes de executar testes.
2. [ ] Executar `npm run test:batched` (compile + 16 lotes) e guardar o relatório JSON; se necessário, reduzir o tamanho do lote para 10.
3. [ ] Corrigir falhas reproduzíveis por lote e repetir os lotes afetados; só marcar E8.1 após relatório completo.
4. [ ] Obter referências Stitch e executar paridade com regiões reais (>0); 0/0 permanece N/A.
5. [ ] Validar Rust somente na worktree proprietária e realizar aceite operacional Windows/CFAPI em SyncRoot descartável.
6. [ ] Consolidar evidências e revisar E9; não declarar o projeto concluído antes de E8.2–E8.4.

##### Estado ao final desta auditoria
- Nenhuma alteração de implementação foi necessária ou segura enquanto o host permanece concorrido.
- Esta atualização documental registra a condição observada e a sequência de retomada; o gate de suíte completa permanece aberto.
- Nenhum push, PR, merge ou deploy foi realizado.

### Atualização da retomada — segunda verificação de concorrência (2026-12-20)

- HEAD observado no início: `c2e8f67`; `git diff --check` aprovado.
- Inventário repetido independentemente: **309 arquivos `*.test.js`**.
- A consulta ao host encontrou novamente múltiplos processos Node ainda vivos: testes gerais, testes direcionados, verificações TypeScript e `playwright install chromium` com subprocesso de download.
- A instalação Playwright continua ativa na worktree atual. Não foi encerrado nenhum processo, inclusive os pertencentes a outras worktrees.
- E8.1 segue bloqueada por concorrência; não iniciar `npm run test:batched` até que as execuções concorrentes terminem naturalmente. A próxima retomada deve repetir a consulta de processos imediatamente antes da execução.
- Não foi identificado defeito adicional no runner nem uma alteração de implementação segura e independente que pudesse fechar os gates restantes nesta sessão.
- Estado Git após a auditoria: somente `apps/desktop/vendor/televault-cfapi/src/placeholders.rs` permanece modificado, preservado e não staged; a atualização deste plano é a única alteração própria.
- Próximos gates permanecem E8.1 (309 testes), E8.2 (referências Stitch e regiões >0), E8.3 (validação na worktree Rust proprietária), E8.4 (aceite operacional Windows/CFAPI) e E9 (revisão final).

### Atualização da retomada — inventário dos artefatos visuais (2026-12-20)

- O inventário de `apps/desktop/.visual` encontrou 9 capturas PNG de telas do próprio aplicativo e um `manifest.json` com as telas visíveis.
- O manifesto descreve geometria de alguns elementos da captura, mas não fornece referências de design Stitch nem regiões de comparação de referência.
- `apps/desktop/.visual/parity.json` registra `total: 0`, `failed: 0`, `screens: 0`. Portanto, a execução anterior de paridade continua sem comparação efetiva; não equivale a 0 diferenças nem aprovação.
- Não foram encontrados arquivos locais nomeados como referência/baseline Stitch no inventário pesquisado; não se deve fabricar imagens de referência a partir das próprias capturas do produto.
- A condição dos processos permanece impeditiva: múltiplos testes Node em execução e instalação Chromium Playwright ativa. E8.1 não foi iniciada.
- Nesta retomada foi identificado e corrigido um falso positivo de UX/CLI no gate visual: `visual-compare.js` agora classifica explicitamente zero regiões como `N/A`, imprime instrução para fornecer referências Stitch e termina com código 2. A QA gate G18 já tratava `total=0` como N/A; a correção alinha a saída direta de `npm run parity` com esse contrato.
- Extraída a função pura `parityOutcome(total, failures)` e adicionados testes de regressão para os três estados: nenhuma região, sucesso medido e falha medida.
- O inventário após adicionar o teste de regressão passou de 309 para **310 arquivos `*.test.js`**. O histórico de 309 permanece nas entradas anteriores como registro fiel daquelas execuções; E8.1 agora deve cobrir 310 arquivos em 16 lotes (último lote ajustado conforme inventário).
- Validação dinâmica do novo teste ficou deliberadamente adiada porque o host ainda está executando diversas suítes Node e a instalação Chromium; não iniciar mais processos Node nesta condição. Revisão estática e `git diff --check` foram aprovados antes do commit.
- O próximo trabalho implementável depende de insumos externos: janela sem concorrência para E8.1 e exportação/fornecimento das referências Stitch para E8.2.

### Retomada de execucao — 2026-12-20 (auditoria de concorrencia)

#### Baseline observado
- Worktree: G:\projetos\teledrive\worktrees\televault-windows-native.
- Branch: fix/windows-native-workthree.
- HEAD: 5ea6138 docs: update desktop test inventory to 310.
- git diff --check: aprovado.
- Working tree: somente apps/desktop/vendor/televault-cfapi/src/placeholders.rs modificado; arquivo pertence a worktree Rust externa e permanece intocado e fora do stage.

#### Validacao e bloqueio atual
- Inspecao identificou 44 processos Node/npm/Playwright, incluindo suites em diferentes worktrees e instalacao Playwright.
- Nenhum novo teste, build, compilacao ou instalacao foi iniciado para evitar concorrencia e interferencia em outras worktrees.
- visual-compare-outcome.test.js, npm run parity e npm run test:batched continuam pendentes de validacao dinamica.
- Inventario conhecido: 310 arquivos de teste; recontar antes da execucao completa.

#### Proximas acoes
1. Aguardar o encerramento natural dos processos ativos e revalidar o host.
2. Executar teste isolado visual-compare-outcome.test.js.
3. Validar npm run parity; zero regioes Stitch deve resultar em N/A com exit code 2, nunca aprovacao.
4. Executar npm run test:batched, corrigir falhas reais e registrar resumo TAP/JSON.
5. Obter referencias Stitch oficiais em .visual/stitch.
6. Executar validacao Rust somente na worktree proprietaria e aceite operacional em SyncRoot descartavel/autorizada.
7. Preservar placeholders.rs; nao fazer push, PR, merge ou deploy.

### Retomada — 2026-12-20 (auditoria após bf6fbc5)

#### Estado revalidado
- Worktree: `G:\\projetos\\teledrive\\worktrees\\televault-windows-native`.
- Branch: `fix/windows-native-workthree`.
- HEAD: `bf6fbc5` (`docs: record validation concurrency blockers`).
- `git status --short --branch`: somente `apps/desktop/vendor/televault-cfapi/src/placeholders.rs` modificado.
- O diff desse arquivo é amplo (2.606 linhas afetadas) e pertence à worktree Rust externa. Não foi alterado, staged, testado nem incluído em commit; deve permanecer preservado.
- `git diff --check`: aprovado.
- Inventário de processos no host: 63 processos `node` e 33 processos `msedge` ativos. A concorrência continua elevada; nenhum teste, build, compilação ou instalação foi iniciado nesta retomada.

#### Decisão de execução
- Não há alteração funcional TypeScript/JavaScript própria e segura para implementar enquanto o host está ocupado e as dependências E8.1/E8.2 continuam sem insumos completos.
- Não executar `npm run test:batched`, `npm run parity`, `npm run visual` ou `npm run tokens` até a liberação do host.
- Não executar comandos Rust nesta worktree; a alteração Rust continua pertencendo a outro contexto.
- O único commit seguro nesta retomada é documental: registrar a auditoria e manter as pendências explícitas. Não criar commit contendo `placeholders.rs`.

#### Próximo ciclo executável
1. Recontar processos e iniciar validação somente quando não houver suítes concorrentes.
2. Executar isoladamente `visual-compare-outcome.test.js`; validar `npm run parity` e confirmar que 0 regiões Stitch gera N/A/exit code 2.
3. Executar `npm run test:batched` para os 310 testes (recontar antes), guardar o relatório JSON e corrigir falhas reais.
4. Obter referências Stitch oficiais para E8.2.
5. Validar Rust na worktree proprietária e executar aceite operacional em SyncRoot descartável/autorizada.
6. Fechar E9 apenas com evidências reais; preservar `placeholders.rs` e não fazer push, PR, merge ou deploy.

#### Resultado desta retomada
- Nenhuma alteracao funcional propria foi identificada como segura enquanto o host permanece ocupado.
- Esta nota registra o bloqueio observado; E8 e E9 permanecem abertas.

### Retomada — 2026-12-20 (revalidacao apos 0b7a3f6)

#### Estado observado
- Branch: fix/windows-native-workthree.
- HEAD inicial desta retomada: 0b7a3f6 docs: refresh Windows native validation plan.
- git diff --check: aprovado.
- Processos Node/npm/Playwright identificados: 40; incluem execucoes de testes em worktrees distintas e instalacao do Chromium.
- Working tree contem somente apps/desktop/vendor/televault-cfapi/src/placeholders.rs como alteracao nao commitada. O diff e extenso (2.606 linhas afetadas) e pertence a worktree Rust externa; nao foi lido funcionalmente, alterado, staged, testado ou commitado.

#### Revisao estatica dos gates
- run-tests-batched.js enumera arquivos *.test.js recursivamente, ordena, executa lotes sequenciais com processos Node separados, valida resumo TAP e grava relatorio JSON. Nenhuma falha estaticamente demonstrada nesta revisao; a execucao permanece pendente.
- visual-compare.js retorna not-applicable quando total=0; o comportamento precisa de validacao dinamica isolada e de npm run parity.
- O inventario historico e 310 arquivos; recontar imediatamente antes da bateria completa.

#### Bloqueios e plano de execucao
1. Nao iniciar testes, builds ou instalacoes enquanto os processos concorrentes estiverem ativos.
2. Quando o host estiver livre, executar visual-compare-outcome.test.js isoladamente.
3. Executar npm run parity e confirmar N/A com exit code 2 enquanto faltarem referencias Stitch oficiais.
4. Executar npm run test:batched, confirmar inventario, guardar JSON e corrigir falhas reais.
5. Receber/exportar referencias Stitch oficiais em apps/desktop/.visual/stitch para comparacao efetiva.
6. Validar Rust exclusivamente na worktree proprietaria; executar aceite operacional com SyncRoot descartavel/autorizada.
7. Fechar E9 somente com evidencias de E8.1–E8.4. Preservar placeholders.rs; sem push, PR, merge ou deploy.

#### Resultado desta retomada
- Nao foi identificada alteracao funcional TS/JS segura que possa ser implementada sem executar validacoes concorrentes ou sem os insumos Stitch/Rust/Explorer.
- E8.1, E8.2, E8.3, E8.4 e E9 permanecem abertas.

### Revisão de código e validação do sidecar — 2026-12-21

#### Autorização e escopo
- Nesta retomada, o usuário solicitou explicitamente análise, code-review e commit das alterações presentes. A autorização foi aplicada somente ao diff atual de `placeholders.rs` e ao binário sidecar correspondente; não altera a regra geral de propriedade da outra worktree Rust.
- O catálogo de skills instalado nesta sessão não contém uma skill de planos. Esta atualização segue a estrutura e os critérios já existentes neste plano mestre.

#### Revisão e correção
- O diff inicial tinha 2.606 linhas afetadas por diferenças de finais de linha; `git diff --ignore-space-at-eol` isolou 52 linhas funcionais no arquivo Rust.
- A mudança identifica symlinks e qualquer atributo `FILE_ATTRIBUTE_REPARSE_POINT`, rejeita uma raiz reparse e não percorre reparse points descendentes.
- Code-review identificou que os descendentes ignorados não eram contabilizados, permitindo resultado aparentemente completo. Corrigido: `collect_subtree` agora retorna a contagem de reparse points ignorados; `hydrateRecursive`, `dehydrateRecursive` e `getDiskAllocationStats` expõem `skippedCount`.
- O teste Windows agora exige a criação do symlink, verifica a travessia aninhada, confirma `skippedCount == 1` e verifica a rejeição de uma raiz reparse.

#### Validação executada
- `cargo test`: **44 aprovados, 0 falhas** no host Windows; inclui o teste de reparse point.
- `cargo build --release`: aprovado.
- O artefato release foi copiado para `apps/desktop/vendor/televault-cfapi/bin/televault-cfapi.exe`, conforme o gate local do sidecar.
- `cargo fmt --check`: **não aprovado**. O rustfmt reporta divergências preexistentes em múltiplos módulos do crate, não apenas no diff desta revisão. Não foi executada formatação global para evitar alterações alheias ao escopo.
- `git diff --check`: aprovado.

#### Riscos residuais e próximos gates
- A enumeração ainda usa caminhos e `symlink_metadata` antes de abrir os itens; permanece uma janela TOCTOU se um diretório/arquivo for substituído por reparse point entre a inspeção e a operação. A defesa completa exige travessia e revalidação baseadas em handles/identidade antes de pin/hydrate/dehydrate. Não declarar o hardening TOCTOU concluído.
- A cobertura adicionada exercita symlink de arquivo; junctions e symlinks de diretório ainda precisam de teste operacional dedicado.
- E8.3 permanece parcialmente aberta: testes e build do crate passaram neste checkout, mas ainda faltam validação de SyncRoot real, dirty/conflicts/upload em andamento, junctions/reparse points e confirmação operacional do binário carregado pelo Desktop.
- E8.1 (suíte Node completa), E8.2 (referências Stitch), E8.4 (aceite operacional completo) e E9 permanecem abertas.
- Nenhum push, PR, merge ou deploy foi realizado.

### Continuação — transparência de inventário parcial de cache (2026-12-21)

#### Problema identificado
- O sidecar getDiskAllocationStats agora retorna skippedCount quando encontra reparse points. O consumidor de estatísticas públicas (getSidecarCacheStats/CfApiRuntime.getCacheStats) anteriormente descartava esse campo e expunha total/quantidade sem indicar que a enumeração era parcial.
- O coletor de candidatos de eviction também registrava apenas a quantidade de arquivos observados, sem sinalizar que o inventário omitiu entradas.

#### Implementação
- getSidecarCacheStats agora retorna skippedCount e statsComplete; a completude é falsa quando o sidecar está indisponível ou quando algum reparse point foi ignorado.
- O contrato público NativeMountController.getCacheStats expõe esses campos como opcionais para preservar compatibilidade com implementações existentes (rclone e controladores de teste).
- CfApiRuntime.getCacheStats propaga o contrato atualizado.
- collectEvictableEntries registra explicitamente inventário parcial no log quando skippedCount > 0; a lista de candidatos permanece limitada aos arquivos efetivamente observados.
- Teste de regressão cobre inventário parcial, inventário completo e sidecar indisponível.

#### Validação
- npm run compile: aprovado.
- node --test --test-force-exit --test-concurrency=1 tests/cfapi-runtime-wiring.test.js: 20 aprovados, 0 falhas.
- node --test --test-force-exit --test-concurrency=1 tests/cache-dehydration-after-transfer.test.js tests/cfapi-runtime-wiring.test.js: 33 aprovados, 0 falhas.
- git diff --check: aprovado.

#### Pendências
- TOCTOU na enumeração/abertura dos itens continua aberto; não foi aplicada uma refatoração de handles sem desenho e testes específicos para Windows Cloud Files.
- E8.1 (suíte desktop completa), E8.2 (referências Stitch), E8.3 (aceite operacional adicional) e E8.4 (SyncRoot/Explorer real) continuam pendentes; E9 não pode ser fechado.
- A validação após o endurecimento final está registrada na seção seguinte: compile e 33 testes focados aprovados; a etapa foi commitada após essa revalidação.

### Revisão de código e validação final do contrato de estatísticas (2026-12-21)

#### Achados da revisão
- A primeira revisão identificou que converter skippedCount com Number(...) podia transformar ausência, texto ou valores inválidos em zero e permitir falso statsComplete=true.
- A validação de totalAllocatedBytes também aceitava valores coercíveis (por exemplo, string numérica ou null) como números válidos.
- Corrigido com validação estrita: skippedCount precisa ser inteiro seguro, numérico e não negativo; totalAllocatedBytes precisa ser número finito e não negativo. Resposta ausente, sem hydratedFiles array, sem skippedCount ou com qualquer campo inválido permanece incompleta.
- collectEvictableEntries agora registra completude desconhecida quando o sidecar não fornece skippedCount válido, em vez de sugerir inventário completo.
- O contrato TypeScript continua opcional em NativeMountController para manter compatibilidade com controladores que ainda não fornecem esses metadados; o adaptador CFAPI, porém, sempre devolve os campos normalizados.

#### Validação após a correção
- npm run compile em apps/desktop: aprovado.
- node --test --test-force-exit --test-concurrency=1 tests/cfapi-runtime-wiring.test.js: 20 aprovados, 0 falhas.
- node --test --test-force-exit --test-concurrency=1 tests/cache-dehydration-after-transfer.test.js tests/cfapi-runtime-wiring.test.js: 33 aprovados, 0 falhas.
- Regressões cobrem inventário parcial, completo, sidecar indisponível, resposta vazia, skippedCount ausente/textual/negativo e totalAllocatedBytes textual/nulo.
- A validação focada foi executada sem processos Node/npm concorrentes detectados.

#### Revisão de escopo e pendências
- Nenhum achado bloqueador permanece no diff desta etapa após a correção fail-closed.
- E8.1 (suíte desktop completa), E8.2 (referências Stitch), E8.3 (validação nativa/sidecar e cenários operacionais adicionais), E8.4 (SyncRoot/Explorer real) e E9 continuam abertos. Os testes focados aprovados não substituem esses gates.
- A skill específica de planos não está instalada/disponível no catálogo desta sessão; o plano mestre existente foi atualizado mantendo sua estrutura e histórico.

### Retomada — auditoria estática e concorrência do host (2026-12-21)

#### Baseline
- Branch: fix/windows-native-workthree.
- HEAD: 78f0f20 (fix(cfapi): expose partial cache inventory status).
- Working tree inicialmente limpa; git diff --check aprovado.
- Inventário atual confirmado por PowerShell: 310 arquivos *.test.js em apps/desktop/tests.

#### Concorrência e decisão operacional
- O host está executando uma bateria npm test:rclone, incluindo os processos filhos da suíte desktop, além de testes upload-concurrency-p0 e serviços Node de ferramentas conectadas.
- Nenhum processo foi interrompido e nenhuma nova compilação, suíte, instalação ou teste foi iniciado nesta retomada.
- E8.1 permanece bloqueada até as suítes concorrentes terminarem naturalmente; reconsultar processos imediatamente antes de executar qualquer teste.

#### Auditoria estática
- Revisados run-tests-batched.js e test-batch-runner.test.js: enumeração recursiva e ordenada, lotes sem sobreposição, concorrência interna limitada a 2, timeouts por teste/lote, validação de resumo TAP, interrupção em lote inválido e relatório JSON. Nenhum defeito reproduzível foi confirmado na leitura estática.
- Revisados visual-compare.js e visual-compare-outcome.test.js: zero regiões resulta em not-applicable e exit code 2; somente comparações reais podem resultar em aprovação.
- Revisado qa-gate.js: G18 trata parity sem regiões como N/A, sem converter ausência de comparação em aprovação.
- O diretório apps/desktop/.visual/stitch não existe nesta worktree. Portanto E8.2 não pode avançar até receber/exportar as referências oficiais; não fabricar baselines a partir das capturas do próprio app.
- O pacote desktop mantém test:batched como compile seguido do runner; npm test e test:rclone permanecem inalterados.

#### Próxima sequência
1. Aguardar término natural de npm test:rclone e testes concorrentes; confirmar ausência de suítes/builds ativos.
2. Executar primeiro visual-compare-outcome.test.js e npm run parity; confirmar N/A/exit 2 enquanto não houver Stitch.
3. Executar npm run test:batched para os 310 arquivos e preservar o relatório JSON; corrigir somente falhas reproduzíveis.
4. Obter referências Stitch oficiais para E8.2.
5. Manter validação Rust na worktree proprietária e realizar o aceite operacional E8.3/E8.4 em SyncRoot descartável/autorizada.
6. Não fechar E9 sem evidências dos gates E8.1–E8.4.

#### Resultado
- Nenhuma alteração funcional foi feita nesta retomada: o host concorrido impede validação dinâmica e a auditoria estática não demonstrou defeito que justifique uma mudança sem testes.
- Nenhum commit adicional, push, PR, merge ou deploy foi realizado.

### Code-review e reconciliação do estado — 2026-12-21 (HEAD 98674c5)

#### Escopo revisado
- Revisado o commit HEAD `98674c5c2cab7f7bcf87eb4c961bcd4991718f28`: alteração exclusivamente documental em `plans/dehydrate-recursive-explorer.md`, com 32 linhas adicionadas.
- O conteúdo registra corretamente a auditoria estática anterior, o bloqueio de concorrência e os gates ainda abertos. Não há código de produção ou teste alterado nesse commit.
- A nota de baseline HEAD 78f0f20 descreve o estado no início daquela retomada, antes do commit documental 98674c5; o HEAD atual foi revalidado separadamente nesta revisão.

#### Estado revalidado
- Branch: `fix/windows-native-workthree`.
- HEAD: `98674c5` (`docs: record current desktop validation blockers`).
- Working tree limpa; `git diff --stat` vazio e `git diff --check` sem apontamentos.
- Foram encontrados processos Node de suítes concorrentes, incluindo `npm test:rclone`, execução geral de testes desktop e testes focados de concorrência/upload, além de serviços Node conectados.
- Nenhum processo foi interrompido e nenhuma nova suíte/build/instalação foi iniciada.

#### Resultado do code-review
- Nenhum achado de código novo: o commit revisado contém apenas documentação.
- Nenhuma alteração funcional ou documental adicional estava pendente no working tree antes desta atualização.
- Não há base segura para um commit de código nesta retomada; a atualização deste registro será o único delta documental.
- Skill específica de planos: não instalada/disponível no catálogo consultado. Mantida a estrutura do plano mestre existente.
- E8.1, E8.2, E8.3, E8.4 e E9 permanecem abertas. Próxima ação: aguardar a liberação natural do host, revalidar processos e então executar os gates dinâmicos na sequência já definida.
- Sem push, PR, merge ou deploy.

### Continuação autorizada — revalidação dos bloqueios E8 (2026-12-21)

#### Estado observado antes de retomar os testes
- HEAD inicial: `211cbb3`; branch `fix/windows-native-workthree`; working tree limpa.
- `git diff --check` aprovado.
- Inventário recontado: 310 arquivos `*.test.js` em `apps/desktop/tests`.
- Foram encontrados 20 processos Node relevantes no host. Entre eles há duas execuções gerais de testes desktop, `npm test:rclone`, testes de upload concorrente e processos filhos de testes. Serviços Node de ferramentas também estão ativos.
- O host continua concorrido. Nenhum processo foi encerrado e nenhum teste, build ou instalação foi iniciado nesta retomada.
- `apps/desktop/.visual/stitch` continua ausente; E8.2 permanece bloqueada por falta das referências oficiais.
- Confirmados os scripts disponíveis: `test:batched` (compile + runner), `parity`, `qa`, `visual` e `tokens`. A existência dos scripts não equivale a validação executada.

#### Decisão e próxima execução
1. Aguardar o término natural das suítes concorrentes e reconsultar processos.
2. Com o host livre, executar `visual-compare-outcome.test.js` isoladamente e depois `npm run parity`; sem Stitch, o resultado correto continua N/A/exit 2.
3. Executar `npm run test:batched` com o inventário recontado, guardar o JSON e tratar falhas reproduzíveis.
4. Solicitar/obter as referências oficiais Stitch; não gerar baselines substitutos.
5. Avançar E8.3/E8.4 somente com a worktree e o ambiente Windows/SyncRoot adequados, preservando o limite de propriedade do código Rust.
6. Não declarar E9 concluída sem evidências dos gates E8.1–E8.4.

#### Resultado desta retomada
- Não houve alteração de código; a execução dinâmica permanece bloqueada por concorrência verificável e E8.2 permanece sem insumo externo.
- Esta atualização documental será commitada isoladamente. Nenhum push, PR, merge ou deploy.

### Plano detalhado da E8.1 — suíte completa do Desktop (2026-12-21)

- Criado `plans/e8-1-full-desktop-test-suite.md` com escopo, pré-condições, gates, comandos, tratamento de falhas/timeouts, critérios quantitativos, riscos e checklist operacional.
- A etapa cobre a liberação segura do host, baseline Git/inventário, teste isolado do harness, compilação, execução sequencial em lotes, análise/correção de falhas, repetição integral e registro das evidências.
- Parâmetros conhecidos do runner: lote padrão 20, timeout por lote 150 s, timeout por teste 60 s e concorrência 2; o plano recomenda iniciar com lotes de 10 para facilitar isolamento, sem reduzir cobertura.
- Inventário histórico: 310 arquivos `*.test.js`; precisa ser recontado antes da execução. O total TAP de testes será obtido do relatório, não inferido do número de arquivos.
- Estado observado nesta elaboração: branch `fix/windows-native-workthree`, HEAD `07b9aa3`; não foram vistos arquivos modificados no status reportado.
- Bloqueio atual: há processos de `npm run test:rclone`, suites Node gerais e testes focados de concorrência/upload ativos. Nenhum processo foi encerrado e nenhum novo teste/build/instalação foi iniciado.
- E8.1 permanece **planejada e bloqueada**, não executada nem aprovada. Próxima ação: aguardar o término natural dos processos relevantes e iniciar pela Fase 0 do plano detalhado.
- Nenhum push, PR, merge ou deploy realizado.
