# Plano de integração — watcher de scan inicial

**Worktree:** `worktrees/gitops-watcher-race`  
**Branch:** `fix/watcher-initial-scan-create`  
**HEAD auditado:** `7fb3668`  
**PR original:** #227 (encerrada)  
**Substituição conhecida:** PR #245, mergeada em `develop` (`b8712851db9c8bd8c50e255ee043ed8808d5506a`).

## 1. Diagnóstico

A branch contém dois commits exclusivos que alteram:
- `apps/desktop/src/cfapi/watcher.ts` (+47 linhas líquidas);
- `apps/desktop/tests/cfapi-watcher.test.js` (+135 linhas líquidas).

A PR #227 foi encerrada e a correção central foi portada pela PR #245. A implementação atual de `develop` já contém:
- `_baselineSnapshot`;
- `_baselinePendingSession` e buffer de eventos observados durante o baseline;
- `_captureRecursiveBaseline` assíncrono;
- `_finishRecursiveBaseline`, que remove do snapshot os caminhos que chegaram durante o scan e reclassifica eventos como create.

A implementação desta branch chama `_captureBaseline(root)` sincronamente antes de verificar `this._recursive`. Isso faria o modo recursivo percorrer a árvore inteira de forma síncrona e pode reintroduzir bloqueio da thread principal em SyncRoots grandes. Portanto, **não portar o arquivo de produção desta branch por escolha de lado**.

## 2. Diferenças e cobertura adicional

Os testes desta branch adicionam ou reforçam:
1. Arquivo movido para a raiz durante o scan inicial deve ser `create`, não `change`.
2. Arquivo preexistente em subpasta com evento bruto antes do seed deve permanecer `change`.
3. Arquivo movido para subpasta depois do bootstrap, mas antes da listagem da subpasta, deve ser `create`.
4. Arquivo preexistente em subpasta no modo recursivo deve ser `change`.
5. Esperas fixas de 60 ms/2 s são substituídas por polling com teto de 5 s em testes sensíveis à carga.

Os patch-ids dos dois commits desta branch não coincidem exatamente com commits em `origin/develop`. A substituição funcional pela PR #245 está confirmada, mas a cobertura adicional precisa ser comparada caso a caso; não descartar os testes sem essa revisão.

## 3. Plano de execução

1. Comparar cada cenário novo com os testes adicionados pela PR #245 e com o comportamento atual de `develop`.
2. Identificar somente cenários realmente ausentes; não duplicar testes já cobertos.
3. Portar os testes ausentes em uma branch baseada no `origin/develop`, sem copiar a implementação síncrona desta branch.
4. Executar `npm --workspace=apps/desktop run check`, `npm --workspace=apps/desktop run compile` e os testes focados de watcher.
5. Executar a suíte completa e validar Node 22, Node 24 e Linux via CI.
6. Inspecionar o diff e confirmar que o modo recursivo continua usando baseline assíncrono, com eventos concorrentes classificados corretamente.
7. Se todos os cenários já estiverem cobertos em `develop`, documentar a branch como substituída e remover a worktree somente após confirmar que não restou comportamento exclusivo.

## 4. Critérios impeditivos

- Não integrar a chamada síncrona de `_captureBaseline` no caminho recursivo.
- Não aumentar timeouts apenas para ocultar falhas funcionais.
- Não remover testes sem comprovar cobertura equivalente.
- Não mergear se houver perda de eventos create/change, duplicação, falso rename ou regressão no scan recursivo.
- Não remover esta worktree enquanto houver teste ou comportamento exclusivo sem destino documentado.

## 5. Evidências disponíveis

- Worktree limpa no início da auditoria.
- PR #227 encerrada; PR #245 mergeada.
- `git diff origin/develop...HEAD`: duas áreas alteradas (watcher e testes).
- Testes watcher da auditoria anterior: 46/46 aprovados na branch antiga; repetir após qualquer port.
- Nenhuma alteração de código foi feita nesta revisão.
