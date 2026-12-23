# Plano de finalização — frontend parity e resolução transacional de conflitos

Data da revisão: 2026-12-23  
Worktree: `worktrees/frontend-stitch-parity-ts`  
Branch: `fix/frontend-stitch-parity-ts`  
PR integrado de origem: #217 (base `develop`)  
Estado: implementação parcial; não pronta para integração.

## 1. Objetivo e definição de pronto

Finalizar a worktree entregando paridade real entre o domínio de merge, o coordinator, os contratos IPC e a interface desktop. A resolução precisa ser segura para dados e metadados, serializada, idempotente e transacional. Conflitos sem política comprovadamente segura devem permanecer bloqueados e ser apresentados como não suportados — nunca resolvidos por aproximação.

A worktree só pode ser considerada finalizada quando:
- as classes de conflito suportadas estiverem documentadas e cobertas por testes;
- classes não suportadas tiverem bloqueio explícito, UX honesta e nenhuma ação enganosa;
- revisão/CAS e todas as mutações ocorrerem dentro da mesma seção serial;
- concorrência, idempotência, rollback e recuperação estiverem cobertos;
- valores secretos de metadados não atravessarem limites IPC/renderer/log;
- IPC e UI expuserem somente ações realmente suportadas;
- os gates de compilação, testes completos e QA tiverem resultados conclusivos;
- documentação, commits e PR refletirem exatamente o que foi validado.

## 2. Estado verificado nesta revisão

### Git e worktree
- HEAD: `e3c757d` (`v1.4.0-dev.68`), também apontado por `origin/develop`.
- Branch atual: `fix/frontend-stitch-parity-ts`.
- A branch está `ahead 3` de `origin/fix/frontend-stitch-parity-ts`; não está atrás do `origin/develop` observado.
- PR #217 já está integrado em `develop`; não reabrir nem duplicar.
- Alterações locais não commitadas:
  - `apps/desktop/src/engine/index-sync-coordinator.ts`
  - `apps/desktop/src/index-store/merge.ts`
  - `apps/desktop/tests/index-merge.test.js`
  - `apps/desktop/tests/index-sync-coordinator-merge-v2.test.js`
  - este plano.
- `git diff --check` passou na inspeção de 2026-12-23.
- Não houve commit, push ou criação de PR nesta revisão.

### Implementação já existente
- Validador puro `validateIndexTree`: paths normalizados únicos, `fileId` único, arquivo não pode ser pai; diretórios pais implícitos são permitidos.
- Merge bloqueia documentos estruturalmente inválidos e emite conflito `invalid-tree`.
- Resolução no coordinator já suporta, sob condições restritas, `modify-modify`, `create-create`, `delete-modify`, `rename-collision`, `move-modify` e `move-move`.
- Operações rename/move aplicam a escolha como grupo de paths origem/destino, não como path isolado.
- Decisões ficam em memória; merge completo é recalculado antes da persistência.
- Persistência existente segue índice → base remota → configuração/checkpoint, com tentativa de rollback.
- DTO de revisão de metadados no coordinator atualmente expõe somente presença/categoria, não os valores de `MetaConflict`; o objeto interno `MetaConflict` ainda mantém cópias dos valores local/remoto e precisa de auditoria de fluxo e retenção.

### Validação com resultado conclusivo
- `npm --workspace=apps/desktop run compile`: PASS.
- `node --test apps/desktop/tests/index-merge.test.js`: 27/27 PASS.
- `node --test apps/desktop/tests/index-sync-coordinator-merge-v2.test.js apps/desktop/tests/index-sync-coordinator-merge.test.js`: 35/35 PASS.
- `npm run check`: PASS.
- `git diff --check`: PASS na inspeção mais recente.
- `npm run qa`: não validado; o executor TeleVault retornou erro interno, sem exit code confiável.
- `npm test` integral: não validado; uma execução anterior perdeu o estado do job e não forneceu exit code final. Não declarar a suíte integral aprovada.

## 3. Regras de execução

