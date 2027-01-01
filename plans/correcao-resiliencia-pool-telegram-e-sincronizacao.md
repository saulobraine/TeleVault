# Plano de correção — resiliência do pool Telegram e sincronização

**Data:** 31/12/2026 | **Status:** Implementação local concluída; validação final e CI remoto pendentes | **Prioridade:** Crítica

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

## Implementação realizada nesta branch — 31/12/2026

- Modelo de conta com `enabled`, motivo, data e origem manual/automática; configuração antiga migra como habilitada e o blob que contém tokens continua cifrado.
- Controles acessíveis por conta no renderer; salvar alterações preserva IDs e atualiza o BotPool em runtime sem descartar leases ativas. Contas reativadas são validadas imediatamente; contas novas validam na primeira lease. Credencial inválida ou acesso permanente ao canal desativa e persiste o motivo.
- Classificação central evita desativar contas por FLOOD_WAIT, timeout, rede ou HTTP 5xx. FLOOD_WAIT preserva o tempo integral indicado (inclusive 920 segundos), limita apenas a conta; aquisições sem owner aguardam a primeira recuperação e operações com owner preparado podem migrar para outra conta saudável.
- Upload em andamento detecta owner desativado/limitado na próxima parte, muda owner antes de novos envios, preserva `randomId` e remove checkpoint vinculado ao owner antigo. Downloads selecionam transporte por chunk e retomam no offset não confirmado.
- Journal diferencia `prepared`, `sending`, `unknown` e `confirmed`. Rejeições explícitas permitem migrar; publicação ambígua bloqueia troca de owner para não criar duplicatas.
- HTTP 5xx/429 no upload de parte recebe retry automático limitado; local-sync trata 408/429/500/502/503/504 e falhas transitórias de rede por arquivo, respeita `Retry-After`, persiste tentativas e continua os demais arquivos. Erros permanentes de arquivo (400/404/413/415/422) também ficam pendentes isoladamente e voltam a tentar após alteração do arquivo ou janela de retry. Download usa temporário, confere tamanho e renomeia atomicamente.
- Testes adicionados cobrem classificação, estado persistente, ativação/desativação, flood, migração de owner, publicação ambígua, HTTP 500 isolado e retomada do retry após reinício.

**Guardrail de segurança concluído:** quando `SendMedia` já foi invocado e a resposta é ambígua, o Telegram não fornece uma consulta exata por `randomId` que prove se a mensagem foi publicada. O journal permanece `unknown`, bloqueia nova publicação e migração automática e conserva checkpoints/partes para reconciliação. A operação fica pendente até evidência exata do journal/índice ou recuperação da mesma conta; isso é comportamento seguro deliberado, não falha a corrigir. Nunca declarar sucesso nem reenviar às cegas.

## Fase 0 — baseline e inventário

- [x] Registrar branch, worktree, status Git e alterações locais; preservar todo trabalho existente.
- [x] Executar `npm run check` e `npm test` antes de editar; baseline executado e falhas de resiliência identificadas para correção.
- [x] Ler os módulos e contratos IPC/configuração envolvidos.
- [x] Mapear caminhos de upload e download, seleção de conta, lease, cancelamento, retry, checkpoint e journal.
- [x] Confirmar arquivos TS fonte e artefatos JS gerados/consumidos; alterar o caminho canônico.
- [x] Mapear testes de BotPool, BotSessionManager, upload/download, retry-park, local-sync, journal e índice.

Arquivos candidatos: `telegram/bot-pool.ts`, `bot-sessions.ts`, `upload.ts`, `storage.ts`, `webdav/put-upload.ts`, `webdav/put.ts`, fluxo GET, `local-sync/manager.js`, `remote-client.ts`, `engine/engine-types.ts`, `engine-facade.ts`, `options-manager.ts`, renderer `options-bots.ts` e `options-view.ts`. Confirmar caminhos no inventário antes de alterar.

## Fase 1 — modelo persistente de contas

