# Checkpoint de execução — upload de um arquivo grande por múltiplos bots

Data: 2026-12-31
Worktree: `.worktrees/multi-bot-part-upload`
Branch: `feat/multi-bot-part-upload`
Plano: `plans/large-file-multi-bot-upload-implementation-plan.md`

## Estado

**Implementação local concluída e gates locais aprovados. Validação de tráfego Telegram real permanece externa/pendente.**

## Auditoria e conclusão técnica

- `receiveAndEncryptPut()` recebe um único body WebDAV por streaming e fecha partes lógicas sucessivas segundo `logicalPartMib`; cada parte recebe `partIndex`, arquivo temporário cifrado e metadados de tamanho.
- `logicalPartMib` é independente do chunk MTProto. O limite de 1999 MiB reserva overhead AES-GCM dentro do teto de 4000 subpartes Telegram de até 512 KiB.
- `uploadEncryptedParts()` despacha os índices do mesmo PUT por worker-pool limitado por `logicalPartConcurrency`.
- `GlobalBotScheduler` reserva uma parte por identidade de bot globalmente no processo Electron principal. `TelegramStorage.uploadFile()` mantém owner da parte para todos os chunks e SendMedia.
- Checkpoint v2 registra publicações por `partIndex`, suporta commits fora de ordem, retomada esparsa, owner/randomId persistentes e reconciliação conservadora de estados ambíguos.
- UI já expõe `logicalPartConcurrency` de 1 a 16, independente de transfers e uploadLanes; default permanece 1.
- Não foi necessária alteração no caminho de produção nesta execução: a auditoria confirmou que a arquitetura existente já implementava o comportamento. Foi acrescentada prova integrada de ponta a ponta do caminho local.

## Novo teste de integração

Arquivo: `apps/desktop/tests/put-large-file-multi-bot.test.js`

Teste: `um único PUT divide o arquivo recebido e distribui partes reais por bots diferentes, com remontagem íntegra`.

Evidência:
- Um único body de 3 MiB + 333 bytes gerou quatro partes lógicas reais: 1 MiB, 1 MiB, 1 MiB e 333 bytes.
- Três bots simulados foram reservados para as três primeiras partes simultâneas.
- Pico ativo observado: 3; nenhum bot recebeu duas partes simultâneas.
- A quarta parte reutilizou capacidade após liberação.
- Os bytes cifrados capturados foram descriptografados por parte e remontados em ordem de índice.
- Buffer reconstruído e SHA-256 foram idênticos à origem.
- Teste focado: 1/1 PASS.

O teste usa o pipeline real de recepção/criptografia e dispatcher com transporte/scheduler de bots simulados; não é uma publicação remota real no Telegram.

## Gates finais

- `npm run check`: PASS (TypeScript main e renderer).
- `npm test`: PASS — 2.075 testes, 2.072 aprovados, 0 falhas, 3 skipped.
- `npm run qa`: PASS — protótipos: 14 telas, 421 controles, 424 casos, 0 erros e 0 alertas; acceptance gate 22/22.
- `npm run benchmark:logical-parts`: PASS, cinco repetições por configuração:
  - concorrência 1: 21,05 partes/s, pico 1 bot;
  - concorrência 2: 42,24 partes/s, pico 2 bots;
  - concorrência 4: 84,27 partes/s, pico 4 bots;
  - concorrência 8: 84,46 partes/s, pico 4 bots (limitado pelos bots disponíveis).
- Fairness sintética: 4 fluxos / 2 bots; dispersão de primeiro início 31,1 ms.
- FLOOD_WAIT sintético: bot em cooldown foi ignorado e o bot livre recebeu a próxima parte.
- `git diff --check`: PASS; somente avisos conhecidos de normalização CRLF/LF.

## Limites e bloqueios externos

1. Não foi executado upload/benchmark contra Telegram real. Isso exige contas/bots de teste autorizados, acesso ao canal de teste e definição de dados de teste; não foi enviado conteúdo para contas/canais externos nesta execução.
2. A resposta tardia de RPC real após cancelamento não foi exercitada; os testes locais cobrem preservação de lease, estado ambíguo e drenagem.
3. Cooldown FLOOD_WAIT local ainda não persiste entre reinícios.
4. Telemetria dedicada por método/peer ainda é limitada.
5. Scheduler coordena o processo Electron principal, não múltiplos processos independentes.

## Estado Git e continuidade

- Nenhum commit, PR, merge ou tag foi criado.
- Alterações preexistentes na worktree foram preservadas.
- Novo arquivo de teste e documentos de plano/checkpoint permanecem locais.
- Não elevar default de concorrência acima de 1 sem benchmark real autorizado.
- Para habilitar distribuição em uso normal, configurar `Partes lógicas simultâneas` para 2 ou mais e garantir que os bots distintos tenham permissão para publicar no mesmo destino/canal.

