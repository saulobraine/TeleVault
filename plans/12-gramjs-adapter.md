# Etapa 12 — Adaptador GramJS e integração Telegram

**Status:** Parcial. `TelegramStorage.uploadFile` está integrado experimentalmente ao executor Rust por feature flag; ativação padrão, recuperação no startup, smoke N-API real e soak continuam bloqueados.
**Objetivo:** conectar o executor Rust ao transporte GramJS sem reimplementar MTProto e sem perder os comportamentos existentes do TeleVault.

## Fronteira arquitetural obrigatória

- Rust orquestra fila, estado, controle, checkpoint e política genérica.
- GramJS continua responsável por MTProto e chamadas Telegram.
- Não reimplementar protocolo MTProto em Rust.
- TypeScript/GramJS continua fonte oficial até paridade comprovada.
- O adaptador não pode alterar seleção de bot/DC, rate limiting ou fallback.

## Comportamentos que devem ser preservados

- BotPool e seleção/rotação de bot.
- MediaDcConnectionPool e gerenciamento de DC.
- FloodWait e rate limiting.
- Retry específico do GramJS e classificação de erros.
- Sessão revogada e erros de autenticação.
- Fallback para `sendFile`.
- Envio final de mídia e confirmação do Telegram.
- Upload de partes pequenas/grandes com `SaveFilePart`/`SaveBigFilePart`.
- Confirmação de parte somente após resposta de sucesso do Telegram.

## Decisões obrigatórias antes da integração de produção

A inspeção de `TelegramStorage.uploadFile` / `_uploadParts` identificou três condições que impedem ligar o executor diretamente sem refatoração prévia:

1. **Plano de upload único:** o cálculo de `fileId`, `partSize`, `totalParts`, `prefixSha256`, `ownerId` e `dcId` hoje acontece dentro de `_uploadParts`. Deve ser extraído para um plano imutável compartilhado entre o contexto Rust e os workers GramJS; não duplicar esse cálculo em dois caminhos.
2. **Ownership exclusivo do checkpoint:** Rust e `UploadPartCheckpointStore` TypeScript escrevem o mesmo formato/arquivo, mas o store TypeScript não usa o lock interprocesso do Rust. A integração deve escolher um único escritor (Rust) e fazer os workers TypeScript apenas consumirem `resumedParts` e notificarem confirmação depois do RPC. Não executar os dois trackers em paralelo.
3. **Fronteira de conclusão:** o callback N-API só pode retornar sucesso depois de `_uploadParts` e `_sendMedia`/`sendFile` confirmarem a mídia. Erro de checkpoint Rust não pode ser convertido no fallback genérico de `_tryParallelUpload` para `sendFile`.

A integração opt-in evita a ambiguidade do contexto posicional usando uma instância/journal por identidade de checkpoint e exatamente um registro enfileirado por chamada `uploadFile`; `runNext(context)` permanece único por instância. Um lock local serializa apenas uploads com a mesma identidade, enquanto arquivos/owners/DCs independentes mantêm paralelismo. A futura fila global multi-transferência ainda precisará associar contexto ao ID do registro no core, em vez de aceitar contexto posicional.

## Etapa de integração incremental — plano compartilhado e executor opt-in

### Escopo desta entrega

1. Extrair o cálculo da identidade/particionamento em `TelegramUploadPlan`, consumido tanto pelo caminho TypeScript quanto pelo caminho Rust; não recalcular `fileId`, part size ou DC dentro do callback.
2. Habilitar o executor Rust somente para uploads grandes que já possuem `UploadPartCheckpointStore` configurado e somente com `TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR=1`. Uploads pequenos e instalações sem checkpoint continuam no fluxo TypeScript.
3. O callback GramJS recebe o contexto versionado do Rust, pula apenas `resumedParts` validadas pelo core e chama `reportPartConfirmed` depois do sucesso de `SaveFilePart`/`SaveBigFilePart`.
4. O tracker TypeScript fica completamente desabilitado no caminho Rust. O Rust é o único escritor do checkpoint durante essa execução e só o remove após `_sendMedia` retornar a mensagem confirmada.
5. Preservar erros originais do GramJS para que a política existente de fallback de bot continue funcionando. Falha do checkpoint Rust nunca pode acionar o fallback de upload paralelo para `sendFile`.
6. Cada upload usa uma instância N-API/journal com identidade de checkpoint determinística; serializar somente uploads concorrentes com a mesma identidade para impedir read-modify-write concorrente do checkpoint. Uploads independentes continuam paralelos.

