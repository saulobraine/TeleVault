# Etapa 14 — Cutover controlado por capacidade

**Status:** Bloqueado. Nenhuma capacidade deve ser promovida antes da aprovação dos gates anteriores.
**Objetivo:** migrar responsabilidades do TypeScript para Rust de forma incremental, reversível e mensurável, sem uma reescrita simultânea.

## Pré-condições obrigatórias

- [ ] Etapas 01–13 aprovadas ou exceções formalmente justificadas.
- [ ] Paridade funcional documentada por capacidade.
- [ ] Build, smoke e empacotamento Windows/MSVC aprovados.
- [ ] Reconciliação remota e recuperação de crash aprovadas.
- [ ] Soak/stress/concorrência concluídos.
- [ ] Baseline TypeScript de desempenho e confiabilidade registrado.
- [ ] Estratégia de rollback testada.
- [ ] Telemetria sem conteúdo sensível disponível.

## Estratégia de promoção

Promover uma capacidade por vez. Cada promoção deve ter feature flag, critério de entrada, critério de rollback, observabilidade e responsável pela aprovação. Nunca remover o fallback TypeScript no mesmo release em que a capacidade Rust é introduzida.

## Checklist por capacidade

- [ ] Índice: shadow mode sem divergência.
- [ ] Índice: dual-read estável e com fallback validado.
- [ ] Índice: dual-write estável e envelopes verificados bidirecionalmente.
- [ ] Transferências: executor Rust em ambiente controlado com GramJS.
- [ ] Transferências: pause/resume/cancel equivalentes ao backend atual.
- [ ] Transferências: checkpoints e reconciliação sem perda/duplicação.
- [ ] Upload Telegram: paridade de BotPool, DC, FloodWait, retries e fallback.
- [ ] Cada capacidade tem flag independente e default seguro.
- [ ] Cada capacidade tem rollback exercitado.
- [ ] Cada capacidade cumpre período de soak definido antes da ampliação.

## Checklist de release

- [ ] Definir grupo piloto e critérios de elegibilidade.
- [ ] Registrar métricas antes/depois.
- [ ] Liberar para piloto interno.
- [ ] Avaliar erros, latência, memória, CPU e integridade.
- [ ] Ampliar gradualmente somente após janela sem regressões.
- [ ] Manter fallback TypeScript durante a janela de observação.
- [ ] Documentar decisão de promoção e commit correspondente.
- [ ] Remover fallback apenas em etapa futura e com aprovação específica.

## Rollback obrigatório

- Desligar imediatamente a flag da capacidade problemática.
- Retornar ao caminho TypeScript sem migrar/regravar dados de forma destrutiva.
- Preservar logs sanitizados, checkpoints e evidências.
- Verificar integridade dos dados após rollback.
- Abrir teste de regressão para a falha observada.

## Tauri

A substituição do Electron por Tauri não faz parte deste cutover. Só deve ser avaliada após estabilização do core Rust, paridade funcional, gates Windows e operação prolongada em produção.

## Plano detalhado de promoção e encerramento

### A. Aprovação de prontidão
- [ ] Conferir evidência de cada etapa 01–13; nenhum status herdado substitui execução atual.
- [ ] Revisar riscos abertos e registrar exceções com impacto, mitigação e aceite explícito.
- [ ] Confirmar que flags permanecem desligadas por padrão e fallback TypeScript íntegro.
- [ ] Definir métricas de integridade, falhas, latência, throughput, CPU, memória e espaço em disco.

### B. Piloto
- [ ] Definir grupo interno e critérios de elegibilidade/reversão.
- [ ] Definir volume, janela de observação, limites de erro e gatilhos de parada.
- [ ] Habilitar somente a capacidade aprovada, sem promover todas as capacidades de uma vez.
- [ ] Verificar telemetria e integridade de cada transferência do piloto.
- [ ] Executar rollback deliberado e confirmar continuidade pelo caminho TypeScript.
- [ ] Verificar checkpoints/journals após rollback sem apagar ou migrar dados destrutivamente.

### C. Ampliação
- [ ] Revisar relatório do piloto e aprovar formalmente a próxima coorte.
- [ ] Ampliar em etapas pequenas, com janela e critérios iguais ou mais rigorosos.
- [ ] Interromper ampliação diante de divergência, perda, corrupção, falsa conclusão ou regressão operacional.
- [ ] Manter fallback TypeScript durante todo o período de estabilização.

### D. Release e pós-release
- [ ] Atualizar documentação de operação, suporte, diagnóstico e rollback.
- [ ] Registrar flags, defaults, versões, métricas, commits e aprovação.
- [ ] Criar release/PR somente após CI verde; PR deve ter base DEVELOP.
- [ ] Manter plano de rollback e procedimento de suporte disponíveis.
- [ ] Remoção futura de fallback exige plano separado, dados de estabilidade e aprovação explícita.
