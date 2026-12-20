# Plano de conclusão — frontend-stitch-parity-ts

Data da atualização: 2026-12-20
Branch: `fix/frontend-stitch-parity-ts`
Worktree: `G:\projetos\teledrive\worktrees\frontend-stitch-parity-ts`
Estado: Em execução — revisão de conflitos e QA avançaram; resolução destrutiva individual continua bloqueada por falta de contrato seguro.

## Objetivo
Concluir a reconciliação entre protótipos e produção e implementar um fluxo seguro de revisão/resolução de conflitos multi-dispositivo, sem publicar índices conflitantes, usar snapshots obsoletos ou perder versões local/remota.

## Restrições permanentes
1. Trabalhar somente neste worktree/branch.
2. Não tocar worktrees Rust, connectivity-resilience, sync-functionality-fixes ou arquivos compartilhados de outros planos.
3. Stage por caminhos explícitos; nunca `git add .`.
4. Sem push, merge ou PR sem autorização.
5. TDD: teste vermelho antes da implementação; evidência verde depois.
6. Não tratar controles de protótipo como funcionais sem implementação e teste.
7. Resolução exige revalidar revisão remota, revisão/base e fingerprint local antes de mutar ou publicar.
8. Não remover cópias local/remota sem regra explícita, confirmação e recuperação testada.
9. Nunca expor valores de meta do vault, wrapped keys, partes Telegram, IDs de mensagem ou dados criptográficos no renderer.

## Estado por fase

### F0 — Consolidar estado anterior
- [x] Revisar diff efetivo da correção de `fetchChanges()`.
- [x] `git diff --check` aprovado.
- [x] `npm --workspace=apps/desktop run compile` aprovado.
- [x] Teste direcionado coordinator: 5/5.
- [x] Commit `2a6f026 fix(sync): report blocked remote merge as unapplied`.
- [x] Worktree limpa após o commit.

### F1 — Diagnóstico e contrato de revisão
- [x] Confirmar que `mergeIndex` é puro e fail-closed; resultado blocked não contém documento aplicável.
- [x] Confirmar que o coordinator inicialmente retinha somente paths/timestamp.
- [x] Mapear IPC, syncInfo, renderer e os controles do protótipo.
- [x] Definir payload de revisão sanitizado, sem dados criptográficos/partes/IDs.
- [x] Expor conflitos de node e meta como resumos somente de leitura.
- [x] Manter detalhes em memória; não persistir snapshots sensíveis em claro.
- [x] Definir fingerprints SHA-256 canônicos para base, índice local e índice remoto; ignorar savedAt e ordenação incidental.
- [x] Criar identidade opaca por revisão remota + fingerprints; reter somente hashes/ID em memória.

### F2 — Contrato seguro de resolução individual
- [x] Identificador opaco estável para o conjunto bloqueado (versão mr1).
- [x] Fingerprints separados da base, índice local e índice remoto.
- [x] Guard de validação compara identidade, base, local, ID da mensagem remota e fingerprint remoto.
- [x] Revisão é marcada obsoleta quando base ou índice local mudam.
- [x] Nova aplicação bem-sucedida limpa o snapshot de revisão anterior.
- [x] Adicionar `validateLatestMergeReview()`: busca o índice remoto atual e valida o snapshot dentro da seção serial do coordinator; operação estritamente read-only, sem avançar checkpoint ou mutar índice.
- [x] Criar o primeiro caminho transacional de aplicação sem conflitos: persistir o índice local e aguardar flush antes de gravar a base e avançar o checkpoint.
- [x] Gravar a base transacionalmente via arquivo temporário + rename; falhas são propagadas e não avançam o checkpoint.
- [x] Restaurar o snapshot em memória quando a persistência local falha; base e configuração permanecem intactas.
- [x] Integrar o guard à operação transacional de resolução: fetch remoto, validação CAS e mutação permanecem na mesma seção serial.
- [x] Resolver uma unidade por vez, acumular decisões somente em memória e recalcular o merge completo após cada escolha.
- [x] Implementar o subconjunto seguro de arquivos `modify-modify` e `create-create` (arquivo presente nos dois lados), com escolha explícita `keep-local` ou `accept-remote`.
- [x] Não publicar enquanto restar qualquer conflito node/meta.
- [x] Só avançar checkpoint/base após persistência local confirmada.
- [x] Falhas ao persistir índice, base ou configuração restauram índice/base/checkpoint e mantêm revisão/decisões recuperáveis.
- [ ] Política de arquivo para delete/modify, rename/move, colisões e tipos estruturais.
- [ ] Política separada para conflitos de meta; nunca exibir ou copiar valores do vault.
- [ ] "Manter ambos" somente quando for possível criar cópia sem colisão e com identidade/partes válidas.