### Limites explícitos

- O executor N-API por upload é uma ponte opt-in incremental, não substitui ainda a fila global de produção nem fornece sozinho recuperação de tarefas pendentes após reinício. O checkpoint esparso permite que uma nova solicitação do mesmo arquivo retome partes, mas o journal precisa de reconciliação/startup antes de ser tratado como fila recuperável.
- A execução nativa real depende do módulo Windows x64/MSVC e não pode ser declarada validada até rodar o smoke nativo e testes reais no runner apropriado.
- Não habilitar por padrão. Não promover Rust como fonte oficial até soak, falhas/restart, comparação com TypeScript e gates de release.

### Checklist

- [x] Extrair e testar `TelegramUploadPlan` imutável; o caminho TypeScript e o Rust consomem a mesma identidade/partição.
- [x] Refatorar `_uploadParts` para consumir plano/contexto/resumedParts e escolher um único owner de checkpoint; Rust-owned mode não cria tracker TypeScript.
- [x] Implementar lock por identidade de checkpoint para uploads concorrentes idênticos; identidades independentes continuam paralelas.
- [x] Integrar `NativeTransferExecutor` por upload ao callback GramJS, incluindo `_sendMedia` na fronteira de sucesso.
- [x] Preservar o erro GramJS original e impedir fallback silencioso para `sendFile` após falha no callback/checkpoint nativo.
- [x] Testar plano determinístico, fallback antes de qualquer RPC quando o módulo está ausente, confirmação depois do RPC, retomada esparsa, falha de upload/mídia e concorrência da mesma identidade usando N-API fake.
- [ ] Executar smoke real N-API no Windows x64/MSVC e validar em Telegram de teste.

## Checklist de implementação

- [x] Expor `NativeTransferControl` em N-API.
- [x] Expor pause/resume/cancel/isCancelled/waitUntilRunning.
- [x] Validar exports obrigatórios no loader TypeScript.
- [x] Criar adaptador `telegram-transfer-control.ts` para callbacks GramJS.
- [x] Testar mapeamento dos callbacks e erro de cancelamento.
- [x] Integrar controle Rust opcional ao ciclo de vida de upload WebDAV → Telegram: pause/resume/cancel são espelhados ao handle nativo e os callbacks existentes do GramJS consultam o controle nativo.
- [x] Manter o recurso opt-in (`TELEVAULT_RUST_CORE_TRANSFER_CONTROL=1`); ausência/falha do módulo mantém o controle TypeScript como fallback.
- [x] Testar opt-in desligado, falha de loader, pause/resume/cancel e propagação de cancelamento.
- [x] Definir contrato JS assíncrono N-API com `ThreadsafeFunction` + Promise, serialização e envelopes JSON validados; a fachada do executor usa o mesmo padrão por adaptador próprio.
- [x] Adicionar `NativeTransferExecutor` N-API conectado ao `TransferExecutor` real para transferências genéricas, com journal único, enqueue durável, retry classificado, snapshot e controle na fronteira do callback. Smoke nativo preparado, aguardando MSVC.
- [~] A antiga fachada FIFO `NativeTransferQueue` foi removida após ser substituída por `NativeTransferExecutor`, que usa a fila interna real do core e o journal obrigatório.
- [x] Despachar `TransferExecutor` por N-API para transporte genérico e encaminhar contexto Telegram tipado/versionado, checkpoints esparsos e `reportPartConfirmed` com acknowledgment durável.
- [x] Integrar `TelegramStorage.uploadFile` ao `NativeTransferExecutor` por feature flag para uploads grandes; integração global/always-on permanece bloqueada pelos gates de produção.
- [~] Backpressure serial implementado (mutex async + TSFN queue size 1) e `runNext` único por executor; multiplexação/concorrência por transferência permanece pendente.
- [x] Preservar o erro original do GramJS para a política de fallback de bot; erros nativos/de checkpoint não são convertidos em fallback de upload paralelo.
- [x] Encaminhar contexto de protocolo e identidade do checkpoint a partir do plano imutável.
- [x] Carregar partes confirmadas e passar `resumedParts` ao worker.
- [x] Chamar confirmação Rust somente depois de sucesso de `SaveFilePart`/`SaveBigFilePart`.
- [x] Integrar pausa/cancelamento usando os callbacks existentes do ciclo de vida de cada worker.
- [x] Preservar BotPool, DC pool, FloodWait, retries, sessão revogada e envio final reutilizando os métodos GramJS existentes; paridade de falhas reais ainda exige teste de integração.
- [x] Integrar envio final e só retornar sucesso/Completed após `_sendMedia` confirmar a mensagem.
- [x] Manter feature flag `TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR` desligada por padrão.

