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
- [ ] Projetar fingerprints e ciclo de vida do snapshot para futura resolução.

### F2 — Contrato seguro de resolução individual
- [ ] Identificador estável do conjunto bloqueado e de cada conflito.
- [ ] Fingerprints separados da base, índice local e índice remoto.
- [ ] Revalidar mensagem remota atual antes de aceitar decisão.
- [ ] Revalidar estado local sob serialização antes de aplicar.
- [ ] Invalidar revisão quando qualquer snapshot mudar.
- [ ] Resolver uma unidade por vez e recalcular o merge completo.
- [ ] Política de arquivo para create/modify/delete, rename/move e colisões.
- [ ] Política separada para conflitos de meta; nunca exibir ou copiar valores do vault.
- [ ] "Manter ambos" somente quando for possível criar cópia sem colisão e com identidade/partes válidas.
- [ ] Não publicar enquanto restar qualquer conflito node/meta.
- [ ] Só avançar checkpoint/base após persistência local confirmada.
- [ ] Falha de persistência mantém bloqueio e revisão recuperável.

### F3 — Implementação
- [x] Expor `mergeConflicts` sanitizado em `syncInfo()`.
- [x] Expor caminho, tipo, presença e tamanho dos lados local/remoto; meta mostra somente presença.
- [x] Renderizar lista de itens bloqueados na aba Sincronizar.
- [x] Limpar a lista quando o conflito for resolvido/limpo.
- [x] Testar que IDs de partes, fileId, wrappedKey e ciphertext não vazam.
- [ ] Implementar snapshot/fingerprint interno e invalidação de revisão obsoleta.
- [ ] Implementar API backend de resolução individual.
- [ ] Implementar operações de resolução para conflitos de arquivo com garantias de preservação.
- [ ] Implementar contrato de resolução de meta.
- [ ] Implementar IPC tipado e validação de entrada.
- [ ] Integrar ações da UI somente depois da política e backend aprovados.
- [ ] Testes de concorrência, snapshot obsoleto, persistência e recuperação.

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
- [x] Testes direcionados de coordinator, syncInfo, renderer, AuthView, IPC e regressões: 40/40 PASS.
- [x] Suíte completa `npm test`: 1.815 PASS, 0 FAIL, 3 SKIP (1.818 total; duração ~203s).
- [x] `git diff --check` final.
- [x] Revisar diffs efetivos e ruído de line endings (`git show --ignore-space-at-eol`).
- [x] Commit da implementação desta etapa (`feat(sync): surface safe conflict review details`).
- [x] Confirmar worktree limpa após commit.

## Evidências da implementação desta etapa
- Commit anterior: `2a6f026`.
- Alterações desta etapa ainda não commitadas:
  - `IndexSyncCoordinator`: resumos sanitizados em memória para conflitos de arquivos e meta, expostos por `syncInfo().mergeConflicts`.
  - Renderer: lista de paths e estados local/nuvem no banner D1, sem expor conteúdo sensível.
  - Auth: controle de ajuda 2FA acessível e IPC dedicado para a FAQ oficial do Telegram.
  - `reconcile-prototype-specs.ts`: reconciliação G19 baseada em evidência, 127/127.
  - Testes novos para sanitização, renderização e IPC 2FA.
- Testes direcionados: 29/29 PASS.
- QA gate: 22/22 PASS.
- Paridade visual: 38/38 PASS.
- `npm run check`: PASS.
- Suíte completa: 1.815 PASS, 0 FAIL, 3 SKIP; execução de 203.429s concluída com exit code 0.

## Próxima ação
Concluir a execução da suíte completa, revisar o diff e commitar esta etapa. Em seguida, projetar e testar fingerprints/revalidação para resolução individual. Não ativar botões de escolha enquanto esse contrato não existir.