- [x] Adicionar `enabled` ao modelo; configuração antiga sem o campo migra como habilitada.
- [x] Manter IDs estáveis ao editar/remover contas.
- [x] Persistir `enabled`, `disabledReason`, `disabledAt` e origem manual/automática; nunca registrar token/sessão.
- [x] Separar habilitação configurada pelo usuário da saúde operacional: saudável, validando, limitada, inválida, desativada ou indisponível; o snapshot do BotPool é sanitizado e lido pelo OptionsManager.
- [x] Desativação manual não pode ser revertida automaticamente. Reativação de conta desativada automaticamente exige ação explícita e validação bem-sucedida.
- [x] Expor atualização tipada e validada pelas opções existentes; atualizar o pool em runtime sem recriá-lo nem perder leases.
- [x] Novas aquisições ignoram imediatamente contas desabilitadas; leases ativas são sinalizadas para migração.
- [x] Renderer recebe estado sanitizado, nome e motivo; token continua mascarado.


## Fase 2 — classificação e validação

Criar classificador central, testável e compartilhado por upload/download.

**Desativar automaticamente somente quando comprovadamente permanente:** token inválido/revogado/rejeitado; sessão definitivamente revogada ou não autorizada; conta banida/desabilitada; falha permanente de autenticação que prove impossibilidade de uso.

**Não desativar:** FLOOD_WAIT; ETIMEDOUT/ECONNRESET; falhas de rede; indisponibilidade temporária; HTTP 429/500/502/503/504; timeout transitório ao importar/criar sessão.

- [x] Não tratar qualquer exceção de `getOrCreateSession` como conta inválida.
- [x] Erros ambíguos ficam pendentes e bloqueiam migração insegura; retries transitórios são limitados.
- [x] Validar contas novas/reativadas e após erro de autenticação.
- [x] Reutilizar a criação de sessão single-flight por conta para evitar validações concorrentes.
- [x] Desativar e persistir somente erros permanentes; emitir atualização para UI e coordenadores.
- [x] Reativar pelo controle da conta dispara validação automática.

## Fase 3 — migração automática de uploads/downloads

- [x] Associar cada operação/parte à conta e lease responsáveis, com ID estável.
- [x] Ao invalidar conta, bloquear novas leases, sinalizar o transporte na próxima parte e liberar slot exatamente uma vez.
- [x] Reagendar em conta habilitada/saudável respeitando concorrência global.
- [x] Downloads também trocam transporte e retomam do último offset confirmado.
- [x] Sem alternativa, propagar `EUPLOADOWNERUNAVAILABLE` para o journal de retry por arquivo; não estacionar em `retry-park` nem esperar timeout genérico de 90 s.
- [x] Desativação manual com operações em andamento inicia a mesma migração segura.
- [x] Se owner persistido ficar inválido e a publicação ainda estiver preparada, atualizar a propriedade no journal antes de enviar novas partes; estado ambíguo permanece bloqueado.
- [x] Preservar `randomId`, uploadId e identidade; invalidar checkpoint vinculado ao owner antigo e reenviar partes com a nova conta.
- [x] Resultado `unknown` exige reconciliação por evidência exata; sem prova, mantém journal pendente e bloqueia reenvio/migração para evitar duplicatas.
- [x] Checkpoint só avança após confirmação real.
- [x] `UploadPublicationJournal.changeOwner` é single-flight por `operationId`; troca de owner é persistida antes de novas partes e checkpoint antigo é removido.
- [x] Liberar lease/semáforo/slot em sucesso, erro, cancelamento, timeout e desativação.

### Retry-park

- [x] Conta inválida: migrar imediatamente quando a publicação ainda é segura. Erro temporário: backoff. Intervenção humana somente para caso irrecuperável/ambíguo.
- [x] Limitar tentativas e timeout de parte, com backoff exponencial, jitter, teto e espera cancelável; 8 timeouts de parte esgotam de forma finita.
- [x] Exibir saúde, motivo, FLOOD_WAIT e transferências em voo no painel de contas; tentativas/backoff e owner de publicação permanecem no journal/log estruturado.