## Checklist de testes

- [x] Testar semântica pause/resume/cancel no core.
- [x] Testar callbacks do adaptador TypeScript.
- [x] Testar validação pura dos envelopes de transporte JSON no crate N-API.
- [~] Smoke de Promise/rejeição/serialização concorrente da ponte JavaScript adicionado ao script nativo; execução aguarda build MSVC (`cl.exe` ausente).
- [x] Testar retomada esparsa e partes fora de ordem no core; o adaptador fake comprova encaminhamento de `resumedParts`.
- [x] Testar que o tracker TypeScript não escreve checkpoint no modo Rust-owned.
- [x] Testar erro de upload/mídia sem sucesso falso e preservação da exceção GramJS original.
- [~] Testes existentes de FloodWait, retry de parte, timeout e controle cobrem o adaptador GramJS compartilhado; falta executar a matriz completa com N-API real.
- [ ] Testar falha de DC, troca de conexão e sessão revogada no caminho nativo real.
- [ ] Testar cancelamento durante upload e garantir que worker não confirma parte não aceita com N-API real.
- [ ] Testar pause durante operação em andamento e retomada sem duplicação com N-API real.
- [ ] Testar restart e reconciliação com estado remoto; o journal por upload ainda não é recuperado automaticamente no startup.
- [ ] Comparar resultado, erros e telemetria com o fluxo TypeScript em Telegram de teste e soak.

## Critérios de aceite

- Nenhuma confirmação de parte antes da confirmação real do Telegram.
- Nenhuma perda de comportamento existente do pipeline.
- Rust não assume responsabilidade por MTProto.
- Upload e envio final são equivalentes ao fluxo TypeScript.
- Rollback para TypeScript pode ser acionado sem alterar dados persistidos.

## Plano detalhado de validação e fechamento

### A. Contratos e fronteiras
- [ ] Verificar a cadeia uploadFile → plano imutável → executor N-API → callback GramJS → RPC de parte → acknowledgment Rust → envio final de mídia.
- [ ] Verificar identidade completa e estabilidade do ID da transferência em restart.
- [ ] Verificar que contexto Telegram não pode ser associado acidentalmente a outro registro/fila.
- [ ] Verificar um único owner de checkpoint em cada modo e transição explícita entre modos.
- [ ] Verificar que erros nativos/journal não são mascarados como falhas GramJS recuperáveis.

### B. Matriz de falhas Telegram
- [ ] FloodWait antes da primeira parte, entre partes e no envio final.
- [ ] Timeout/retry em SaveFilePart e SaveBigFilePart, distinguindo resultado não aceito de resultado ambíguo.
- [ ] DC indisponível, troca de DC e reconexão.
- [ ] Sessão revogada/expirada e reautenticação.
- [ ] Cancelamento antes do RPC, durante RPC e após resposta remota antes do checkpoint.
- [ ] Pause antes e durante upload; garantir cooperação do worker e retomada sem duplicação.
- [ ] Falha do journal antes/depois de resposta do Telegram.
- [ ] Envio final rejeitado, timeout ambíguo e confirmação final positiva.
- [ ] Fallback BotPool e sendFile somente nos casos permitidos pela política existente.

### C. Recuperação e evidência remota
- [ ] Recuperar upload interrompido antes de enviar qualquer nova parte.
- [ ] Reconciliar partes locais/remotas com regra conservadora e persistir antes do worker.
- [ ] Definir tratamento do envio final ambíguo sem afirmar que existe consulta remota se a API não fornecer prova suficiente.
- [ ] Testar objeto remoto ausente/expirado e identidade incompatível.
- [ ] Repetir restart e provar idempotência.

### D. Integração real e regressão
- [ ] Executar com binário N-API compilado no Windows x64/MSVC.
- [ ] Executar em Telegram de teste com conta/canal dedicados e dados descartáveis.
- [ ] Comparar resultados e erros com TypeScript para os mesmos cenários.
- [ ] Capturar telemetria sanitizada, sem tokens, chaves, conteúdo ou IDs sensíveis.
- [ ] Executar stress/soak e validar integridade dos arquivos enviados.
- [ ] Manter flag TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR desligada por padrão até aprovação formal.
