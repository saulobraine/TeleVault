# Plano de conclusão — frontend-stitch-parity-ts

Data da atualização: 2026-12-23
Branch: `fix/frontend-stitch-parity-ts`
Worktree: `G:\\projetos\\teledrive\\worktrees\\frontend-stitch-parity-ts`
HEAD de recuperação: `e3c757d` (branch recriada como worktree em 23/12/2026)
Estado geral: **Em execução — plano atualizado; baseline recuperado, mas alterações locais relatadas anteriormente precisam ser reconciliadas com o conteúdo atual antes de continuar a implementação.**
Responsável pela execução: fluxo de trabalho TeleVault.

> Regra de evidência: uma caixa só pode ser marcada como concluída quando houver implementação presente na worktree atual e evidência verificável (teste, inspeção, saída de comando ou commit). Resultados históricos permanecem identificados como históricos; não são automaticamente tratados como validação do estado atual.

## 1. Objetivo e definição de pronto

Concluir a reconciliação entre protótipos e produção e disponibilizar um fluxo seguro de revisão e resolução de conflitos multi-dispositivo no índice, sem publicar snapshots conflitantes, aceitar revisões obsoletas, perder versões locais/remotas ou expor metadados sensíveis.

A worktree só estará pronta quando:
- todos os tipos de conflito forem classificados explicitamente como suportados, bloqueados ou erro de integridade;
- cada resolução suportada for revalidada contra base, índice local e índice remoto atuais;
- mutações concorrentes forem serializadas e protegidas por CAS;
- persistência, checkpoint e rollback tiverem comportamento transacional comprovado;
- nenhum segredo/metadado criptográfico for exposto por IPC, UI ou logs;
- UI e IPC oferecerem apenas ações efetivamente suportadas;
- testes direcionados, suíte integral, QA e validações aplicáveis tiverem resultados com exit code/evidência;
- documentação refletir exatamente o comportamento entregue.

## 2. Restrições permanentes

