---
name: televault-plan-execution
description: Execute planos técnicos do TeleVault de ponta a ponta, com autonomia, checkpoints, validação por critérios de aceite e retomada segura após interrupções.
---

# TeleVault — execução integral de planos

## Quando aplicar

Aplicar quando o usuário pedir para executar, implementar, continuar ou concluir integralmente um plano técnico no projeto TeleVault. Se o usuário pedir apenas análise, planejamento ou revisão, não iniciar implementação.

## Fonte de verdade

1. Ler integralmente o plano principal e os documentos relacionados antes de agir.
2. Ler as instruções vigentes do repositório, especialmente `AGENTS.md`, e respeitar seus gates.
3. Manter o plano como fonte de requisitos e critérios de aceite. Não substituir requisitos por uma interpretação mais conveniente.
4. Se houver divergência entre documentos, registrar e resolver a divergência antes da implementação dependente.
5. Evitar duplicar este protocolo em planos: referenciar esta skill e documentar no plano apenas decisões e requisitos específicos do domínio.

## Protocolo de execução

1. **Auditar o estado inicial**
   - Confirmar repositório, worktree, branch e estado Git.
   - Ler código e testes relevantes por inteiro antes de alterá-los.
   - Executar os checks de baseline exigidos por `AGENTS.md`.
   - Identificar dependências, riscos, tarefas paralelizáveis e bloqueios.

2. **Decompor e registrar**
   - Transformar cada fase em tarefas pequenas, ordenadas por dependência.
   - Associar a cada tarefa evidência verificável e critério de aceite.
   - Atualizar o plano ou um checkpoint de execução com estado: pendente, em andamento, concluído ou bloqueado.
   - Não manter uma segunda lista divergente: o plano/checkpoint deve ser a fonte única do progresso.

3. **Implementar continuamente**
   - Executar todas as fases implementáveis sem solicitar confirmação a cada fase.
   - Tomar decisões técnicas reversíveis e fundamentadas, registrando decisões relevantes.
   - Respeitar TDD, arquitetura, padrões e gates do projeto.
   - Não fazer alterações cosméticas ou ampliar escopo sem relação com os requisitos.
   - Não enfraquecer testes, lint, typecheck, QA ou segurança para obter aprovação.

4. **Validar cada unidade**
   - Rodar primeiro o teste mais específico; observar a falha esperada quando aplicável.
   - Implementar a correção mínima, repetir o teste e refatorar com a suíte verde.
   - Executar regressões relacionadas e verificar os critérios de aceite da tarefa.
   - Marcar concluído somente com evidência real (comando, resultado e escopo).
   - Se um teste falhar, investigar causa raiz, corrigir e repetir. Não avançar deixando falhas conhecidas que contaminem fases seguintes.

5. **Fechar cada fase**
   - Revisar diff, contratos, tratamento de erros, concorrência, persistência, compatibilidade e observabilidade conforme o escopo.
   - Rodar todos os testes da fase.
   - Atualizar o plano/checkpoint com resultados, arquivos relevantes e próximos passos.
   - Avançar automaticamente à próxima fase quando os gates forem satisfeitos.

6. **Tratar bloqueios sem abandonar**
   - Distinguir defeito corrigível, dependência externa, falta de credencial/permissão e limitação de ambiente.
   - Resolver defeitos corrigíveis sem pedir autorização desnecessária.
   - Em bloqueio externo, registrar evidência e impacto, executar tarefas independentes e retornar ao bloqueio quando houver condição.
   - Não declarar o plano concluído se critérios obrigatórios permanecerem bloqueados.

7. **Retomar após interrupção**
   - Revalidar branch, worktree, diff e estado dos processos antes de continuar.
   - Ler o último checkpoint e conferir no código/testes se os itens marcados concluídos continuam válidos.
   - Reexecutar validações afetadas por mudanças posteriores.
   - Retomar na primeira tarefa não concluída; não repetir trabalho já comprovado sem necessidade.

8. **Auditoria final**
   - Mapear cada requisito original para implementação e evidência.
   - Executar os gates completos de `AGENTS.md`: check, testes, QA, build e verificações específicas de sidecar quando aplicável.
   - Inspecionar diff completo, arquivos gerados, estado Git e possíveis regressões.
   - Identificar explicitamente qualquer critério não atendido.

## Autonomia e limites

- Não interromper para pedir confirmação a cada fase ou decisão técnica rotineira.
- Pedir esclarecimento somente quando houver ambiguidade material que altere comportamento, dados, compatibilidade ou escopo e não possa ser resolvida com segurança.
- Não realizar ações externas irreversíveis, publicar releases, alterar infraestrutura, apagar dados ou modificar ambientes de produção sem autorização explícita.
- Não criar PR, fazer merge, publicar tags ou executar operações Git de publicação sem pedido expresso.
- Commits só devem ser feitos quando solicitados ou quando o usuário tiver definido previamente essa autorização para a tarefa.
- Trabalhar exclusivamente na worktree/branch autorizadas. Nunca misturar alterações de outra tarefa.
- Não afirmar que um comando, teste, CI ou operação foi executado sem evidência do resultado.

## Critério de conclusão

Um plano só está concluído quando:
- todos os requisitos implementáveis foram atendidos;
- todos os critérios de aceite obrigatórios têm evidência;
- os gates de qualidade aplicáveis passaram;
- a auditoria final não encontrou lacunas conhecidas;
- o plano/checkpoint reflete fielmente o estado final.

Se restar bloqueio externo, declarar **parcialmente concluído/bloqueado**, listar exatamente o que falta e preservar um checkpoint reproduzível. Nunca converter bloqueio em sucesso.

## Relatório final

Entregar um resumo conciso contendo:
- fases e tarefas concluídas;
- arquivos/componentes alterados;
- comandos de validação e resultados;
- correções e decisões técnicas relevantes;
- critérios não atendidos e bloqueios;
- estado da worktree/branch e ações Git realizadas ou não realizadas;
- localização do plano/checkpoint atualizado.
