# Etapa 11 — Recuperação no startup e reconciliação autoritativa

**Status:** Parcial. Primitivas de recuperação existem; orquestração completa de startup e reconciliação remota permanecem pendentes.
**Objetivo:** retomar transferências somente após reconciliar estado persistido com a verdade do destino/origem, evitando duplicação, lacunas ou falsa conclusão.

## Princípios

- Checkpoint local é uma hipótese, não autoridade remota.
- A confirmação do protocolo/destino determina o que foi efetivamente persistido.
- Rollback de progresso é permitido quando a autoridade remota informa menos bytes/partes.
- Nunca avançar além do total nem marcar Completed sem confirmação integral.
- Recuperação deve ser idempotente.

## Checklist de implementação

- [x] Implementar `recover_interrupted()` conservador para Running/Paused.
- [x] Zerar progresso não reconciliado na recuperação offline.
- [x] Implementar `recover_running(id, confirmed_bytes)` com offset fornecido pelo adaptador.
- [x] Aceitar rollback seguro do checkpoint local.
- [x] Rejeitar offset acima do total.
- [x] Validar limite de tentativas e estado permitido.
- [x] Preservar conjunto esparso de partes confirmadas.
- [x] Validar identidade completa antes de reutilizar checkpoint.
- [ ] Implementar orquestrador de recuperação no startup.
- [ ] Definir estratégia de reconciliação por direção e protocolo.
- [ ] Consultar o destino/Telegram para obter partes realmente confirmadas.
- [ ] Comparar checkpoint local com estado remoto e calcular interseção segura.
- [ ] Persistir estado reconciliado antes de iniciar workers.
- [ ] Tornar startup/recovery idempotente em repetidas inicializações.
- [ ] Definir tratamento de sessão revogada, DC indisponível e arquivo remoto ausente.
- [ ] Expor estado de recuperação e motivo de fallback à telemetria sem dados sensíveis.

## Checklist de testes

- [x] Testar recuperação de estados Running/Paused.
- [x] Testar offset menor, igual, zero e acima do total nas primitivas.
- [ ] Testar crash após confirmação remota e antes de persistir checkpoint.
- [ ] Testar crash após persistir checkpoint e antes da próxima parte.
- [ ] Testar divergência entre lista local e remota de partes.
- [ ] Testar remoção/expiração do objeto remoto.
- [ ] Testar repetição do startup recovery.
- [ ] Testar múltiplos processos tentando recuperar a mesma transferência.

## Critérios de aceite

- Nenhuma parte é presumida confirmada apenas porque consta em memória.
- A reconciliação é específica do protocolo e baseada em resposta autoritativa.
- Falhas de consulta remota não provocam conclusão nem avanço indevido.
- Estado reconciliado é persistido antes do reenvio.
## Roteiro operacional detalhado

### 1. Diagnóstico e contrato
- [ ] Mapear leitura/escrita de journal, checkpoints esparsos, N-API e upload GramJS.
- [ ] Definir identidade canônica da transferência e campos que invalidam retomada.
- [ ] Definir a autoridade remota disponível no Telegram para cada fato: parte aceita, mídia enviada e mensagem final.
- [ ] Documentar o que não pode ser inferido quando a API remota não fornece consulta autoritativa.
- [ ] Definir timeout, retry limitado, FloodWait, falha de sessão/DC e política de deferimento.

### 2. Orquestrador de recuperação
- [ ] Criar coordinator independente do GramJS, com interfaces injetáveis para journal, lock, clock e adaptador remoto.
- [ ] Descobrir registros interrompidos sem alterar o estado persistido.
- [ ] Validar schema, identidade, limites, owner/DC e compatibilidade do checkpoint.
- [ ] Adquirir lease exclusiva por identidade antes de reconciliar.
- [ ] Consultar estado remoto com resposta autoritativa e normalizar em conjunto explícito de partes confirmadas.
- [ ] Calcular estado seguro sem avançar por suposição; aceitar rollback.
- [ ] Persistir resultado reconciliado antes de disponibilizar a tarefa ao executor.
- [ ] Liberar lease em todos os caminhos, inclusive erro, cancelamento e panic.
- [ ] Tornar repetição da recuperação idempotente.

### 3. Falhas e testes de recuperação
- [ ] Testar confirmação remota seguida de crash antes do checkpoint local.
- [ ] Testar checkpoint local presente, mas parte ausente no remoto.
- [ ] Testar parte remota presente, mas ausente no checkpoint local.
- [ ] Testar objeto/mensagem remota removida ou expirada.
- [ ] Testar sessão revogada, DC indisponível, timeout e FloodWait.
- [ ] Testar erro de persistência antes de liberar worker.
- [ ] Testar dois processos recuperando a mesma identidade.
- [ ] Testar N reinicializações seguidas e provar ausência de duplicação/falsa conclusão.
- [ ] Testar que falha de reconciliação mantém transferência deferred/failed sem enviar.

### 4. Integração e aceite
- [ ] Integrar coordinator ao upload antes de iniciar qualquer parte.
- [ ] Tratar separadamente confirmação de partes e confirmação de envio final.
- [ ] Resolver resultado ambíguo de _sendMedia sem repetir cegamente.
- [ ] Executar matriz com N-API real e Telegram de teste.
- [ ] Executar regressão TypeScript, stress e soak.
- [ ] Atualizar README e índice somente com evidências reproduzíveis.