1. Trabalhar somente em `worktrees/frontend-stitch-parity-ts`, branch `fix/frontend-stitch-parity-ts`.
2. Não alterar `worktrees/rust-core-refactor`, `worktrees/network-connectivity-resilience`, `worktrees/sync-functionality-fixes`, `worktrees/worktree-cherry-picks), raiz do repositório ou outras worktrees.
3. Não mover, remover, limpar ou sobrescrever arquivos de outras worktrees.
4. Não usar `git reset --hard`, `git clean`, checkout destrutivo, force-push ou comandos que descartem alterações.
5. Antes de cada alteração: inspecionar `git status`, diff e conteúdo integral do arquivo alvo.
6. Stage apenas por caminhos explícitos; nunca `git add .`.
7. TDD: criar/ajustar teste, observar falha relevante, implementar, observar aprovação e refatorar.
8. Não criar commit, push, merge ou PR sem autorização expressa. Se houver PR, a base será sempre `develop`.
9. Não ativar controles de protótipo sem implementação backend, validação de entrada e testes.
10. Não avançar base/checkpoint se houver qualquer conflito não resolvido ou falha de persistência.
11. Não remover versões local/remota sem regra explícita, confirmação e recuperação testada.
12. Nunca expor valores de meta do vault, wrapped keys, ciphertext, partes Telegram, IDs de mensagem ou dados criptográficos no renderer, IPC público ou logs.
13. Não declarar exactly-once, atomicidade ou concorrência comprovadas apenas por testes unitários com serializador imediato.
14. Não marcar testes como aprovados sem exit code confiável e resultado integral.
15. Se uma capacidade não for segura ou não puder ser comprovada, mantê-la bloqueada e documentar a limitação.

## 3. Situação de recuperação — 23/12/2026

### 3.1 Recuperação do worktree
- [x] Confirmar que a branch local `fix/frontend-stitch-parity-ts` existe.
- [x] Confirmar que a branch não estava registrada em `git worktree list` antes da recuperação.
- [x] Recriar a worktree no caminho esperado usando a branch existente (sem criar branch nova).
- [x] Confirmar checkout em `e3c757d`.
- [ ] Reconciliar o estado da worktree recém-criada com o último estado local relatado antes da indisponibilidade do MCP.
- [ ] Confirmar se as alterações não commitadas relatadas anteriormente foram recuperadas de alguma fonte segura (não presumir que foram preservadas).
- [ ] Comparar os arquivos `index-sync-coordinator.ts`, `merge.ts`, `index-merge.test.js`, `index-sync-coordinator-merge-v2.test.js` e o plano com o histórico/conteúdo esperado.
- [ ] Registrar explicitamente qualquer implementação ausente que precise ser reaplicada.
- [x] Confirmar status e `git diff --check` após a implementação; diff-check sem erros.

### 3.2 Estado anterior conhecido (histórico, ainda precisa revalidação)
Antes da perda de acesso ao MCP, o estado reportado era:
- Branch `fix/frontend-stitch-parity-ts`, HEAD `e3c757d`, ahead 3 em relação ao upstream reportado.
- Alterações locais reportadas:
  - `apps/desktop/src/engine/index-sync-coordinator.ts`
  - `apps/desktop/src/index-store/merge.ts`
  - `apps/desktop/tests/index-merge.test.js`
  - `apps/desktop/tests/index-sync-coordinator-merge-v2.test.js`
  - `plans/frontend-stitch-parity-ts-finalization.md` (plano auxiliar de trabalho).
- O caminho do plano versionado nesta branch é `plans/frontend-stitch-parity-ts-completion.md`; este é o documento canônico que deve continuar sendo atualizado.
- O antigo caminho `plans/frontend-stitch-parity-ts-finalization.md` não foi localizado no checkout recuperado e não deve ser criado como segundo plano sem necessidade.
- A branch foi recuperada a partir de `e3c757d`; a existência dos arquivos modificados acima na antiga sessão não prova que estejam presentes agora.

### 3.3 Evidências de testes anteriores (históricas; reexecutar)
- [x] Histórico: `npm --workspace=apps/desktop run compile` — PASS, exit code 0.
- [x] Histórico: `node --test apps/desktop/tests/index-merge.test.js` — 27/27 PASS.
- [x] Histórico: `node --test apps/desktop/tests/index-sync-coordinator-merge-v2.test.js apps/desktop/tests/index-sync-coordinator-merge.test.js` — 35/35 PASS.
- [x] Histórico: `npm run check` — PASS.
- [x] Histórico: `git diff --check` — PASS.
- [ ] Reexecutar compile no estado recuperado.
- [ ] Reexecutar testes de merge no estado recuperado.
- [ ] Reexecutar testes do coordinator no estado recuperado.
- [ ] Reexecutar check e diff-check no estado recuperado.
- [ ] Registrar versão de Node/npm, comando, duração, exit code e resumo.

Observação: `npm run qa` teve resultado inconclusivo por erro interno do endpoint MCP, sem exit code confiável. A execução integral de `npm test` excedeu o limite de execução anterior e não produziu resultado global conclusivo. Não marcar como PASS.

## 4. Plano detalhado por fases

### F0 — Baseline, recuperação e preservação

Objetivo: estabelecer um ponto de partida reproduzível e confirmar que o código a ser trabalhado é o código correto.

Checklist:
- [x] Recuperar a worktree a partir da branch existente.
- [x] Fixar o caminho canônico da worktree.
- [x] Registrar HEAD de recuperação `e3c757d`.
- [x] Capturar `git status --short --branch` (24/12: branch `fix/frontend-stitch-parity-ts`, upstream `origin/fix/frontend-stitch-parity-ts`, ahead 3; alterações limitadas ao plano, merge.ts e index-merge.test.js durante esta execução).
- [x] Capturar `git log -10 --oneline --decorate` (HEAD `e3c757d`; último histórico local inspecionado).
- [x] Capturar `git worktree list --porcelain`; worktree alvo confirmada no caminho canônico, sem alterar outras worktrees.
- [x] Capturar `git branch -vv` e upstream; `fix/frontend-stitch-parity-ts` acompanha `origin/fix/frontend-stitch-parity-ts` e está ahead 3.
- [ ] Confirmar se branch está ahead/behind de `origin/fix/frontend-stitch-parity-ts` e `develop`; não fazer fetch/merge/rebase sem necessidade e autorização.
- [x] Examinar diffs locais antes das edições; alterações antigas de código não estavam presentes no checkout recuperado.
- [ ] Verificar se há stashes ou commits dangling relevantes antes de concluir que alterações antigas não existem; não aplicar nem remover stash automaticamente.
- [x] Inspecionar os quatro arquivos de código/teste listados em §3.2; o plano auxiliar continua ausente. Implementação histórica de validação estrutural não estava no checkout e foi reaplicada com TDD.
- [x] Baseline: `npm run check` PASS (exit 0). `npm test` iniciou e avançou por grande parte da suíte, mas o job ficou `unknown_after_restart`, sem exit code confiável; resultado inconclusivo.
- [ ] Confirmar que nenhuma outra worktree foi modificada.
- [ ] Atualizar esta seção com data e evidências concretas.

Critério de aceite:
- Branch, HEAD, upstream, working tree e arquivos de trabalho conhecidos.
- Nenhuma alteração local descartada.
- Diferenças entre estado histórico e estado recuperado documentadas.
- Baseline focado reproduzível.

### F1 — Integridade estrutural do índice

Objetivo: impedir que árvores inválidas entrem no merge ou sejam produzidas por uma resolução.

Implementação já relatada anteriormente (revalidar no checkout):
- [x] Histórico: detectar paths duplicados após normalização.
- [x] Histórico: detectar `fileId` duplicado.
- [x] Histórico: detectar nó filho cujo pai materializado é um arquivo.
- [x] Histórico: aceitar diretórios pais implícitos.
- [x] Histórico: detectar paths vazios, inválidos ou raiz indevida.
- [x] Histórico: representar falhas como conflito `invalid-tree`.
- [x] Histórico: bloquear merge quando base/local/remote contém árvore inválida.
- [x] Implementar e confirmar presença de `validateIndexTree()`, `treeIssueConflicts()`, `IndexTreeIssue` e `invalid-tree` no checkout atual.
- [ ] Revisar normalização de paths (barra, caixa, segmentos `.`/`..`, Unicode se aplicável).
- [x] Testar paths não canônicos/traversal e raiz sintética; paths absolutos canônicos são usados por todos os testes válidos. Casos vazios/relativos permanecem cobertos pela mesma guarda, mas ainda merecem casos unitários explícitos.
- [x] Testar duplicidade após normalização/case-folding (`/Docs/a.txt` vs `/docs/a.txt`).
- [x] Testar `fileId` duplicado em paths diferentes.
- [x] Testar arquivo como pai de descendente.
- [x] Testar diretórios pais implícitos válidos.
- [x] Testar múltiplos erros estruturais na mesma árvore; a ordenação dos diagnósticos é determinística por path/source/reason.
- [ ] Testar base inválida, local inválido e remoto inválido separadamente.
- [x] Testar que `validateIndexTree()` não muta o documento de entrada.
- [x] A recomposição após cada escolha passa novamente por `mergeIndex()`, que valida base, local e remoto antes de produzir documento candidato.
- [ ] Garantir que a ordem dos nós não altere a semântica da validação.

Critério de aceite:
- Validação determinística, pura e fail-closed.
- Nenhum documento inválido é publicado.
- Testes cobrindo cada classe de issue e a validação pós-resolução.

### F2 — Política e resolução de conflitos de arquivos

Objetivo: suportar apenas resoluções com identidade e escopo comprovados, mantendo todos os demais conflitos bloqueados.

#### F2.1 Matriz de tipos
- [ ] Enumerar todos os valores de `MergeConflictType` gerados pelo merge.
- [ ] Para cada tipo, registrar: formato esperado, evidência de identidade, ações permitidas, mutações, riscos e motivo de bloqueio.
- [ ] Garantir que tipo desconhecido seja `unsupported`/blocked, nunca resolvido por fallback.
- [ ] Garantir que conflito estrutural seja classificado como erro de integridade e não como escolha simples.
- [ ] Garantir que UI e API usem a mesma matriz de suporte.

#### F2.2 Conflitos de arquivo — cobertura já relatada
- [x] Histórico: `modify-modify` para arquivo existente nos dois lados.
- [x] Histórico: `create-create` para arquivo existente nos dois lados.
- [x] Histórico: `delete-modify` somente quando identidade `fileId` da versão sobrevivente corresponde à base e não é vazia.
- [x] Histórico: `rename-collision` com source/destination distintos, dois arquivos, identidade do arquivo movido comprovada e ocupante diferente.
- [x] Histórico: `move-modify` com identidade preservada e caminhos limitados ao conjunto afetado.
- [x] Histórico: `move-move` com identidade comprovada em ambos os lados.
- [x] Histórico: escolha de documento completo para rename/move e substituição atômica do grupo source/path/destination.
- [ ] Revalidar rename-collision, move-modify e move-move no checkout atual (a resolução permanece bloqueada para esses tipos).
- [x] Testar delete-modify nas duas orientações: aceitar versão remota após deleção local e manter versão local após deleção remota; tipos rename/move continuam bloqueados.
- [ ] Testar `fileId` ausente, vazio, duplicado ou divergente.
- [ ] Testar source/destination ausentes, iguais ou normalizados para o mesmo path.
- [ ] Testar destino ocupado por mesmo arquivo e por arquivo diferente.
- [ ] Testar renomear para path com caixa diferente e separadores diferentes.
- [ ] Testar path com descendentes e colisão de subárvore.
- [ ] Testar decisão repetida (idempotência) e decisão para path incorreto.
- [ ] Testar revisão stale entre duas escolhas parciais.

#### F2.3 Diretórios e conflitos estruturais
- [ ] Construir matriz para diretório removido versus diretório alterado.
- [ ] Construir matriz para diretório removido versus filho criado.
- [ ] Construir matriz para diretório removido versus filho modificado.
- [ ] Testar arquivo versus diretório no mesmo path, nos dois sentidos.
- [ ] Testar destino de rename/move que é pai ou descendente do source.
- [ ] Testar path de arquivo que colide com diretório implícito.
- [ ] Testar que resolução de nó pai não apaga descendentes não selecionados.
- [ ] Testar que resolução de nó filho não recria pai incompatível.
- [ ] Manter bloqueados conflitos que exijam escolha de subárvore até haver semântica completa.
- [ ] Implementar resolução de subárvore apenas com plano explícito de todas as mutações e rollback integral.

#### F2.4 Validação pós-escolha
- [ ] Aplicar a escolha em cópia candidata, sem mutar estado persistido.
- [ ] Validar a árvore candidata completa.
- [ ] Recalcular merge de três vias após cada escolha.
- [ ] Não persistir se restar qualquer conflito node/meta/structural.
- [ ] Garantir que o conjunto de paths afetados seja fechado e determinístico.
- [ ] Testar que uma decisão nunca altera paths fora do conjunto permitido.

Critério de aceite:
- Matriz completa, com todos os tipos suportados ou explicitamente bloqueados.
- Nenhuma resolução parcial pode gerar árvore inválida ou perda de descendentes.
- Testes em ambas as orientações e com identidades ausentes/divergentes.

### F3 — Serialização, CAS, idempotência e transação

Objetivo: comprovar que fetch, validação, aplicação e persistência formam uma operação consistente sob concorrência e falhas.

#### F3.1 Serialização real
- [x] Inspecionar implementação concreta de `engine._serial`: fila Promise por instância de Engine, encadeamento FIFO via `.then(fn, fn)` e recuperação da fila por `next.catch(() => {})`.
- [ ] Confirmar se a serialização é por engine, por coordinator, por perfil ou global.
- [x] Testar rejeição/throw e confirmar que a operação seguinte continua executando.
- [x] Teste concorrente confirma ordem FIFO na mesma instância de Engine.
- [ ] Criar teste com duas resoluções concorrentes no mesmo conflito (a fila foi testada isoladamente; falta teste integrado coordinator + serializador real).
- [ ] Criar teste com duas resoluções em conflitos diferentes da mesma revisão.
- [ ] Criar teste com fetchChanges concorrente à resolução.
- [ ] Criar teste com validateLatestMergeReview concorrente à resolução.
- [ ] Criar teste com duas instâncias/coordinators, se a arquitetura permitir concorrência entre instâncias.
- [x] Não usar `serial: fn => fn()` como prova; testes de coordinator continuam com fake apenas para cenários unitários, complementados por teste dedicado do serializador real.
- [ ] Verificar que a segunda operação observa estado atualizado ou falha stale; nunca aplica snapshot antigo.

#### F3.2 CAS e revisão
- [x] Histórico: fingerprints separados para base, índice local e índice remoto.
- [x] Histórico: identidade opaca da revisão.
- [x] Histórico: validação de revisão remota atual dentro da seção serial.
- [ ] Revalidar os mecanismos no checkout atual.
- [x] Teste existente revalida fingerprint da base e rejeita revisão stale antes de mutar estado.
- [x] Teste existente revalida fingerprint do índice local e rejeita revisão stale antes de mutar estado.
- [x] Teste existente confirma que ID/fingerprint da mensagem remota divergente invalida a revisão; matriz completa de remoção/alteração ainda precisa de casos adicionais.
- [ ] Testar ID de revisão incorreto, reutilizado e stale.
- [ ] Garantir que timestamp/ordenação incidental não cause falso stale.
- [ ] Garantir que mudança semântica relevante sempre invalide a revisão.
- [x] Testes existentes confirmam que revisão remota obsoleta não altera índice nem checkpoint; cobrir falha CAS em todos os interleavings continua pendente.

#### F3.3 Idempotência
- [x] Escopo atual documentado: `reviewId` efêmero em memória; após confirmação a revisão é descartada, e repetição retorna `stale` sem duplicar persistência. Chave durável após restart continua pendente.
- [x] Repetir a mesma escolha após a primeira confirmação na mesma instância; segunda chamada retorna `stale/review-missing` sem nova persistência, mutação ou avanço de checkpoint. Idempotência durável após restart continua pendente.
- [ ] Repetir escolha com payload diferente sob mesma chave e rejeitar.
- [ ] Testar restart durante decisões parciais.
- [ ] Definir explicitamente se decisões parciais são voláteis ou persistentes; manter voláteis enquanto não houver contrato seguro.
- [ ] Garantir que nenhuma chamada repetida avance checkpoint duas vezes.

#### F3.4 Commit transacional e rollback
- [x] Histórico: persistir índice local antes de gravar base e checkpoint.
- [x] Histórico: gravar base via arquivo temporário + rename.
- [x] Histórico: rollback para falhas de persistência de índice, base e configuração/checkpoint.
- [ ] Revalidar ordem e rollback no checkout atual.
- [ ] Testar falha antes de persistir índice.
- [ ] Testar falha durante/apos flush do índice.
- [ ] Testar falha no rename da base.
- [ ] Testar falha ao persistir checkpoint/configuração.
- [ ] Testar falha parcial do rollback.
- [ ] Verificar consistência após restart em cada ponto de falha.
- [ ] Confirmar que a revisão e decisões continuam recuperáveis quando o commit falha.
- [ ] Confirmar que o checkpoint nunca avança antes de todos os dados duráveis.
- [ ] Confirmar que erro de rollback é agregado e nunca ocultado.

Critério de aceite:
- Testes concorrentes reais demonstram serialização.
- CAS impede aplicar snapshots obsoletos.
- Repetições não duplicam efeitos.
- Falhas em cada limite deixam estado recuperável e checkpoint coerente.

### F4 — Segurança e minimização de metadados

Objetivo: reduzir a superfície de exposição e retenção de informações sensíveis em conflitos.

- [x] Mapear consumidores de `MetaConflict`/`mergeMeta`: mergeIndex, coordinator, resumo de review e testes; nenhum consumidor de produção dependia dos valores brutos.
- [x] Confirmado que valores brutos `local`/`remote` não são necessários após cálculo do merge; UI e auditoria usam apenas presença, path e tipo.
- [x] Substituir valores brutos em `MetaConflict` por `localPresent`/`remotePresent`; valores secretos não permanecem no objeto de conflito.
- [ ] Não alterar contrato sem atualizar todos os consumidores e testes.
- [x] Objetos de review recebem apenas flags de presença; valores brutos removidos do contrato de `MetaConflict`.
- [ ] Sanitizar erros e mensagens de log.
- [ ] Confirmar que `syncInfo()` não expõe fileId, wrappedKey, ciphertext, parte Telegram ou message ID.
- [ ] Confirmar que IPC retorna somente path/tipo/flags de presença/tamanho quando necessário.
- [ ] Confirmar que renderer não recebe documentos completos nem metadados secretos.
- [x] Teste serializa `metaConflicts` e confirma ausência dos valores-sentinela `sal-local`/`sal-remota`.
- [ ] Testar que erros inesperados não incluem payload bruto.
- [ ] Revisar persistência temporária, cache e snapshots em memória.
- [ ] Documentar limites e ameaças consideradas.

Critério de aceite:
- Menor privilégio e minimização de dados.
- Nenhum valor secreto é enviado à UI/IPC ou gravado em logs.
- Testes negativos demonstram ausência de vazamento.

### F5 — Política “Manter ambos” (cópia)

Objetivo: só permitir cópia quando a cópia for uma nova entidade válida, com conteúdo e referências remotas coerentes.

- [ ] Definir comportamento de negócio: nome/path alternativo e precedência.
- [ ] Definir algoritmo determinístico de nome sem colisão.
- [ ] Gerar novo fileId de acordo com o contrato de identidade do índice.
- [ ] Determinar se bytes/blobs precisam ser recriptografados ou reuploadados.
- [ ] Preservar integridade de hash, tamanho, chunks e metadados.
- [ ] Atualizar referências Telegram de forma transacional.
- [ ] Tratar falhas de upload/publicação sem deixar cópia fantasma.
- [ ] Garantir idempotência em retry/restart.
- [ ] Testar colisão de nome em múltiplos dispositivos.
- [ ] Testar cópia com origem removida e com destino ocupado.
- [ ] Testar rollback de metadados e referências.
- [ ] Não expor botão/ação até todos os critérios acima estarem aprovados.
- [ ] Se inviável nesta entrega, manter ação desabilitada e registrar como limitação explícita.

Critério de aceite:
- Nova identidade, conteúdo e referências consistentes.
- Sem perda da origem e sem cópia duplicada após retry.
- Caso não seja seguro, bloqueio explícito é o resultado correto.

### F6 — IPC tipado, integração e interface

Objetivo: integrar revisão e resolução sem permitir entrada inválida ou ações que o backend não suporta.

#### F6.1 IPC
- [ ] Mapear canais IPC existentes e convenções de validação.
- [ ] Definir schemas tipados de request/response.
- [ ] Validar reviewId, path, choice e tamanho de payload.
- [ ] Rejeitar tipo de conflito não suportado no backend.
- [ ] Não confiar em validação exclusiva do renderer.
- [ ] Padronizar erros: stale, unsupported, invalid-tree, persistence-failed, conflict-remains.
- [ ] Garantir que nenhum segredo faça round-trip no IPC.
- [ ] Testar payloads malformados, oversized e propriedades inesperadas.
- [ ] Testar chamadas repetidas e fora de ordem.
- [ ] Testar renderer desconectado/fechado durante a operação.

#### F6.2 UI
- [x] Histórico: lista sanitizada de conflitos em `syncInfo()`.
- [x] Histórico: renderização de itens bloqueados na aba Sincronizar.
- [x] Histórico: aviso de revisão stale.
- [ ] Revalidar UI e renderer no checkout atual.
- [ ] Definir estados: carregando, pronto, stale, resolvendo, resolvido, bloqueado e erro.
- [ ] Ligar “Manter local” somente a tipos suportados.
- [ ] Ligar “Aceitar nuvem” somente a tipos suportados.
- [ ] Manter “Manter ambos” desabilitado até F5.
- [ ] Exibir motivo de bloqueio sem detalhes sensíveis.
- [ ] Atualizar lista após cada escolha e após refresh.
- [ ] Evitar double-click e submissões concorrentes.
- [ ] Tratar perda de conexão e resposta incerta sem sugerir sucesso falso.
- [ ] Garantir acessibilidade por teclado/leitor de tela.
- [ ] Testar UI para nenhum conflito, um conflito, múltiplos conflitos e stale.
- [ ] Testar erro de backend e retry.

Critério de aceite:
- UI reflete estado real do backend.
- Ações não suportadas não podem ser disparadas.
- IPC valida entradas independentemente da UI.
- Nenhum segredo é renderizado.

### F7 — QA, regressão e homologação

Objetivo: produzir evidências reproduzíveis em todos os níveis relevantes.

#### F7.1 Testes focados
- [ ] Testes de integridade de árvore.
- [ ] Testes de cada tipo de conflito suportado.
- [ ] Testes de conflitos explicitamente bloqueados.
- [ ] Testes de decisão keep-local/accept-remote em ambas orientações.
- [ ] Testes de CAS/stale.
- [ ] Testes de serialização concorrente real.
- [ ] Testes de idempotência.
- [ ] Testes de rollback e restart.
- [ ] Testes de segurança/sanitização.
- [ ] Testes IPC.
- [ ] Testes renderer/UI.

#### F7.2 Gates
- [x] Histórico: `npm --workspace=apps/desktop run compile` PASS.
- [x] Histórico: `npm run check` PASS.
- [x] Histórico: `npm run qa` gate 22/22 PASS em rodada anterior.
- [x] Histórico: paridade visual 38/38 regiões PASS.
- [ ] Reexecutar `npm --workspace=apps/desktop run compile`.
- [ ] Reexecutar `npm run check`.
- [ ] Reexecutar `npm run qa` com exit code confiável.
- [ ] Reexecutar `npm run parity`, se as telas/protótipos continuarem no escopo.
- [ ] Executar todos os testes direcionados com exit code.
- [ ] Executar `npm test` integral; se exceder timeout, diagnosticar e dividir em lotes sem declarar suíte integral aprovada.
- [ ] Executar regressões relevantes de sync/index/backup.
- [ ] Executar em Windows e Linux/WSL quando aplicável.
- [ ] Registrar Node/npm, duração, exit code, PASS/FAIL/SKIP e logs.
- [ ] Repetir testes flakey e documentar causa; não mascarar falhas.
- [ ] Executar `git diff --check`.
- [ ] Revisar diff e EOL.

Critério de aceite:
- Nenhuma falha sem explicação.
- Nenhum teste crítico ignorado sem justificativa.
- QA e suíte integral com resultado confiável.
- Limitações ambientais documentadas.

### F8 — Documentação e entrega

- [ ] Atualizar README/docs sobre política de conflitos e estados suportados.
- [ ] Documentar tipos suportados e bloqueados.
- [ ] Documentar CAS, serialização, idempotência e rollback.
- [ ] Documentar comportamento de conflitos de metadados.
- [ ] Documentar “Manter ambos” como indisponível, caso permaneça bloqueado.
- [ ] Atualizar checklist deste plano à medida que cada item for implementado e validado.
- [ ] Registrar arquivos alterados e evidências por etapa.
- [ ] Revisar diff completo, sem arquivos temporários/logs acidentais.
- [ ] Confirmar branch `fix/frontend-stitch-parity-ts`.
- [ ] Confirmar destino de integração `develop`.
- [ ] Preparar commits Conventional Commits pequenos, com stage por caminhos explícitos.
- [ ] Não criar commit sem autorização expressa.
- [ ] Não fazer push/PR sem autorização expressa.
- [ ] Se autorizado PR, usar base `develop`.
- [ ] Após entrega autorizada, registrar URL/ID do PR, commit(s), CI e estado final.
- [ ] Confirmar estado final da worktree sem remover a worktree automaticamente.

Critério de aceite:
- Código, documentação e plano coerentes.
- Evidências de QA anexadas/registradas.
- Nenhuma alteração alheia incluída.
- Entrega rastreável e destino `develop`.

## 5. Matriz de decisão de conflitos

| Tipo/cenário | Política atual conhecida | Ação necessária |
|---|---|---|
| `modify-modify` em arquivo | Suportado historicamente | Revalidar e testar ambas as escolhas |
| `create-create` em arquivo | Suportado historicamente | Revalidar e testar ambas as escolhas |
| `delete-modify` em arquivo | Suporte condicionado a identidade `fileId` | Revalidar e ampliar matriz |
| `rename-collision` | Suporte condicionado a identidade e paths | Revalidar cenários e colisões |
| `move-modify` | Suporte condicionado a identidade | Revalidar ambas orientações |
| `move-move` | Suporte condicionado a identidade | Revalidar ambas orientações |
| Delete/modify de diretório | Não suportado | Manter bloqueado até política de subárvore |
| Arquivo versus diretório | Não suportado | Manter bloqueado |
| Conflitos de meta | Não suportado para resolução individual | Política separada e sanitizada |
| “Manter ambos” | Não suportado | Implementar F5 ou manter desabilitado |
| Árvore inválida | Bloqueio de integridade | Nunca oferecer escolha destrutiva |

## 6. Registro de execução

| Data | Fase | Ação/evidência | Resultado |
|---|---|---|---|
| 2026-12-20 (histórico) | F0–F5 | Revisão de protótipos, contrato de review, CAS, resolução transacional inicial, QA e paridade visual | Evidências históricas descritas nas seções acima |
| 2026-12-23 | F0 | Branch `fix/frontend-stitch-parity-ts` localizada e worktree recriada em `worktrees/frontend-stitch-parity-ts` | PASS; checkout em `e3c757d` |
| 2026-12-23 | F0 | Tentativa de recuperar estado não commitado antigo | PENDENTE; não presumir recuperação |
| 2026-12-23 | Plano | Atualização detalhada por fases, critérios de aceite, matriz de conflitos e registro de evidências | Em atualização; ainda não commitado |
| 2026-12-24 | F0/F1 | Baseline, validação estrutural fail-closed, testes TDD (8 novos casos), compile e testes focados de merge/coordinator | Compile PASS (exit 0); `npm run check` PASS (exit 0); suíte direcionada atual 57/57 PASS; suíte integral `npm test` interrompida com exit 3221225786; `test:batched` perdeu o job após 3/17 lotes (244 testes, zero falhas nos lotes concluídos) |
| 2026-12-24 | F2 | Resolução `delete-modify` condicionada a `fileId` estável, com seleção explícita de versão ou deleção | 3 testes TDD; ambas as orientações aprovadas; ausência de identidade permanece bloqueada |
| 2026-12-24 | F3 | Teste do serializador real `Engine._serial` para concorrência FIFO e recuperação após rejeição; repetição de resolução confirmada | 3 testes PASS; segunda chamada não duplica mutação/checkpoint na mesma instância; idempotência durável e integração concorrente continuam pendentes |
| 2026-12-24 | F4 | Minimização de metadados de conflito: removidos valores brutos de `MetaConflict`, substituídos por flags de presença | Compile PASS; teste negativo confirma que valores-sentinela não aparecem na serialização; revisão completa de logs/IPC ainda pendente |
| 2026-12-24 | F7 | Execução sequencial e isolada dos testes de merge, coordinator e serializador, um arquivo por job MCP | `index-merge.test.js` 29/29 PASS; `index-sync-coordinator-merge.test.js` 2/2 PASS; `index-sync-coordinator-merge-v2.test.js` 24/24 PASS; `index-sync-serial.test.js` 2/2 PASS; total 57/57, todos exit 0. `npm --workspace=apps/desktop run check` PASS (exit 0); `git diff --check` PASS. Nenhum terminal local foi aberto pelo fluxo utilizado. |

## 7. Histórico técnico relevante (não substitui revalidação)

- `indexDocumentFingerprint()`: fingerprint SHA-256 canônico da revisão/meta/nodes, excluindo savedAt e ordenação incidental.
- Snapshot efêmero do coordinator com fingerprints separados de base/local/remoto e ID opaco `mr1`.
- Guard de review compara identidade, base, local, ID remoto e fingerprint remoto.
- `validateLatestMergeReview()` busca o índice remoto atual dentro de `deps.serial`, com operação read-only.
- `resolveLatestMergeConflict(reviewId, path, choice)` foi reportado executando fetch remoto, CAS e mutação na mesma seção serial.
- Decisões parciais `keep-local`/`accept-remote` permanecem em memória; merge completo é recalculado a cada escolha.
- Persistência esperada: índice local → base remota original → configuração/checkpoint.
- Rollback foi reportado para falhas de índice, base e checkpoint, com propagação de falha agregada quando rollback também falha.
- A política de diretórios/subárvores permanece incompleta.
- A implementação real de exclusão mútua ainda precisa ser comprovada; testes com serializador imediato não bastam.
- A resolução de metadados permanece bloqueada até definição segura.
- Keep-both permanece bloqueado até prova de identidade, criptografia, blobs e referências Telegram.

## 8. Próxima sequência operacional obrigatória

1. Confirmar status e diff da worktree recém-criada.
2. Comparar arquivos atuais com a implementação anteriormente relatada; recuperar apenas por fonte comprovada, sem copiar cegamente de outra worktree.
3. Reexecutar F0 baseline e testes focados.
4. Revalidar F1 e F2 no código atual; reaplicar com TDD o que estiver ausente.
5. Implementar testes de concorrência real e inspecionar `engine._serial`.
6. Resolver a política de metadados e segurança.
7. Completar IPC/UI somente após backend seguro.
8. Manter keep-both desabilitado até satisfazer F5.
9. Executar F7 integralmente, registrando evidências.
10. Atualizar este plano após cada unidade concluída; não marcar item apenas por intenção ou código sem teste.

---
**Status final do plano:** Aberto. Nenhum commit, push, merge ou PR foi criado nesta atualização.
