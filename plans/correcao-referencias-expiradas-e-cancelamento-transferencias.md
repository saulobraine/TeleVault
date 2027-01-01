# Plano de correção: referências expiradas e cancelamento de transferências

**Status:** concluído e integrado
**Branch de implementação:** `fix/transfer-read-cancel-resilience`
**PR:** [#280](https://github.com/saulobraine/TeleVault/pull/280)
**Commit:** `841c159`
**Merge em `develop`:** `6c08061` — 31/12/2026

## Evidências do incidente

- O log `dados/logs/main-2026-12-31.7.log` registra a leitura de `/Outros/2021/ghs.21.02.18.Tabor.5th.visit.1080p.mp4` falhando com `400: FILE_REFERENCE_EXPIRED (caused by upload.GetFile)`.
- O Cloud Files registra em seguida `FETCH_DATA failed` para o primeiro intervalo de 512 KiB.
- O IPC recebeu chamadas repetidas de cancelamento para o mesmo identificador; a resolução do IPC não garantia que a transferência ainda estivesse ativa.
- A tela de Erros reutilizava a linha de transferência para itens históricos e mantinha ações que o backend já não podia executar.
- Erros GramJS podem expor o código em `message`, não apenas em `errorMessage`, impedindo a atualização do metadado em cache.

## A. Reprodução e contratos — concluído

- [x] Regressão para `FILE_REFERENCE_EXPIRED` exposto apenas em `Error.message`.
- [x] Regressão para cancelamento repetido da mesma transferência.
- [x] Regressão de UI para ocultar controles em itens históricos/inativos.

## B. Recuperação de leitura — concluído

- [x] Normalizar a extração de código/mensagem de erros GramJS.
- [x] Solicitar metadados atualizados após `FILE_REFERENCE_EXPIRED`, ignorando a referência vencida em cache.
- [x] Preservar o limite de tentativas e o comportamento de erros não recuperáveis.
- [x] Testar sucesso após refresh e os campos `message` e `errorMessage`.

## C. Cancelamento e ciclo de vida — concluído

- [x] Tornar `cancelTransfer(id)` idempotente durante e logo após a conclusão do cancelamento.
- [x] Limitar a memória de IDs cancelados e limpar a marca ao registrar nova transferência com o mesmo ID.
- [x] Impedir chamadas simultâneas de cancelamento na interface.
- [x] Não exibir pausa, cancelamento ou retentativa de parte para transferências históricas/inativas.

## D. Validação e entrega — concluído

- [x] Testes focados de regressão: 5/5 aprovados.
- [x] `npm run check` e `npm run compile`: aprovados.
- [x] `npm run test:batched`: 2.295 testes, 2.289 aprovados, 6 ignorados e nenhuma falha.
- [x] `npm run tokens`: 252/252 tokens conformes.
- [x] `npm run visual`: 17 telas capturadas, sem erros.
- [x] `npm run parity`: 38/38 regiões aprovadas; 14/14 referências locais capturadas, sem erros de renderização.
- [x] `npm run qa`: validação de protótipos sem erros/alertas e 21/21 gates aprovados.
- [x] Commit Conventional Commit em português: `841c159`.
- [x] Publicar branch e abrir PR para `develop`: PR #280.
- [x] CI da PR #280 verde: Node 22, Node 24 e recuperação POSIX.
- [x] Merge confirmado em `develop`: merge commit `6c08061`.
- [x] Confirmar que a PR foi integrada sem conflitos e que todos os checks obrigatórios passaram.

## Limites e validação operacional

- Não modificar dados do usuário, checkpoints ou arquivos da pasta sincronizada.
- Não realizar upload/download real nem cancelar transferências reais durante testes automatizados.
- Não alterar a worktree principal nem descartar alterações preexistentes.
- A correção de código e a validação automatizada estão concluídas. O comportamento em uma transferência real de 5,6 GB não foi simulado; a confirmação operacional desse cenário depende de um teste controlado autorizado no ambiente do usuário.
