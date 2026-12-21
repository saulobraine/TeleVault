# Plano detalhado — políticas seguras de resolução de conflitos de arquivos

Data: 2026-12-21
Worktree: `worktrees/frontend-stitch-parity-ts`
Branch: `fix/frontend-stitch-parity-ts`
Plano relacionado: `plans/frontend-stitch-parity-ts-completion.md`
Estado: Planejado — implementação desta etapa ainda não iniciada. Baseline e testes direcionados executados em 2026-12-21; evidências registradas na seção 9.

## 1. Objetivo

Fechar a política de resolução de conflitos de arquivos no merge de três vias (base/local/remoto), cobrindo:

- `delete-modify`;
- `rename-collision`;
- `move-modify`;
- `move-move`;
- colisões de caminho e incompatibilidades estruturais (arquivo versus diretório, pai incompatível, destinos ocupados);
- resolução explícita de conflitos de arquivo sem descartar silenciosamente versões.

Esta etapa termina com contratos e backend puros/transacionais testados. Não inclui resolução de metadados, IPC tipado ou ativação de controles da UI; essas são etapas posteriores.

## 2. Restrições e invariantes obrigatórios

1. Alterar somente este worktree e branch.
2. Não tocar nos worktrees Rust, connectivity-resilience, sync-functionality-fixes nem em arquivos compartilhados de outros planos.
3. TDD obrigatório: escrever teste, observar falha pelo motivo esperado, implementar, observar aprovação.
4. O merge continua puro, determinístico e fail-closed: qualquer conflito não resolvido impede documento aplicável e publicação.
5. Nunca apagar dados de um lado sem uma escolha explícita que identifique o lado vencedor e sem manter a versão escolhida íntegra.
6. Uma decisão deve ser aplicada como unidade semântica: origem + destino de movimento/renomeação não podem ser resolvidos separadamente.
7. Antes de aplicar qualquer decisão, revalidar dentro da seção serial: ID da revisão, fingerprint da base, fingerprint local, ID da mensagem remota e fingerprint remoto.
8. Decisões parciais ficam somente em memória; não persistir índice, base ou checkpoint enquanto restar conflito.
9. A conclusão só pode persistir após recomputar o merge completo e obter `status: 'ready'`.
10. Persistência na ordem já estabelecida: índice local → base remota original → configuração/checkpoint; falha exige rollback testado.
11. Não publicar, logar ou enviar ao renderer partes Telegram, IDs de mensagens, fileId, wrappedKey, ciphertext, chaves ou conteúdo sensível.
12. Não implementar `keep-both` por cópia superficial: exige identidade de arquivo válida, partes coerentes e destino comprovadamente livre.
13. Não ampliar o contrato IPC nem ligar ações da UI nesta etapa.
14. Não fazer push, merge ou PR sem autorização; stage sempre por caminhos explícitos, nunca `git add .`.

## 3. Diagnóstico obrigatório antes da implementação

- [ ] Confirmar estado inicial: `git status --short --branch`, HEAD e `git diff --check`.
- [ ] Executar `npm run check` e `npm test` conforme `AGENTS.md`; registrar falhas preexistentes e limites de tempo.
- [ ] Ler integralmente `apps/desktop/src/index-store/merge.ts`, `merge-meta.ts`, `paths.ts`, `types.ts`, `engine/index-sync-coordinator.ts` e os testes correspondentes.
- [ ] Mapear a semântica atual de `fileId`, `parts`, `wrappedKey`, `path`, diretórios e identidade de arquivo.
- [ ] Confirmar como o scanner/index store representa remoção, rename e move; não inferir sem teste.
- [ ] Identificar se diretórios são nós explícitos, nós sintéticos ou ambos, e como `keyOf()` normaliza caixa/separadores.
- [ ] Verificar duplicatas normalizadas e relações pai/filho inválidas em documentos de índice.
- [ ] Registrar os comportamentos atuais e lacunas por tipo de conflito em uma matriz de casos.
- [ ] Não iniciar implementação enquanto a semântica de remoção/movimentação e as invariantes de identidade não estiverem comprovadas.

## 4. Contrato de domínio a definir

### 4.1 Decisão explícita

- [ ] Definir um tipo discriminado de decisão para conflitos de arquivo, sem aceitar strings arbitrárias.
- [ ] Distinguir escolha de versão local, versão remota e escolha de ausência (deleção) quando um dos lados não possui nó.
- [ ] Para movimento, representar a decisão sobre o conjunto inteiro (origem e destino), nunca sobre um único path.
- [ ] Para conflito estrutural, permitir escolher um lado somente se o resultado completo não criar árvore inválida.
- [ ] Rejeitar decisão incompatível com o tipo de conflito com resultado tipado e sem mutação.
- [ ] Manter compatibilidade explícita com `keep-local` / `accept-remote` já usados para `modify-modify` e `create-create`, ou versionar o contrato interno se a ampliação tornar a semântica ambígua.