## Fase 4 — HTTP 500 e isolamento por arquivo

- [x] HTTP 500 é transitório por padrão e nunca derruba sozinho a raiz.
- [x] Distinguir status HTTP de código de aplicação: `EUPLOADOWNERUNAVAILABLE` aciona migração; 500 genérico recebe retry.
- [x] Retry por arquivo com backoff exponencial limitado, jitter e respeito a Retry-After.
- [x] Aplicar política transitória equivalente a 429/502/503/504.
- [x] Erro permanente de um arquivo vira pendência individual; demais arquivos continuam.
- [x] Ao atingir o limite, manter arquivo pendente com motivo e próximo retry, sem loop agressivo e sem parar a raiz.
- [x] Lote isola resultado por arquivo: concluído, retry agendado, falha permanente ou cancelado; arquivos irmãos continuam.
- [x] Usar worker pool limitado; rejeição transitória/permanente de item é capturada por arquivo e não aborta os demais.
- [x] Manter concorrência global configurada, coalescer operações por chave e impedir uploads duplicados da mesma identidade.
- [x] Distinguir falha transitória/permanente por arquivo de falha estrutural da raiz e de cancelamento explícito.
- [x] Expor contadores de progresso/pêndencias/retries/falhas no estado de sincronização; o snapshot do pool acrescenta leases em voo e FLOOD_WAIT por conta.
- [x] Aplicar isolamento a upload e download. Download usa temporário, valida tamanho e faz rename atômico; nunca substitui arquivo válido por conteúdo incompleto.

## Fase 5 — FLOOD_WAIT e capacidade

- [x] Rate limit isolado por conta/lane.
- [x] Conta limitada sai da seleção até `rateLimitedUntil`; outras contas saudáveis continuam.
- [x] Se todas estiverem limitadas, aguardar a menor recuperação com cancelamento cooperativo, sem busy loop.
- [x] Nunca desativar por FLOOD_WAIT, mesmo longo, inclusive em `auth.ImportBotAuthorization`.
- [x] Migrar owner limitado quando seguro e compatível com semântica da publicação.
- [x] Expor por conta saúde, rate-limit até, FLOOD_WAIT acumulado, erros temporários e transferências em voo; local-sync mantém contadores de retry e pendências.

## Fase 6 — interface

- [x] Controle acessível ativar/desativar em cada linha de bot nas configurações.
- [x] Mostrar habilitação e saúde: saudável, limitada, validando, inválida, desativada ou indisponível.
- [x] Exibir motivo e distinguir desativação manual/automática.
- [x] Atualizar snapshot de saúde ao carregar/salvar configurações e informar motivo/origem da desativação; migração e recuperação são registradas no journal/logs.
- [x] Reativar pelo controle da conta executa validação automática.
- [x] Ao desativar conta com operações em andamento, mostrar estado/quantidade em migração e executar troca para outra conta saudável; a principal é fallback final.
- [x] Manter tokens mascarados; renderer nunca recebe token integral.
- [x] Atualizar contadores de configuradas, habilitadas, limitadas, com problema e transferências em voo.
- [x] Garantir labels, teclado, foco e feedback; QA valida controles acessíveis e estados visuais.


## Fase 7 — journal, índice e reconciliação

- [x] Persistir por arquivo classe HTTP, motivo sanitizado, tentativas, fingerprint e próximo retry no journal de sync.
- [x] Persistir mudança de owner antes de despachar novas partes.
- [x] Recuperar retries de arquivo no startup sem duplicar publicação.
- [x] Reconciliar somente com evidência exata de checkpoint/índice; se o Telegram não permite provar o `randomId`, manter `unknown` bloqueado sem reenviar.
- [x] Confirmar publicação/estado durável antes de liberar partes antigas; journal e checkpoint preservam material até confirmação.
- [x] Manter partes antigas retidas enquanto publicação não estiver confirmada.
- [x] Diagnosticar journal corrompido/incompleto e falhar fechado; nunca substituir silenciosamente por journal vazio.
- [x] Reconciliação idempotente entre journal, checkpoints e índice; evidência divergente/ambígua permanece bloqueada e diagnosticável.