1. Trabalhar exclusivamente em `worktrees/frontend-stitch-parity-ts`.
2. Preservar as alterações locais atuais; não usar reset, clean, checkout destrutivo ou force-push.
3. Antes de alterar cada módulo, ler o arquivo integralmente e identificar todos os consumidores.
4. TDD: escrever teste que falha pelo motivo esperado, implementar o mínimo, executar o teste específico e então refatorar.
5. Não assumir que o teste de serialização atual simula concorrência real: os testes usam um `serial` imediato (`fn => fn()`) em parte do setup.
6. Manter merge puro, determinístico e fail-closed.
7. Revalidar review ID, fingerprint da base, fingerprint local, ID remoto e fingerprint remoto na mesma seção serial que contém a mutação.
8. Decisões parciais só em memória; nenhum índice/base/config/checkpoint pode ser persistido enquanto houver conflito.
9. Preservar a ordem transacional e provar rollback em cada ponto de falha.
10. Agrupar origem/destino para rename/move; não misturar identidade/conteúdo de um lado com path do outro.
11. Não expor conteúdo, valores do vault, wrapped keys, ciphertext, IDs Telegram, partes ou identificadores internos em IPC, renderer, logs ou auditoria.
12. Não habilitar `keep-both` sem prova de identidade, criptografia, partes e destino únicos.
13. Não criar controles de UI que aparentem executar ações que o backend rejeita.
14. Stage apenas paths revisados explicitamente; nunca `git add .`.
15. Commits Conventional Commits. PR, quando autorizado, sempre com base `develop`.

## 4. Plano de execução atualizado

### F0 — Baseline, topologia e preservação do estado
Estado: PARCIALMENTE VALIDADO.

- [x] Confirmar branch, HEAD, upstream, arquivos modificados e ausência de conflito de merge.
- [x] Confirmar que HEAD coincide com `origin/develop` observado; não há necessidade de rebase sobre o mesmo commit.
- [x] Confirmar PR #217 integrado em `develop`.
- [x] Registrar os testes direcionados, compilação e check que passaram.
- [ ] Fazer fetch controlado de `origin` antes de qualquer integração futura e comparar novamente `origin/develop` com HEAD.
- [ ] Obter baseline integral confiável de `npm test` e `npm run qa`, com exit code final. Se o executor falhar, diagnosticar/contornar sem marcar PASS.
- [ ] Ler integralmente os arquivos que serão alterados e os consumidores IPC/UI antes de iniciar F6.

Saída: topologia atual confirmada e baseline completo reproduzível. Nenhuma integração ou commit nesta fase.

### F1 — Integridade estrutural do índice
Estado: IMPLEMENTADO PARCIALMENTE; testes unitários direcionados aprovados.

- [x] Validar paths inválidos e colisões após normalização.
- [x] Detectar `fileId` duplicado.
- [x] Impedir que um arquivo seja pai de outro nó.
- [x] Permitir diretórios pais implícitos.
- [x] Bloquear merge quando base/local/remoto contiver árvore inválida.
- [x] Cobrir entradas malformadas sem lançar exceção.
- [ ] Expandir matriz para colisão arquivo/diretório no mesmo path, descendentes, separadores/case conforme a semântica real de `keyOf`, e path pai implícito que colide com arquivo.
- [ ] Validar consistência de `parts` e identidade de arquivo com base no contrato real do índice; não inventar invariantes que não sejam garantidos pelo modelo.
- [ ] Confirmar revalidação da árvore candidata após todas as decisões, incluindo combinações de decisões em múltiplos conflitos.

Saída: validador estrutural completo para as invariantes comprovadas do modelo.

### F2 — Política e resolução de conflitos de arquivos
Estado: IMPLEMENTAÇÃO PARCIAL; seis tipos têm caminhos de resolução condicionais, mas a matriz completa ainda não foi aprovada.

**F2.1 — modify/create**
- [x] `modify-modify` e `create-create` de arquivos aceitam `keep-local` e `accept-remote`.
- [ ] Testar decisões múltiplas e contraditórias, repetição da mesma decisão e identidade divergente.
- [ ] Garantir que o contrato de decisão não aceite payloads arbitrários.

**F2.2 — delete-modify**
- [x] Cobrir os dois sentidos: manter arquivo sobrevivente ou aceitar deleção.
- [x] Exigir `fileId` não vazio e igual à identidade da base para o arquivo sobrevivente.
- [ ] Definir política para diretório removido versus descendente alterado/criado; bloquear o grupo inteiro até haver decisão explícita para todos os descendentes.
- [ ] Testar nós descendentes, identidade duplicada e mistura de remoção/restauração em grupo.

**F2.3 — rename-collision**
- [x] Exigir origem, destino e identidades suficientes para distinguir arquivo movido e ocupante.
- [x] Aplicar a escolha em grupo sobre origem/destino.
- [ ] Completar matriz com destinos normalizados equivalentes, ocupante alterado, origem ausente e identidades ausentes/duplicadas.
- [ ] Demonstrar que nenhum dos dois arquivos é perdido quando o grupo permanece bloqueado.

**F2.4 — move-modify e move-move**
- [x] Exigir identidade do arquivo movido igual à base em ambos os lados.
- [x] Aplicar origem/destino como grupo atômico.
- [ ] Cobrir destinos diferentes, destino igual, destino ocupado, pai inexistente/arquivo e colisões após normalização.
- [ ] Testar múltiplos grupos com paths sobrepostos e impedir que uma escolha sobrescreva silenciosamente outra.