### 4.2 Identidade e agrupamento

- [ ] Definir identidade estável do conflito baseada em revisão + tipo + paths normalizados + identidade de arquivo disponível; nunca expor essa identidade como dado sensível.
- [ ] Agrupar conflitos que representam uma única operação (ex.: move da origem para destino).
- [ ] Garantir que conflitos sobre o mesmo path ou sobre paths pai/filho relacionados não possam produzir decisões contraditórias.
- [ ] Detectar colisões de destino e duplicação de `fileId` antes de aceitar uma decisão.
- [ ] Definir comportamento fail-closed quando `fileId` estiver ausente, duplicado ou inconsistente.

### 4.3 Resultado e recuperação

- [ ] Especificar resultados tipados: pendente, resolvido, obsoleto, não suportado, conflito inexistente e decisão inválida.
- [ ] Resultado público contém somente paths/tipos/resumos sanitizados; nunca os nós completos.
- [ ] Preservar escolhas pendentes após falha recuperável de persistência, conforme comportamento atual.
- [ ] Limpar revisão e decisões apenas após commit durável bem-sucedido ou invalidação explícita por revisão obsoleta.

## 5. Política por classe de conflito

### 5.1 `delete-modify`

Semântica: um lado removeu o nó que existia na base e o outro lado modificou ou moveu esse nó.

- [ ] Formalizar os três casos: local deletou/remoto modificou; remoto deletou/local modificou; deleção versus alteração de identidade/tipo.
- [ ] Representar explicitamente a escolha de deleção (ausência), sem converter ausência em erro nem restaurar nó implicitamente.
- [ ] Se o usuário escolher o lado que contém o arquivo, preservar o nó completo escolhido, incluindo metadados e partes.
- [ ] Se escolher o lado deletado, remover o nó e validar referências/descendentes.
- [ ] Definir regra para diretório deletado versus filho criado/modificado; não permitir apagar árvore com alterações não resolvidas.
- [ ] Definir como interage com movimento detectado por `fileId`; tratar origem/destino como uma unidade quando aplicável.
- [ ] Testar que a escolha de deleção não remove outro nó que apenas compartilha prefixo de path.

### 5.2 `rename-collision`

Semântica: um arquivo foi movido para destino já ocupado por outro arquivo.

- [ ] Confirmar a identidade dos dois arquivos pela base e `fileId`.
- [ ] Definir opções permitidas: manter o ocupante, aceitar o arquivo movido, ou manter ambos somente se houver destino alternativo seguro.
- [ ] Nunca sobrescrever silenciosamente o ocupante.
- [ ] Validar unicidade de `fileId`, paths normalizados e integridade das partes.
- [ ] Ao aceitar o arquivo movido, resolver explicitamente o destino ocupado; não apagar o ocupante sem decisão explícita.
- [ ] Rejeitar destino igual ao caminho de outro nó após normalização.

### 5.3 `move-modify`

Semântica: um lado moveu o arquivo e o outro modificou a versão que permaneceu na origem.

- [ ] Representar origem, destino, versão movida e versão modificada como um único grupo.
- [ ] Permitir escolher a versão local ou remota completa, preservando a localização coerente daquela versão.
- [ ] Não combinar conteúdo de uma versão com path da outra sem regra explícita.
- [ ] Validar que origem e destino não sejam ocupados por arquivos independentes.
- [ ] Rejeitar decisão se a recomposição produzir duplicidade de identidade ou perder uma das versões.

### 5.4 `move-move`

Semântica: o mesmo arquivo foi movido por ambos os lados para destinos diferentes.

- [ ] Agrupar os dois destinos sob uma única decisão.
- [ ] Permitir escolher o destino local ou remoto.
- [ ] Garantir que o destino não esteja ocupado por outro nó.
- [ ] Remover o caminho alternativo somente como parte da mesma decisão atômica.
- [ ] Testar movimentos em que os destinos colidem após normalização.

### 5.5 Colisões estruturais e de árvore

