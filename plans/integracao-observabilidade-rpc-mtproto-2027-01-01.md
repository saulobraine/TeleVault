# Plano de integração — observabilidade de RPC MTProto

**Data:** 01/01/2027
**Branch de integração:** `chore/upload-transport-observability-2027-01-01`
**Base:** `origin/develop` (`e07a8b5bffe73fb69039855bfdef3e9e977a79e8`)
**Commit de origem:** `706ec39` — `feat(upload): adicionar observabilidade das chamadas RPC MTProto`
**Branch de origem preservada:** `fix/upload-transport-resilience-followup` (`706ec396`)

## Diagnóstico

A worktree de origem contém um commit exclusivo, com instrumentação aditiva de fases de upload e RPC MTProto: `local-read`, `lane-acquire`, `sender-resolve`, RPC pendente, timeout e resolução tardia. A instrumentação usa correlation ID efêmero, contadores limitados por owner/DC e não deve registrar caminhos, tokens, sessões ou conteúdo dos arquivos.

A branch de origem está 199 commits atrás de `origin/develop`, mas possui somente um commit exclusivo. A aplicação por cherry-pick na base atual encontrou um conflito em `apps/desktop/src/telegram/upload.ts`: a origem adicionava `correlationId` ao estado, enquanto `develop` mantém `priority` no contexto. A reconciliação preservou ambos os campos. Os demais cinco arquivos foram aplicados sem conflito.

A worktree original `worktrees/upload-transport-resilience` permanece limpa e intocada. A raiz do repositório também não foi modificada por esta integração.

## Comportamento de referência a preservar

- Upload mantém retries, timeout, cancelamento, pause/resume e recuperação de transporte existentes.
- A instrumentação é observacional: exceções do callback de log não podem alterar o resultado do upload.
- RPC que resolve depois de timeout/cancelamento deve continuar com handler de rejeição para evitar unhandled rejection.
- Contadores pendentes por owner/DC devem ser decrementados em todos os settles, inclusive tardios, sem exceder o limite global de registros.
- O caminho rápido não deve gerar logs adicionais de alto volume.
- `priority` e o owner/lane originais permanecem no contexto de upload.

## Dependências e conflitos

- Dependências Node/npm do monorepo e Electron conforme lockfile existente.
- Um conflito semântico resolvido em `upload.ts`; a resolução mantém `correlationId` e `priority`.
- Não há alteração no lockfile.
- Os documentos de diagnóstico e plano herdados do commit têm linhas com espaços finais; esses espaços foram removidos e `git diff --check` passou.

## Etapas

1. Reaplicar o commit exclusivo em worktree isolada baseada no `origin/develop` atual. **Concluída.**
2. Resolver o conflito preservando estado de correlação e prioridade. **Concluída.**
3. Instalar dependências na worktree isolada sem scripts e reconstruir Electron, sem reutilizar `node_modules` da raiz. **Concluída.**
4. Executar `npm run check` e a suíte integral da worktree integrada. **Concluída:** check aprovado; 2.329 testes aprovados, 0 falhas e 6 skips.
5. Reexecutar testes direcionados de timeout, RPC pendente, settle tardio, cancelamento e recuperação. **Concluída:** 41/41 testes aprovados.
6. Executar QA aplicável, revisar diff e confirmar ausência de dados sensíveis nos logs. **Concluída:** QA 21/21; tokens 252/252; capturas 17/17; 0 erros de console/renderer.
7. Publicar branch e abrir PR para `develop` com título/descrição em português brasileiro. **Pendente:** aguarda revisão final do diff e publicação.
8. Acompanhar CI Node 22, Node 24 e Linux; corrigir toda falha até verde. **Pendente:** depende da PR publicada.
9. Fazer merge somente com CI integralmente verde e evidências suficientes; validar pós-merge. **Pendente.**
10. Remover a worktree temporária e branch local somente após pós-merge verde e confirmação de ausência de arquivos exclusivos. **Pendente.**

## Critérios de aceitação

- `npm run check` aprovado.
- Suíte integral aprovada: 2.329 pass, 0 fail, 6 skips preexistentes/condicionais; nenhum teste foi removido ou enfraquecido.
- Testes direcionados de upload/timeout/observabilidade aprovados.
- `git diff --check` aprovado.
- Nenhuma alteração funcional em retries, cancelamento, pausa, recuperação ou prioridade.
- CI Node 22, Node 24 e Linux verde na PR.
- CI pós-merge verde em `develop`.
- Worktree original preservada até confirmar integração e ausência de arquivos exclusivos.

## Evidências desta retomada

- `git fetch origin --prune`: exit 0.
- `origin/develop`: `e07a8b5bffe73fb69039855bfdef3e9e977a79e8`.
- Branch de origem: um commit exclusivo (`706ec39`), seis arquivos alterados.
- Cherry-pick isolado: um conflito em `upload.ts`, resolvido mantendo `correlationId` e `priority`.
- Commit local de integração: um único commit `feat(upload): adicionar observabilidade das chamadas RPC MTProto`, consolidado sobre `origin/develop`.
- `git diff origin/develop...HEAD --check`: exit 0.
- Baseline na worktree de origem: `npm run check` aprovado e 65/65 testes focados aprovados.
- Suíte integral da integração: 2.329 pass, 0 fail, 6 skips (job `318950a14a33`).\n- QA: 21/21 gates aprovados; 17/17 capturas visíveis sem erros de renderer/console; 252/252 tokens conformes.\n- O primeiro baseline integral da worktree de origem teve uma falha `ENOTEMPTY` na limpeza temporária de `tuning-persistence.test.js`; o teste isolado passou (1/1), o arquivo completo passou (6/6) e a suíte integral da integração passou sem falhas. Nenhum teste foi alterado para contornar a ocorrência.

## Rollback e bloqueios

A branch original não foi alterada. A integração permanece em branch/worktree isolada. Se qualquer teste falhar, não publicar/mergear; diagnosticar e corrigir sem enfraquecer testes. A validação real de Telegram não será executada sem ambiente descartável e autorização apropriada; os testes automatizados não dependem de upload real.