**F2.5 — classes estruturais e não suportadas**
- [ ] Inventariar todos os `MergeConflictType` gerados pelo merge e mapear cada um para: suportado, bloqueado com razão ou erro de integridade.
- [ ] Para qualquer tipo sem política formal, manter `unsupported`/blocked; não fazer fallback por path.
- [ ] Documentar matriz de capacidades consumível por IPC/UI.

Saída: política de arquivo fechada, com suporte explícito e bloqueio seguro para o restante.

### F3 — Serialização real, CAS, idempotência e transação
Estado: PENDENTE DE PROVA DE CONCORRÊNCIA REAL.

- [ ] Inspecionar a implementação de `deps.serial` em produção e provar que ela é mutex/FIFO ou equivalente; documentar escopo e reentrância.
- [ ] Substituir o serializador imediato dos testes por serializador FIFO controlável e testar duas resoluções simultâneas para a mesma revisão.
- [ ] Testar resoluções concorrentes de revisões diferentes e garantir que a segunda operação revalide a revisão após aguardar a seção serial.
- [ ] Testar `applyRemoteTransactional` concorrente com resolução e com outro fetch/aplicação remota.
- [ ] Testar alterações de base, índice local, ID remoto e conteúdo remoto entre revisão e resolução; toda divergência deve resultar em stale sem persistência.
- [ ] Definir idempotência de chamadas repetidas: não aplicar duas vezes, não avançar checkpoint indevidamente e retornar estado inequívoco.
- [ ] Testar falha antes/depois de salvar índice, gravar base e salvar config/checkpoint.
- [ ] Testar rollback de cada etapa e rollback que também falha; preservar erro original e erros de recuperação.
- [ ] Confirmar que estado pendente não sobrevive indevidamente a restart e que o usuário recebe uma nova revisão após reinício.
- [ ] Verificar que nenhuma falha parcial deixa índice, base e checkpoint divergentes sem sinalização recuperável.

Saída: concorrência determinística e transação fail-closed comprovadas por testes.

### F4 — Segurança e política de metadados
Estado: PENDENTE DE AUDITORIA; DTO de revisão aparenta omitir valores, mas o fluxo completo ainda não foi provado.

- [ ] Mapear todos os produtores/consumidores de `MetaConflict`, incluindo `syncInfo()`, IPC handlers, logs, auditoria, telemetria e UI.
- [ ] Confirmar que valores completos de `local`/`remote` permanecem somente no backend e não são serializados em erros ou resultados indiretos.
- [ ] Avaliar se `MetaConflict` precisa carregar valores completos internamente; preferir contrato mínimo de path, tipo e flags de presença sempre que possível.
- [ ] Tratar `/meta/vault` como dado sensível: não exibir valor, conteúdo, fingerprint reversível ou detalhes de trust root.
- [ ] Definir política por categoria: vault/trust root, sync state, pastas/canais e chaves desconhecidas.
- [ ] Manter categorias sem política explícita como unsupported; não habilitar escolha genérica para qualquer chave.
- [ ] Testar metadados ausentes, malformados, divergentes, secretos e revisão obsoleta.
- [ ] Adicionar testes negativos que inspecionem payloads IPC/logs e provem ausência de valores sensíveis.

Saída: política documentada e fronteiras de confiança verificadas.

### F5 — Decisão formal sobre keep-both
Estado: NÃO SUPORTADO; manter desabilitado.

- [ ] Inspecionar modelo de `fileId`, ownership, criptografia, `wrappedKey`, partes e referência Telegram.
- [ ] Determinar se duplicar requer nova identidade, nova chave/encapsulamento, cópia física das partes ou nova referência.
- [ ] Projetar operação completa e transacional, incluindo destino único, atualização do índice e recuperabilidade após falha.
- [ ] Fazer revisão de segurança dedicada e testes de rollback antes de habilitar.
- [x] Até haver prova, manter a ação desabilitada e não criar cópia superficial.

Saída: manter formalmente unsupported nesta entrega se não houver implementação segura demonstrável.

### F6 — IPC tipado e UI desktop
Estado: NÃO IMPLEMENTADO/INCOMPLETO; referências atuais encontradas limitam-se ao estado `syncInfo` e DTO do coordinator.