- [ ] Arquivo local versus diretório remoto no mesmo path.
- [ ] Diretório local versus arquivo remoto no mesmo path.
- [ ] Arquivo criado em um lado enquanto o outro cria descendentes sob o mesmo path.
- [ ] Diretório removido de um lado enquanto o outro cria ou modifica descendentes.
- [ ] Dois arquivos com paths que colidem por normalização.
- [ ] Pai ausente, pai do tipo arquivo ou árvore com nós duplicados/inconsistentes.
- [ ] Definir validação global pós-decisão: paths únicos, pais compatíveis, nenhuma colisão arquivo/diretório e identidade de arquivo sem duplicidade.
- [ ] Não aceitar uma escolha local/remota que apenas esconda o conflito atual e deixe a árvore estruturalmente inválida.

## 6. Implementação em incrementos TDD

### Incremento A — testes de caracterização e validação de árvore

- [ ] Criar testes puros para cada forma de `delete-modify`, rename/move e colisão estrutural.
- [ ] Criar fixtures mínimas base/local/remoto com paths normalizados e `fileId` explícitos.
- [ ] Demonstrar os casos que atualmente bloqueiam e os casos que poderiam ser mesclados automaticamente.
- [ ] Criar validador puro de integridade estrutural do documento candidato, se ainda não existir.
- [ ] Testar duplicidade de path, duplicidade de identidade e conflito pai/filho.
- [ ] Rodar os testes novos e confirmar falha pelo motivo esperado antes da implementação.

### Incremento B — modelo de decisão e aplicação sobre cópias

- [ ] Introduzir modelo interno de conflito agrupado e decisão discriminada.
- [ ] Implementar aplicação de decisões somente em cópias de documentos local/remoto; não tocar no `IndexStore` neste incremento.
- [ ] Implementar operações de adicionar/substituir/remover nós por chave normalizada, com remoção de subárvore explicitamente definida.
- [ ] Implementar resolução de `delete-modify` e validar o merge recomputado.
- [ ] Implementar resolução de `rename-collision`, `move-modify` e `move-move` por grupo.
- [ ] Aplicar validador estrutural após cada decisão e antes do merge final.
- [ ] Rejeitar decisão inválida/unsupported sem alterar escolhas anteriores nem snapshots.
- [ ] Manter merge bloqueado se qualquer conflito permanecer.

### Incremento C — integração transacional no coordinator

- [ ] Adaptar `resolveLatestMergeConflict()` para consumir o contrato discriminado sem enfraquecer a serialização atual.
- [ ] Fazer fetch remoto e validação CAS dentro de `deps.serial`, antes de aplicar decisões.
- [ ] Confirmar que revisão remota/local/base alterada retorna stale e não altera índice, base, checkpoint ou escolhas recuperáveis.
- [ ] Acumular decisões por identidade de grupo, não apenas por path.
- [ ] Recalcular `mergeIndex()` integralmente após cada decisão.
- [ ] Não persistir enquanto o resultado for blocked ou a árvore candidata falhar validação.
- [ ] Quando ready, persistir índice → base → checkpoint/configuração.
- [ ] Reutilizar e ampliar rollback existente; propagar erro agregado se rollback também falhar.
- [ ] Limpar snapshot/decisões somente após commit durável.
- [ ] Garantir que o caminho automático `applyRemoteTransactional()` continue fail-closed para conflitos não decididos.

### Incremento D — `Manter ambos` (somente se comprovadamente seguro)

- [ ] Investigar se o domínio permite duplicar um arquivo mantendo identidade criptográfica/partes sem quebrar deduplicação ou ownership.
- [ ] Definir geração de novo `fileId` e destino único, se isso for permitido pelo contrato real do sistema.
- [ ] Verificar se `wrappedKey` pode ser reutilizada ou precisa ser reencapsulada; não inferir nem manipular criptografia sem contrato explícito.
- [ ] Validar que todas as partes referenciadas pertencem à cópia e continuam recuperáveis.
- [ ] Validar destino livre depois de normalização e contra todos os nós do documento.
- [ ] Testar colisão de nome, falha parcial e rollback.
- [ ] Se não houver mecanismo seguro de duplicação, declarar `keep-both` unsupported nesta versão; não simular a funcionalidade nem criar cópia superficial.

## 7. Matriz mínima de testes

