# Plano de correção — resiliência do pool Telegram e sincronização

**Data:** 31/12/2026 | **Status:** Planejamento; implementação pendente | **Prioridade:** Crítica

## Objetivo e requisitos

- Permitir ativar/desativar individualmente cada conta auxiliar do pool.
- Detectar conta inválida, desativá-la automaticamente e persistir estado, motivo, data e origem da mudança.
- Ao desativar uma conta inválida, migrar automaticamente uploads e downloads em andamento para outra conta saudável, preservando checkpoints e sem exigir pausa/retomada manual.
- Erros HTTP 500 não podem interromper a sincronização da raiz: aplicar retry ao arquivo afetado e continuar os demais.
- FLOOD_WAIT e falhas temporárias não desativam contas.
- Sem alternativa disponível, deixar operação pendente e recuperável, sem bloquear worker nem declarar sucesso.

A conta principal permanece protegida contra desativação acidental e segue a política de fallback atual, salvo decisão arquitetural fundamentada.

## Evidências

Logs de 31/12/2026 em `%APPDATA%/TeleVault/dados/logs/main-2026-12-31.6.log` e `.7.log` mostram falhas recorrentes da raiz `C:\Users\admin\Music Drive`; às 17:00:35 ocorreu `EUPLOADOWNERUNAVAILABLE` para `bot-mybxhy77-12`, o PUT falhou e o lote de 2.808 arquivos terminou com `resultado: falha`. A parte ficou em `retry-park` até timeout. Também houve FLOOD_WAIT de 3–4 segundos e espera de 920 segundos em `auth.ImportBotAuthorization`. Após envio do índice, a publicação não foi confirmada e partes antigas permaneceram no journal.

Não classificar todo HTTP 500 como conta inválida: distinguir status HTTP de códigos estruturados como `EUPLOADOWNERUNAVAILABLE`.

## Fase 0 — baseline e inventário

- [ ] Registrar branch, worktree, status Git e alterações locais; preservar todo trabalho existente.
- [ ] Executar `npm run check` e `npm test` antes de editar.
- [ ] Ler integralmente os módulos e contratos IPC/configuração envolvidos.
- [ ] Mapear caminhos completos de upload e download, seleção de conta, lease, cancelamento, retry, checkpoint e journal.
- [ ] Confirmar arquivos TS fonte e artefatos JS gerados/consumidos; alterar o caminho canônico.
- [ ] Mapear testes de BotPool, BotSessionManager, upload/download, retry-park, local-sync, journal e índice.

Arquivos candidatos: `telegram/bot-pool.ts`, `bot-sessions.ts`, `upload.ts`, `storage.ts`, `webdav/put-upload.ts`, `webdav/put.ts`, fluxo GET, `local-sync/manager.js`, `remote-client.ts`, `engine/engine-types.ts`, `engine-facade.ts`, `options-manager.ts`, renderer `options-bots.ts` e `options-view.ts`. Confirmar caminhos no inventário antes de alterar.

## Fase 1 — modelo persistente de contas

- [ ] Adicionar `enabled` ao modelo; configuração antiga sem o campo migra como habilitada.
- [ ] Manter IDs estáveis ao editar/remover contas.
- [ ] Persistir `enabled`, `disabledReason`, `disabledAt` e origem manual/automática; nunca registrar token/sessão.
- [ ] Separar habilitação configurada pelo usuário da saúde operacional: saudável, validando, limitada, inválida ou indisponível.
- [ ] Desativação manual não pode ser revertida automaticamente. Reativação de conta desativada automaticamente exige ação explícita e validação bem-sucedida.
- [ ] Expor IPC tipado e validado para ativar/desativar por ID; atualizar o pool em runtime sem recriá-lo nem perder leases.
- [ ] Novas aquisições ignoram imediatamente contas desabilitadas; leases ativas são sinalizadas para migração.
- [ ] Renderer recebe apenas estado sanitizado, nome, motivo e quantidade de operações; token continua mascarado.


## Fase 2 — classificação e validação

Criar classificador central, testável e compartilhado por upload/download.

