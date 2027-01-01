# Plano de correção e integração — PR #283 (integridade da sincronização CFAPI)

**Data:** 01/01/2027
**Branch:** `fix/sincronizacao-cfapi-integridade`
**Base:** `origin/develop` (`73a1c4b5e2e9acf7143303d897feb2f2c9f095c6`)
**PR:** https://github.com/saulobraine/TeleVault/pull/283

## Diagnóstico

A PR contém 25 arquivos alterados em renderer, CFAPI, engine, Telegram e testes. A CI Node 22 e Node 24 falhou no mesmo teste existente: `tests/transport-lane-hygiene.test.js:199`, com `lastBackupMsgId` observado em 100 quando o teste esperava 101.

A causa foi reproduzida localmente. `engine-ops.ts` agora confirma a publicação exigindo `verify.msgId === newMsgId`, além de `verify.same`. O contrato real `FindIndexResult` exige `msgId: number`, e `findLatestIndex()` retorna `{ msgId: best.id, same: true }` quando o índice já é o publicado. O fixture do teste retornava somente `{ same: true }`, portanto não representava mais o contrato real e fazia a confirmação fail-closed corretamente abortar o commit do ID.

A correção legítima é ajustar somente o mock para ecoar o `knownMsgId` recebido: `{ msgId: knownMsgId, same: true }`. Isso preserva a asserção funcional de que a segunda passagem suja é executada e que o novo ID 101 só é salvo após confirmação remota. Não se remove nem enfraquece a verificação de segurança.

## Comportamento de referência

- `runBackupNow()` coalesce chamadas concorrentes e executa a passagem de acompanhamento quando `_backupDirty` foi marcado.
- `executeBackupPass()` não avança `lastBackupMsgId` nem grava a base sem confirmação do índice recém-publicado.
- A confirmação deve corresponder ao `newMsgId` exato; resultado sem ID, divergente ou ausente falha fechado.
- O índice anterior e suas partes permanecem preservados até confirmação.
- A sincronização CFAPI, UI de arquivos, estados de conflito, tray e montagem nativa mantêm seus contratos atuais.

## Dependências e conflitos

- Dependências npm do workspace `apps/desktop` e compilação TypeScript.
- PR atualmente sem conflitos Git (`MERGEABLE`); CI falhou por fixture de teste incompatível com o contrato atualizado.
- Mudança de teste limitada ao mock do teste `runBackupNow`; nenhuma mudança na lógica de confirmação.

## Etapas

1. Atualizar referências e confirmar estado da PR/branch. **Concluída.**
2. Reproduzir a falha Node 22/24 localmente. **Concluída:** teste direcionado falhou com `100 !== 101`.
3. Confirmar o contrato de `FindIndexResult.msgId` e o retorno real de `findLatestIndex()`. **Concluída.**
4. Corrigir o mock para retornar o ID confirmado, sem enfraquecer asserções. **Concluída.**
5. Executar compilação e teste direcionado. **Concluída:** após atualizar a base com o merge da PR #286, TypeScript compilou e o teste direcionado passou (1/1).
6. Executar suíte integral e QA após incorporar a PR #285; **Concluída:** 2.336 pass, 0 fail, 6 skips; QA 21/21; protótipos 424/424; tokens 252/252; capturas 17/17; 0 erros de console/renderer.
7. Atualizar a PR e acompanhar Node 22, Node 24 e Linux até todos verdes. **Concluída:** CI da PR #283 aprovado nos três jobs.
8. Integrar somente com CI verde e mergeabilidade limpa. **Concluída:** PR #283 integrada em `develop` pelo merge `b5f80489` em 01/01/2027.
9. Validar os fluxos críticos pós-merge. **Concluída:** CI pós-merge aprovado; revisão complementar identificou e corrigiu a apresentação visual do popup de divergências nesta alteração subsequente.

## Critérios de aceitação

- Teste `runBackupNow executes dirty follow-up pass even when first pass throws` passa e ainda exige duas tentativas, `lastBackupMsgId === 101`, um `saveConfig` e `_backupDirty === false`.
- `npm run check`, suíte integral, QA e testes de integração relevantes passam.
- CI Node 22, Node 24 e Linux verde.
- Confirmação remota continua exigindo `msgId` correspondente; não relaxar o fail-closed.
- Nenhum comportamento de sincronização, backup, UI ou montagem CFAPI é perdido.