- [ ] Delete local + modify remoto: escolher local (deleção) e escolher remoto (restauração).
- [ ] Modify local + delete remoto: escolher local (restauração) e escolher remoto (deleção).
- [ ] Delete diretório + alteração/criação de descendente.
- [ ] Rename local + destino ocupado remotamente.
- [ ] Rename remoto + destino ocupado localmente.
- [ ] Move local + modify remoto na origem.
- [ ] Move remoto + modify local na origem.
- [ ] Mesmo arquivo movido para destinos diferentes.
- [ ] Mesmo arquivo movido para mesmo destino.
- [ ] Colisão arquivo/diretório nos dois sentidos.
- [ ] Pai arquivo versus filho criado.
- [ ] Destinos que colidem após `keyOf()`.
- [ ] `fileId` ausente, duplicado ou divergente.
- [ ] Partes ausentes/inválidas e identidade inconsistente.
- [ ] Decisão em path que não pertence à revisão.
- [ ] Decisão repetida ou contraditória para o mesmo grupo.
- [ ] Revisão obsoleta após mudança local, base, ID remoto ou conteúdo remoto.
- [ ] Falha de persistência do índice, base e configuração após resolução final.
- [ ] Rollback falhando deve propagar `AggregateError` e não ocultar a falha original.
- [ ] Nenhuma decisão parcial avança checkpoint ou altera bytes persistidos.
- [ ] Nenhum dado sensível aparece em `syncInfo()`, resultados, logs ou auditoria.

## 8. Critérios de aceite

A etapa só pode ser marcada como concluída quando:

1. Cada tipo de conflito de arquivo listado possui política documentada e implementação ou estado explicitamente unsupported com justificativa.
2. Decisões de delete/rename/move são agrupadas atomicamente quando afetam mais de um path.
3. Nenhuma decisão cria árvore inválida, path duplicado ou identidade de arquivo duplicada.
4. Todo conflito não resolvido mantém o merge bloqueado e impede publicação/checkpoint.
5. A validação CAS ocorre antes da mutação, na mesma seção serial.
6. Decisões parciais não gravam índice, base nem checkpoint.
7. Commit e rollback transacionais têm testes de sucesso e falha.
8. `keep-both` só é habilitado se identidade, partes, criptografia e destino estiverem comprovadamente corretos; caso contrário, permanece unsupported.
9. Testes direcionados, `npm run check`, `npm test` e `git diff --check` passam, com resultados registrados.
10. O diff é revisado e não altera IPC/UI nesta etapa.
11. O plano geral é atualizado com evidências, limitações e commits.

## 9. Comandos e evidências esperadas

Executar a partir do worktree correto:

```bat
cd worktrees\frontend-stitch-parity-ts
git status --short --branch
git diff --check
cd apps\desktop
node --test tests\index-merge.test.js tests\index-sync-coordinator-merge-v2.test.js
npm run check
npm test
npm run qa
```

Se `npm test` exceder o limite de execução disponível, registrar como inconclusivo; não marcar como PASS. Reexecutar em janela apropriada até obter exit code 0.

### Evidências executadas em 2026-12-21

- `npm run check` (raiz do worktree): PASS, exit code 0.
- `node --test --test-force-exit tests/index-merge.test.js`: PASS, 21/21.
- `node --test --test-force-exit tests/index-sync-coordinator-merge-v2.test.js`: PASS, 20/20.
- `node --test --test-force-exit tests/index-sync-coordinator-merge.test.js`: PASS, 2/2.
- `npm run qa` (apps/desktop): PASS; validação de protótipos com 0 erros/0 alertas e acceptance gate 22/22.
- `npm test` (raiz do worktree): INCONCLUSIVO; duas execuções excederam o timeout do executor após executar grande quantidade de testes, sem resumo final/exit code. Não classificar a suíte integral como aprovada.
- Avisos `MaxListenersExceededWarning` apareceram durante a suíte integral; não foi estabelecido que causaram o timeout.
- `git diff --check`: PASS antes da atualização desta evidência; repetir após o commit.
- Nenhum código de produção foi alterado nesta rodada; os testes específicos validam o código já presente no HEAD.

## 10. Commit e atualização documental

- [ ] Revisar diffs por arquivo e confirmar que não há mudanças fora do escopo.
- [ ] Stage somente arquivos explicitamente revisados.
- [ ] Criar commit Conventional Commit com justificativa do contrato de resolução.
- [ ] Atualizar `plans/frontend-stitch-parity-ts-completion.md` com escopo concluído, testes, limitações e hash do commit.
- [ ] Confirmar `git status --short --branch` limpo.
- [ ] Não fazer push, merge ou PR.

## 11. Fora do escopo desta etapa

- Resolução de conflitos de metadados.
- Contrato IPC tipado e validação IPC.
- Ativação dos botões/ações de resolução no renderer.
- Testes de concorrência multioperação em nível de sistema além dos testes unitários/integração necessários para validar atomicidade do coordinator; a campanha dedicada de concorrência continua na etapa seguinte.
- Qualquer alteração em worktrees ou planos paralelos.

## 12. Próximo passo após conclusão

Iniciar a etapa de concorrência real e resolução de metadados, mantendo IPC e UI bloqueados até que os contratos de domínio estejam aprovados.