**Desativar automaticamente somente quando comprovadamente permanente:** token inválido/revogado/rejeitado; sessão definitivamente revogada ou não autorizada; conta banida/desabilitada; falha permanente de autenticação que prove impossibilidade de uso.

**Não desativar:** FLOOD_WAIT; ETIMEDOUT/ECONNRESET; falhas de rede; indisponibilidade temporária; HTTP 429/500/502/503/504; timeout transitório ao importar/criar sessão.

- [ ] Não tratar qualquer exceção de `getOrCreateSession` como conta inválida.
- [ ] Erros ambíguos ficam degradados/pendentes de validação, com retry limitado.
- [ ] Validar ao criar/recuperar sessão e após erro de autenticação.
- [ ] Single-flight por conta para evitar validações concorrentes.
- [ ] Desativar e persistir somente erros permanentes; emitir evento para UI e coordenadores.
- [ ] Fornecer ação de revalidar/reativar.

## Fase 3 — migração automática de uploads/downloads

- [ ] Associar cada operação/parte à conta e lease responsáveis, com ID estável.
- [ ] Ao invalidar conta, bloquear novas leases, cancelar cooperativamente o transporte afetado e liberar slot exatamente uma vez.
- [ ] Reagendar em conta habilitada/saudável respeitando concorrência global.
- [ ] Downloads também devem trocar transporte e retomar do último offset confirmado.
- [ ] Sem alternativa, manter pendente recuperável com motivo/próxima tentativa; não esperar timeout genérico de 90 s.
- [ ] Desativação manual com operações em andamento inicia a mesma migração segura.
- [ ] Se owner persistido ficar inválido, atualizar propriedade transacionalmente antes de enviar novas partes; reconciliar destino antes de migrar operações com owner fixo.
- [ ] Preservar `randomId`, uploadId, identidade, hash, offset e checkpoints.
- [ ] Resultado ambíguo exige reconciliação antes de reenviar, para evitar duplicatas.
- [ ] Checkpoint só avança após confirmação real.
- [ ] Single-flight por operação impede duas migrações simultâneas; eventos tardios do worker antigo não podem alterar estado novo.
- [ ] Liberar lease/semáforo/slot em sucesso, erro, cancelamento, timeout e desativação.

### Retry-park

- [ ] Conta inválida: migrar imediatamente. Erro temporário: backoff. Intervenção humana somente para caso irrecuperável.
- [ ] Definir limite de tentativas, timeout total, backoff exponencial e jitter.
- [ ] Exibir conta atual, tentativa, motivo e estado de recuperação na transferência.


## Fase 4 — HTTP 500 e isolamento por arquivo

- [ ] HTTP 500 é transitório por padrão e nunca deve derrubar sozinho a raiz.
- [ ] Distinguir status HTTP de código de aplicação: 500 + `EUPLOADOWNERUNAVAILABLE` aciona classificação da conta; 500 genérico recebe retry.
- [ ] Retry por arquivo com backoff exponencial limitado, jitter e respeito a Retry-After.
- [ ] Aplicar política transitória equivalente a 429/502/503/504.
- [ ] Erro permanente de um arquivo vira pendência/falha individual; demais arquivos continuam.
- [ ] Ao esgotar tentativas, manter arquivo pendente com motivo e próximo retry, sem loop agressivo e sem parar a raiz.
- [ ] Lote retorna resultado individual: concluído, retry agendado, falha permanente ou cancelado.
- [ ] Usar worker pool limitado ou `Promise.allSettled`; rejeição de item não aborta os demais.
- [ ] Manter concorrência global entre raízes, impedir duplicatas da mesma chave e coalescer alterações do arquivo durante upload.
- [ ] Distinguir erro de arquivo/servidor de erro estrutural da raiz (raiz removida, permissão global, journal inacessível, cancelamento explícito).
- [ ] Contabilizar descobertos, despachados, concluídos, pendentes, retries e falhos.
- [ ] Aplicar isolamento a upload e download. Download deve usar temporário, validar tamanho/hash e fazer rename atômico; nunca substituir arquivo válido por conteúdo incompleto.

## Fase 5 — FLOOD_WAIT e capacidade