## Evidências

- CI inicial da PR #283: Node 22 e Node 24 falharam no teste de acompanhamento; Linux passou.
- Após a correção, a PR foi atualizada e a base `develop` mais recente (merge da PR #286, SHA `af91d84`) foi incorporada por merge commit `chore(sync): atualizar base da PR #283 com develop`, sem conflitos.
- Reprodução local antes da correção: teste direcionado falhou (`100 !== 101`).
- Após corrigir o fixture para refletir `FindIndexResult.msgId`, compilação e teste direcionado passaram (1/1), também após integrar a base `af91d84`.
- `npm run qa` executado após a integração da PR #286: 21/21 gates aprovados, 424/424 casos de protótipo, 252/252 tokens, 17/17 capturas e 0 erros de console/renderer.
- QA visual inicialmente detectou o fixture `driveSyncState()` em modo `rclone`, embora o controle de Drive Sync seja corretamente restrito ao modo CFAPI. O fixture foi ajustado para simular uma montagem CFAPI, sem alterar o gate nem a lógica de produção.
- Após o ajuste do fixture, `npm run visual` capturou 17/17 estados e `npm run qa` aprovou 21/21 gates, 424/424 casos de protótipo e 252/252 tokens, sem erros de console/renderer.
- Suíte integral antes da atualização da base: 2.335 pass, 0 fail, 6 skips (job 6fec539e43ca).
- Suíte integral após incorporar develop com a PR #286: 2.335 pass, 0 fail, 6 skips (job local b47ee7790750).
- Contrato: `FindIndexResult.msgId` é obrigatório em `apps/desktop/src/telegram/protocol.ts`.
- Implementação: `findLatestIndex()` retorna `msgId` ao produzir `same: true`.

- Suíte integral após incorporar PR #285: 2.336 pass, 0 fail, 6 skips (job local 02107f0478d1).
- QA após PR #285: 21/21 gates; protótipos 424/424; tokens 252/252; capturas 17/17; zero erros de console/renderer (job eef0dadec721).

## Rollback e segurança

A alteração limita-se ao fixture de teste e a este plano. Se o teste continuar falhando, não publicar nem mergear; investigar o fluxo de `runBackupNow` e a confirmação remota. Não alterar a lógica fail-closed para acomodar mocks incompletos.

## Registro de integracao da PR #285

A PR #285 foi integrada em develop (merge SHA 73a1c4b5) e incorporada nesta branch por merge commit chore(sync): integrar atualização de sincronização local. Os arquivos globals.d.ts e index.html foram auto-mergeados sem conflito. A suite completa e a QA estao sendo repetidas sobre a base atualizada.

## Revisão complementar do popup de divergências

- A PR #283 já está integrada em `develop` (merge `b5f80489`); esta revisão é uma correção complementar e não altera a lógica de sincronização/backup.
- O popup `#integrity-details-dialog` recebeu o mesmo acabamento dos diálogos nativos do aplicativo: superfície, borda, raio, sombra e backdrop.
- A lista de divergências agora apresenta cartões com caminho, motivo e ID do Telegram, quebra palavras/caminhos longos e possui rolagem própria limitada em altura.
- O corpo do diálogo também rola quando necessário e o layout adapta largura e espaçamento em telas estreitas.
- Foi adicionado teste de regressão para os seletores de tema, cartões, rolagem e breakpoint responsivo, além do teste existente que verifica os detalhes exibidos.
- Validação complementar: `npm run check` aprovado; `npm run compile` aprovado; `node --test --test-force-exit tests/drive-view.test.js` aprovado (7/7); `npm run tokens` aprovado (252/252); `npm run visual` aprovado (17/17 capturas); `npm run qa` aprovado (21/21 gates, 424/424 protótipos, zero erros de console/renderer); `git diff --check` aprovado.
- A suíte integral `npm test` foi iniciada, mas permaneceu sem encerrar após os testes de flood do H2; a execução local não foi considerada aprovada. A CI da PR complementar será acompanhada para validar a suíte em ambiente limpo.