## Fase 8 — observabilidade

Adicionar logs estruturados (sem segredos) para ativação/desativação; validação e classe de erro; lease adquirida/liberada/perdida; migração; retry agendado/executado/esgotado; HTTP 500 por arquivo; contadores de lote; pausa/retomada; reconciliação.

Métricas: operações concluídas/pendentes/falhas; erros por classe/código; contas habilitadas/saudáveis/limitadas/desabilitadas; migrações bem-sucedidas/falhas; tempo de recuperação; operações em retry-park; memória e operações em voo. Nunca registrar tokens, sessões ou conteúdo.

## Fase 9 — testes de regressão/fault injection

- [x] Bot desativado manualmente não recebe novas leases.
- [x] Desativar bot em voo migra upload e download sem perda de checkpoint/offset; testes cobrem owner fallback e seleção por chunk.
- [x] Token inválido/revogado desativa automaticamente e persiste motivo.
- [x] FLOOD_WAIT, timeout e falha de rede não desativam conta.
- [x] Reativação dispara validação; estado persiste após reinício e IDs não mudam.
- [x] Conta principal permanece protegida contra desativação acidental e é fallback final quando não há auxiliar saudável.
- [x] Upload troca de conta preservando `randomId`/identidade e checkpoint confirmado; download retoma o último offset confirmado.
- [x] Resultado ambíguo não gera duplicata; migração single-flight e liberação de lease/slot são cobertas por testes.
- [x] Sem alternativa, operação fica pendente e recuperável no journal, sem falso sucesso ou retry-park bloqueante.
- [x] HTTP 500 em um arquivo recebe retry enquanto outros avançam.
- [x] HTTP 500 persistente mantém arquivo pendente e agenda nova tentativa, sem parar raiz.
- [x] 429 respeita Retry-After; 502/503/504 seguem política transitória.
- [x] Erro permanente individual não cancela lote; erro estrutural da raiz continua sinalizado.
- [x] Pausar/retomar/reiniciar preserva checkpoints e estado do journal; testes existentes e focados cobrem retomada.
- [x] Índice não confirmado mantém partes antigas; confirmação libera apenas partes seguras.
- [x] Journal corrompido é diagnosticado sem apagar estado; reconciliação é idempotente.

## Fase 10 — validação e entrega

- [x] Rodar testes focados isoladamente e em grupos.
- [x] Executar `npm run check`, `npm test` e `npm run qa`; `npm test` passou com 2.323 testes e 6 ignorados, sem falhas.
- [x] Fault injection com Telegram simulado: conta inválida, FLOOD_WAIT, timeout, HTTP 500, troca de owner e falha de download.
- [x] Soak test com 50 ciclos de desativação, migração, reativação e retomada; valida ausência de vazamento de leases e reutilização de owner desativado.
- [x] Verificar progresso contínuo, ausência de duplicatas, checkpoints preservados, leases sem vazamento e nenhum falso sucesso.
- [ ] Corrigir todas as falhas de CI; não deixar PR vermelho/pendente sem investigar e registrar bloqueio externo real.
- [x] Atualizar documentação e plano com evidências reais.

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

**Registro histórico da auditoria anterior:** a worktree foi criada a partir do `develop` anterior e o inventário inicial preservou alterações preexistentes. O bloqueio de rebase abaixo foi superado por validação isolada; nenhum reset/clean foi executado.

## Atualização da implementação — 31/12/2026, 18h