- [ ] Rate limit isolado por conta/lane.
- [ ] Conta limitada sai da seleção até `rateLimitedUntil`; outras contas saudáveis continuam.
- [ ] Se todas estiverem limitadas, aguardar a menor recuperação com cancelamento cooperativo, sem busy loop.
- [ ] Nunca desativar por FLOOD_WAIT, mesmo longo, inclusive em `auth.ImportBotAuthorization`.
- [ ] Migrar owner limitado quando seguro e compatível com semântica da publicação.
- [ ] Medir throughput, latência, flood, retry e espera por conta.

## Fase 6 — interface

- [ ] Controle acessível ativar/desativar em cada linha de bot nas configurações.
- [ ] Mostrar habilitação e saúde: saudável, limitada, validando, inválida ou indisponível.
- [ ] Exibir motivo e distinguir desativação manual/automática.
- [ ] Atualização em tempo real; informar se operações migraram ou aguardam alternativa.
- [ ] Ação revalidar/reativar.
- [ ] Ao desativar conta com operações em andamento, explicar migração e executá-la.
- [ ] Manter tokens mascarados; renderer nunca recebe token integral.
- [ ] Atualizar contadores de configuradas, habilitadas, saudáveis e limitadas.
- [ ] Garantir labels, teclado, foco e feedback.


## Fase 7 — journal, índice e reconciliação

- [ ] Persistir por arquivo classe de erro, tentativas, próximo retry, última conta e estado.
- [ ] Persistir mudança de owner antes de despachar novas partes.
- [ ] Recuperar operações no startup sem duplicar publicação.
- [ ] Reconciliar uploads ambíguos com mensagens/partes existentes antes de repetir.
- [ ] Após publicar índice, confirmar releitura/visibilidade antes de liberar partes antigas.
- [ ] Manter partes antigas retidas enquanto publicação não estiver confirmada.
- [ ] Diagnosticar journal corrompido/incompleto; não substituir silenciosamente por journal vazio.
- [ ] Reconciliação idempotente entre journal, arquivos locais e índice remoto, com relatório de divergências.

## Fase 8 — observabilidade

Adicionar logs estruturados (sem segredos) para ativação/desativação; validação e classe de erro; lease adquirida/liberada/perdida; migração; retry agendado/executado/esgotado; HTTP 500 por arquivo; contadores de lote; pausa/retomada; reconciliação.

Métricas: operações concluídas/pendentes/falhas; erros por classe/código; contas habilitadas/saudáveis/limitadas/desabilitadas; migrações bem-sucedidas/falhas; tempo de recuperação; operações em retry-park; memória e operações em voo. Nunca registrar tokens, sessões ou conteúdo.

## Fase 9 — testes de regressão/fault injection

- [ ] Bot desativado manualmente não recebe novas leases.
- [ ] Desativar bot em voo migra upload e download sem perda.
- [ ] Token inválido/revogado desativa automaticamente e persiste motivo.
- [ ] FLOOD_WAIT, timeout e falha de rede não desativam conta.
- [ ] Reativação exige validação; estado persiste após reinício e IDs não mudam.
- [ ] Conta principal não é desativada acidentalmente.
- [ ] Upload troca de conta preservando randomId/checkpoints; download retoma offset confirmado.
- [ ] Resultado ambíguo não gera duplicata; leases/slots liberam exatamente uma vez.
- [ ] Sem alternativa, operação fica pendente e recuperável.
- [ ] HTTP 500 em um arquivo recebe retry enquanto outros avançam.
- [ ] HTTP 500 persistente esgota tentativas e mantém arquivo pendente, sem parar raiz.
- [ ] 429 respeita Retry-After; 502/503/504 seguem política transitória.
- [ ] Erro permanente individual não cancela lote; erro estrutural da raiz continua sinalizado.
- [ ] Pausar/retomar/reiniciar não duplica nem perde checkpoints.
- [ ] Índice não confirmado mantém partes antigas; confirmação libera apenas partes seguras.
- [ ] Journal corrompido é diagnosticado sem apagar estado; reconciliação é idempotente.

## Fase 10 — validação e entrega