- [ ] Localizar o contrato IPC real e todos os handlers/bridges/consumidores do estado de sincronização.
- [ ] Criar schemas estritos para obter revisão, validar revisão e resolver decisão; rejeitar campos extras e tipos inválidos.
- [ ] Usar o mecanismo IPC envelopado existente; não introduzir handler cru.
- [ ] Expor somente review ID opaco, path permitido, tipo, resumo não sensível e capacidades de decisão.
- [ ] Garantir que a UI ofereça botões somente para tipos suportados; para unsupported, apresentar motivo e ação segura (ex.: atualizar revisão/contatar suporte), sem simular resolução.
- [ ] Exibir estados pendente, obsoleto, resolvido, não suportado e falha recuperável.
- [ ] Impedir duplo clique, resolver loading/disabled e atualizar a revisão após stale.
- [ ] Cobrir teclado, foco, labels, leitores de tela, mensagens de erro e estados de carregamento.
- [ ] Testar contrato main/preload/renderer e ausência de dados secretos no payload.

Saída: fluxo utilizável de ponta a ponta, sem ações falsas nem vazamento.

### F7 — Homologação e regressão
Estado: PENDENTE.

- [ ] Criar cenários determinísticos com dois snapshots/dispositivos e base comum para todas as classes suportadas e bloqueadas.
- [ ] Verificar persistência, sincronização subsequente e recuperação após interrupção.
- [ ] Verificar que conflito pendente/inválido nunca publica índice nem avança checkpoint.
- [ ] Executar suites direcionadas dos módulos alterados.
- [ ] Executar `npm --workspace=apps/desktop run compile`.
- [ ] Executar `npm run check`.
- [ ] Executar `npm test` integral e registrar exit code final.
- [ ] Executar `npm run qa` e registrar exit code final.
- [ ] Executar testes desktop/Windows relevantes e registrar limitações.
- [ ] Executar `git diff --check`, revisar diff por arquivo e procurar vazamento de dados sensíveis.
- [ ] Não converter timeout, falha de infraestrutura ou job perdido em PASS.

Saída: evidências reproduzíveis de compilação, check, testes e QA.

### F8 — Documentação, commits e PR
Estado: NÃO INICIADO.

- [ ] Atualizar `plans/frontend-stitch-file-conflict-policy.md` com a matriz real de conflitos.
- [ ] Atualizar `plans/frontend-stitch-parity-ts-completion.md` com fases, limitações e evidências.
- [ ] Manter este plano sincronizado com o estado real; marcar itens concluídos somente após evidência.
- [ ] Atualizar documentação de arquitetura/uso para novos estados IPC/UI.
- [ ] Fazer revisão final de segurança e diff.
- [ ] Com autorização explícita, stage somente paths revisados e criar commits pequenos Conventional Commits.
- [ ] Fazer push sem force-push.
- [ ] Com autorização explícita, criar/atualizar PR com base obrigatória `develop`; não duplicar PR #217.
- [ ] Acompanhar CI e corrigir falhas antes de solicitar merge.

Saída: worktree validada, documentada e pronta para PR — ou PR integrado, conforme autorização.

## 5. Ordem crítica de execução

1. F0: preservar alterações e fechar baseline.
2. F2: concluir matriz de conflitos e política de diretórios/estruturas.
3. F3: provar serialização real, CAS, idempotência e rollback.
4. F4: auditar fronteira de metadados e fechar política por categoria.
5. F5: registrar decisão keep-both (provavelmente unsupported nesta entrega).
6. F6: implementar contratos IPC e UI apenas sobre capacidades aprovadas.
7. F7: homologação integrada e gates completos.
8. F8: documentação, revisão, commits e PR após autorização.

F1 já tem base implementada, mas deve ser ampliado em paralelo à conclusão de F2. Não iniciar UI definitiva antes de estabilizar a matriz de capacidades e os contratos de segurança.

## 6. Critérios de parada

- Identidade de arquivo incerta: bloquear resolução destrutiva.
- Diretório com descendentes não resolvidos: bloquear o grupo inteiro.
- Metadado sensível sem política: manter conflito bloqueado.
- CAS obsoleto: descartar decisões da revisão e solicitar nova revisão.
- Falha de rollback: sinalizar recuperação necessária; nunca declarar sucesso.
- Falha do executor/infraestrutura: registrar inconclusivo, nunca PASS.
- Keep-both sem prova criptográfica e de identidade: permanecer desabilitado.
- Conflito de integração: preservar histórico e resolver sem reset destrutivo ou force-push.

## 7. Próxima unidade de trabalho

Começar por F2.2/F2.5: fechar a política de diretórios e inventariar todos os tipos de conflito produzidos pelo merge. Em seguida, implementar o serializador FIFO nos testes e provar concorrência real em F3. Só depois avançar para auditoria de metadados e contratos IPC/UI. Não criar commit, push ou PR sem autorização expressa.
