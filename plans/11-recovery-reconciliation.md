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