- [ ] Rodar testes focados isoladamente e em grupos.
- [ ] Executar `npm run check`, `npm test` e `npm run qa` (se disponível).
- [ ] Fault injection com Telegram simulado: conta inválida, FLOOD_WAIT, timeout, HTTP 500, troca de owner e falha de download.
- [ ] Soak test com falhas alternadas e retomadas.
- [ ] Verificar progresso contínuo, ausência de duplicatas, checkpoints preservados, leases sem vazamento e nenhum falso sucesso.
- [ ] Corrigir todas as falhas de CI; não deixar PR vermelho/pendente sem investigar e registrar bloqueio externo real.
- [ ] Atualizar documentação e plano com evidências reais.

## Critérios de aceite

1. Cada bot auxiliar pode ser ativado/desativado individualmente.
2. Conta inválida é desativada automaticamente com motivo persistido e visível.
3. Uploads e downloads migram automaticamente para conta saudável, preservando integridade.
4. FLOOD_WAIT e falhas temporárias não desativam contas.
5. HTTP 500 não interrompe a raiz; arquivo afetado recebe retry e os demais continuam.
6. Falhas permanentes individuais ficam visíveis como pendências.
7. Pausar, retomar e reiniciar não causam perda, duplicação ou progresso falso.
8. Journal e índice permanecem reconciliados.
9. Testes e CI ficam verdes.

## Ordem de implementação

1. Baseline/inventário.
2. Classificador de erros e testes.
3. Modelo persistente de contas.
4. BotPool dinâmico e desativação automática.
5. Migração de uploads.
6. Migração de downloads.
7. Isolamento por arquivo e retry HTTP 500 em local-sync.
8. Retry-park, journal e reconciliação do índice.
9. Interface.
10. Fault injection, soak test, documentação e CI.

**Regra:** TDD obrigatório (teste vermelho, correção mínima, teste verde), preservar checkpoints/dados existentes e usar Conventional Commits e PRs em português brasileiro correto.

## Atualização da worktree — inventário de 2026-12-31

**Worktree:** `worktrees/resiliencia-pool-telegram-sync`  
**Branch:** `fix/resiliencia-pool-telegram-sync`  
**HEAD:** `b1045aea`; `origin/develop` atual: `eccb25cb`. A branch está um commit atrás e não tem commits exclusivos, mas contém alterações locais importantes que ainda não foram commitadas.

### Estado encontrado
- 20 arquivos alterados (20 arquivos no diff): 357 inserções e 85 remoções.
- Alterações em configuração persistente, BotPool, BotSessionManager, upload/download, local-sync, renderer e opções de bots.
- Novos arquivos: `src/telegram/bot-errors.ts` e testes de persistência/classificação de conta, estado do pool, resiliência HTTP e migração de owner.
- Nenhuma PR aberta identificada para esta branch.
- A cópia deste plano foi adicionada à pasta `plans/` desta worktree; as alterações de produção existentes foram preservadas e não foram editadas nesta auditoria.

### Próximas etapas obrigatórias
1. Revisar integralmente cada diff e os oito testes novos, confirmar que nenhum token/sessão é exposto e que a conta principal continua protegida.
2. Executar baseline `npm run check`, suíte existente e testes focados antes de qualquer nova alteração.
3. Atualizar o plano com uma matriz de requisitos → implementação → teste, distinguindo o que já está implementado, parcial ou ausente.
4. Completar as fases sem descartar mudanças locais; aplicar TDD e testar migração de uploads e downloads, retry-park, HTTP 500, FLOOD_WAIT e persistência após reinício.
5. Integrar `origin/develop` somente depois de validar a branch e preservar o trabalho local; reconciliar alterações em BotPool, upload e PUT por comportamento, nunca escolhendo um lado inteiro.
6. Executar check, compile, QA do workspace, testes focados, suíte completa e fault injection; criar PR para `develop` somente com evidências verdes.
7. Validar pós-merge e remover a worktree somente depois de confirmar que todos os arquivos e comportamentos foram integrados.

**Bloqueio atual:** alterações locais ainda não validadas; não fazer reset, clean, checkout, rebase ou merge até concluir inventário, baseline e classificação.