### F3 — Implementação
- [x] Expor `mergeConflicts` sanitizado em `syncInfo()`.
- [x] Expor caminho, tipo, presença e tamanho dos lados local/remoto; meta mostra somente presença.
- [x] Renderizar lista de itens bloqueados na aba Sincronizar.
- [x] Limpar a lista quando o conflito for resolvido/limpo.
- [x] Testar que IDs de partes, fileId, wrappedKey e ciphertext não vazam.
- [x] Implementar snapshot de fingerprints em memória, sem persistir documentos nem hashes em claro no disco.
- [x] Implementar validação CAS da revisão contra base/local/remoto e invalidação por obsolescência.
- [x] Encapsular fetch remoto + validação CAS em `validateLatestMergeReview()` sob serialização do coordinator (read-only).
- [x] Implementar API backend de resolução individual com fetch remoto + validação + mutação atômica na mesma seção serial.
- [x] Implementar operações explícitas para o subconjunto de conflito de arquivo suportado; os demais tipos retornam unsupported e permanecem bloqueados.
- [ ] Implementar contrato de resolução de meta.
- [ ] Implementar IPC tipado e validação de entrada.
- [ ] Integrar ações da UI somente depois da política e backend aprovados.
- [x] Testes para mudança local/base, identidade incorreta, mensagem remota nova/alterada/ausente e limpeza após merge pronto.
- [x] Testes de serialização, persistência e recuperação durante resolução (falha de índice, base e configuração).
- [ ] Testes de concorrência real com operações simultâneas e fetch remoto concorrente.

### F4 — Protótipos e QA
- [x] G19 2FA: link substituído por botão acessível; IPC dedicado abre URL fixa oficial `https://telegram.org/faq`.
- [x] Teste do handler do renderer para o canal IPC de ajuda 2FA.
- [x] Reconciliação da especificação G19: 127/127 evidências.
- [x] Validação de protótipos: 14 telas, 421 controles, 424 casos, 0 erros/alertas.
- [x] Especificações: 417 confirmed, 4 partial, 0 unknown.
- [x] Automação: 296 ready, 117 blocked, 10 manual, 1 not-applicable.
- [x] QA gate: 22/22 PASS.
- [x] Paridade visual: 14/14 telas, 17 capturas, 38/38 regiões dentro da tolerância.
- [ ] Três ações de resolução continuam desabilitadas e futuras conforme o protótipo: Manter local, Aceitar nuvem e Manter ambos (cópia).
- [x] Botão 14 "Resolução por item — em breve" permanece placeholder futuro, sem handler destrutivo.

### F5 — Homologação
- [x] `npm --workspace=apps/desktop run compile`.
- [x] `npm --workspace=apps/desktop run check`.
- [x] `npm --workspace=apps/desktop run qa`: 22/22.
- [x] `npm --workspace=apps/desktop run parity`: 38/38 regiões.
- [x] Testes direcionados de fingerprints, coordinator, syncInfo, renderer e regressões: 50/50 PASS.
- [x] Suíte completa após validação remota serial: 1.821 PASS, 0 FAIL, 3 SKIP (1.824 total; ~184s).
- [x] `git diff --check` final.
- [x] Revisar diffs efetivos e ruído de line endings (`git show --ignore-space-at-eol`).
- [x] Commit da implementação desta etapa (`feat(sync): surface safe conflict review details`).
- [x] Confirmar worktree limpa após commit.

## Evidências da implementação desta etapa
- Commits anteriores: `2a6f026` e `e6e3e36`.
- Alterações atuais desta etapa:
  - `indexDocumentFingerprint()`: SHA-256 canônico de rev/meta/nodes, excluindo savedAt e ordenação incidental.
  - `IndexSyncCoordinator`: snapshot efêmero com fingerprints separados de base/local/remoto e ID opaco `mr1`.
  - `mergeReviewStatus()`: detecta mudanças locais/base e publica apenas ID opaco, timestamp e stale; o ID da mensagem remota permanece somente no snapshot interno.
  - `validateMergeReview()`: guard read-only para ID da revisão, base, local, msgId remoto e fingerprint remoto; não aplica alterações.
  - Renderer mostra aviso quando base ou índice local alterou desde a captura.
  - Testes cobrem identidade, snapshots obsoletos, conteúdo remoto alterado, ausência de remoto e limpeza após merge pronto.