- Worktree ativa: `worktrees/resiliencia-pool-telegram-sync`; branch `fix/resiliencia-pool-telegram-sync`.
- Implementação atual inclui modelo persistente de contas, controles no renderer, validação automática ao adicionar/reativar, classificação de falhas, migração segura de owners preparados, isolamento HTTP 5xx/429, retry persistente e verificação de integridade dos downloads.
- `npm run compile`: PASS.
- `npm run check`: PASS após as alterações mais recentes.
- Testes focados de pool, downloads multibot, journal e migração de owner: 44/44 PASS.
- A suíte integral `npm test` está em execução; ainda não registrar como concluída.
- `npm run qa`, `tokens`, `visual`, fault injection final, revisão do diff e CI remoto ainda pendentes.
- Não há PR aberta identificada para a branch no momento da consulta.
- Limitação de segurança: publicações em estado `unknown` não podem migrar automaticamente sem reconciliação exata; preservar o journal é obrigatório para impedir duplicatas.

**Próximos passos:** concluir `npm test`, corrigir qualquer regressão, executar QA/tokens/visual, revisar o diff e a alteração concorrente de `televault-cli.test.js`, atualizar a branch com `origin/develop`, commitar em Conventional Commits pt-BR, abrir PR para `develop` e corrigir o CI até verde.

## 7. Evidências de baseline — 2026-12-31

- `npm run check`: PASS.
- Oito testes focados de persistência, classificação de erros, estado do pool, HTTP resilience e migração de owner: **24/24 PASS**.
- `npm run compile`: PASS.
- `npm --workspace=apps/desktop run tokens`: PASS.
- `npm --workspace=apps/desktop run visual`: **17/17 capturas PASS**.
- `npm --workspace=apps/desktop run qa`: **21/21 gates PASS**, 0 erros de console/renderer.
- A suíte completa ainda precisa ser executada; nenhuma alteração funcional adicional foi feita durante esta auditoria.
- Não declarar a implementação concluída até executar a suíte integral, revisar os 20 arquivos alterados e validar todos os fluxos do plano.

## Registro final da implementação — 31/12/2026

### Entregas verificadas

- Pool: ativação/desativação individual, desativação automática apenas para invalidez permanente, motivo/origem persistidos e reativação explícita com validação.
- Substituição de owner: outra conta auxiliar saudável é priorizada; a conta principal é fallback final. `changeOwner` é single-flight por operação, persiste a troca antes de novas partes e invalida o checkpoint incompatível.
- Concorrência: lease aguardando capacidade é liberada imediatamente quando a conta é desativada; migrações e liberações não deixam slots presos.
- Saúde: snapshot sem segredos distingue saudável, limitada, validando, indisponível, inválida e desativada; expõe rate-limit, FLOOD_WAIT acumulado e transferências em voo.
- Interface: toggle individual acessível, motivo e origem da desativação, estado de saúde e indicação de migração das transferências em andamento.
- HTTP/local-sync: 500/502/503/504 e erros de rede transitórios são isolados por arquivo e repetidos com backoff; erro permanente de um arquivo não aborta irmãos.
- Segurança de publicação: estado ambíguo (`unknown`) nunca é reenviado ou migrado às cegas; fica no journal para reconciliação por evidência exata.
- Soak: 50 ciclos de desativação, migração, reativação e retomada sem vazamento de leases.

### Validação local final

- `npm run compile`: aprovado.
- `npm run check`: aprovado.
- `npm test`: 2.323 aprovados, 6 ignorados, 0 falhas.
- `npm run qa`: 21/21 gates aprovados; validação de protótipos: 424 aprovados, 0 erros.
- `npm run tokens`: 252/252 aprovados.
- `npm run visual`: 17/17 capturas aprovadas.
- Testes focados adicionais: snapshot de saúde do pool, integração do OptionsManager, toggle do painel, single-flight de troca de owner e soak de 50 ciclos aprovados.
- `git diff --check`: sem erros de whitespace.

### Única etapa externa pendente

- Abrir/atualizar a PR contra `develop`, aguardar CI remoto e corrigir qualquer falha até ficar verde. A validação local está concluída; não declarar a PR pronta para merge antes do CI verde.

### Pull request

- PR #281: https://github.com/saulobraine/TeleVault/pull/281
- Base: `develop`; branch rebased sobre `origin/develop`.
- CI remoto: aguardando os checks Node 22, Node 24 e recuperação de upload-lock POSIX; só marcar concluído após todos ficarem verdes.
