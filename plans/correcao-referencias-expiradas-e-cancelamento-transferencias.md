# Plano de correção — falhas de partes, referências expiradas e cancelamento de transferências

**Branch:** `fix/transfer-read-cancel-resilience`
**Base:** `f2f17b3` (HEAD observado em 31/12/2026)

## Evidências do incidente

- O log `dados/logs/main-2026-12-31.7.log` registra às 19:10:16 a leitura de `/Outros/2021/ghs.21.02.18.Tabor.5th.visit.1080p.mp4` falhando com `400: FILE_REFERENCE_EXPIRED (caused by upload.GetFile)`.
- O Cloud Files registra logo depois `FETCH_DATA failed` para o primeiro intervalo de 512 KiB.
- Às 19:18:39, o IPC recebeu duas chamadas de cancelamento para `34b3b41c`, ambas resolvidas pelo handler. A resolução IPC não prova que a transferência ainda estivesse ativa.
- A tela de Erros reutiliza a linha de transferência ativa para itens históricos. Essa linha mantém ações de pausar/cancelar e retentar parte, embora o backend já tenha removido o controle ao finalizar a transferência.
- `reader.ts` classifica referência expirada apenas por `errorMessage`; erros GramJS também podem chegar com o código no campo `message`, impedindo a atualização do metadado em cache.

## Etapas

### A. Reprodução e contratos — concluído
- [x] Regressão para erro `FILE_REFERENCE_EXPIRED` exposto apenas em `Error.message`.
- [x] Regressão para cancelamento repetido da mesma transferência.
- [x] Regressão de UI para ocultar controles em itens históricos/inativos.

### B. Recuperação de leitura — concluído
- [x] Normalizar a extração de código/mensagem de erros GramJS.
- [x] Solicitar metadados atualizados após `FILE_REFERENCE_EXPIRED`, ignorando a referência vencida em cache.
- [x] Preservar o limite de tentativas e o comportamento de erros não recuperáveis.
- [x] Testar sucesso após refresh; cobertura de erro GramJS nos campos `message` e `errorMessage`.

### C. Cancelamento e ciclo de vida — concluído
- [x] Tornar `cancelTransfer(id)` idempotente durante e logo após a conclusão do cancelamento.
- [x] Limitar a memória de IDs cancelados e limpar a marca ao registrar uma nova transferência com o mesmo ID.
- [x] Impedir chamadas simultâneas de cancelamento na interface.
- [x] Não exibir pausa, cancelamento ou retentativa de parte para transferências históricas/inativas.

### D. Validação e entrega
- [x] Executar os testes focados das regressões: 5/5 aprovados.
- [x] Executar `npm run check` e `npm run compile` sem erros.
- [x] Executar `npm run test:batched`: 2.295 testes, 2.289 aprovados, 6 ignorados e nenhuma falha.
- [x] Executar `git diff --check` e revisar o diff.
- [x] Executar `npm run tokens`: 252/252 tokens conformes.
- [x] Executar `npm run visual`: 17 telas capturadas, sem erros.
- [x] Executar `npm run parity`: 38/38 regiões aprovadas; 14/14 referências locais capturadas, sem erros de renderização.
- [x] Executar `npm run qa`: validação de protótipos sem erros/alertas e 21/21 gates aprovados.
- [ ] Commit Conventional Commit em português brasileiro.
- [ ] Publicar branch e abrir PR para `develop`, sem merge automático.
- [ ] Confirmar os checks de CI; corrigir falhas até ficarem verdes ou registrar bloqueio externo comprovado.

## Limites de segurança

- Não modificar dados do usuário, checkpoints ou arquivos da pasta sincronizada.
- Não realizar upload/download real nem cancelar transferências reais durante os testes.
- Não alterar a worktree principal nem descartar alterações preexistentes.
- Não declarar resolvido o incidente real sem uma validação controlada autorizada.