- Compilação: PASS.
- Testes direcionados: 50/50 PASS.
- QA acceptance: 22/22 PASS; validação de protótipos sem erros/alertas.
- Paridade visual: 38/38 regiões PASS.
- Suíte completa atualizada: 1.820 PASS, 0 FAIL, 3 SKIP; exit code 0, duração ~182s.
- `git diff --check`: PASS na revisão desta etapa.
- Commit desta etapa: `93e029f feat(sync): fingerprint merge conflict reviews`.
- `git show --check`: PASS; worktree limpa após o commit.
- `validateLatestMergeReview()` agora busca o índice remoto mais recente sob `deps.serial` e aplica o guard existente; o caminho não altera índice, base, checkpoint nem configuração.
- Teste dedicado verifica a ordem serial/fetch/retorno e que o checkpoint permanece intacto.
- Commit desta etapa: `feat(sync): validate merge reviews against latest remote` (HEAD); `git show --check` aprovado e worktree limpa após o commit.

## Evidências adicionais — aplicação transacional
- `applyRemoteTransactional()` é usado por `fetchChanges()` no caminho serial.
- Ordem verificada por teste: persistência do índice local → persistência atômica da base → atualização da configuração/checkpoint.
- Teste de falha de persistência local: rejeição propagada, snapshot em memória restaurado, base byte-idêntica e checkpoint inalterado.
- Validação anterior: compile PASS; check PASS; testes direcionados de coordinator/merge/syncInfo/backup CAS 35/35 PASS; `git diff --check` PASS.
- Resolução individual agora revalida o snapshot remoto e o fingerprint local/base dentro de `deps.serial`.
- Decisões `keep-local` / `accept-remote` são acumuladas em memória; o merge integral é recalculado a cada chamada e só grava quando não restam conflitos.
- Escopo permitido: somente `modify-modify` e `create-create` em que ambos os lados são arquivos. Meta, delete/modify, rename/move, colisões estruturais e "manter ambos" continuam bloqueados.
- Rollback rebaseia o save pump do IndexStore contra o snapshot real do disco; isso evita que o merge de três vias reimporte o documento rejeitado.
- Fingerprint ignora o nó raiz sintético, cujos timestamps mudam em cada `fromJSON()`; conteúdo real e metadados continuam protegidos.
- Validação desta rodada: compile PASS; check PASS; testes direcionados de merge/coordinator/syncInfo/backup CAS 62/62 PASS; `git diff --check` PASS.
- QA acceptance gate reexecutado: 22/22 PASS; validação de protótipos: 14 telas, 421 controles, 424 casos, zero erros/alertas.
- Suíte completa (`npm test`) reexecutada, mas excedeu novamente o limite de 300s; não há resultado global conclusivo nesta rodada.
- UI e IPC permanecem desabilitados/não expostos até concluir as políticas restantes e validar concorrência real.

## Evidências — resolução transacional individual
- `resolveLatestMergeConflict(reviewId, path, choice)` executa fetch remoto e validação CAS dentro da mesma seção serial.
- Cada escolha é vinculada ao caminho e revisão atual; revisão remota/local/base obsoleta é rejeitada sem mutação.
- Decisões parciais ficam apenas em memória e retornam os caminhos ainda bloqueados; nenhuma persistência/checkpoint ocorre enquanto houver conflito.
- Quando todos os conflitos suportados são resolvidos, ordem de commit: índice local → base remota original → configuração/checkpoint.
- Falhas de persistência do índice, da base e do checkpoint foram testadas tanto na aplicação automática quanto na resolução individual; rollback restaura o documento local e a base, mantém o checkpoint anterior e conserva a revisão para retry. Se o próprio rollback falhar, o erro agregado é propagado em vez de ocultado.
- `IndexStore.restoreFromJSON(data, diskBase)` permite rollback sem reimportar o payload rejeitado do disco pelo merge pump.
- `indexDocumentFingerprint()` ignora a raiz sintética reconstruída em cada load, evitando falsos stale após rollback.
- Testes focados: 62/62 PASS; compile/check/diff-check PASS; QA gate 22/22 PASS.

## Próxima ação
Implementar testes de concorrência real e ampliar a política para conflitos delete/modify, rename/move e colisões, incluindo cópia "manter ambos" com identidade e partes válidas. Definir resolução separada de metadados sem expor valores do vault. Só então criar IPC tipado e ligar controles da UI; não habilitar ações para tipos ainda não suportados.
