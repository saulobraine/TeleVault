# Plano detalhado — E8.1: regressão automatizada completa do Desktop

**Status:** planejada; execução bloqueada enquanto houver suítes concorrentes no host.
**Plano mestre:** `plans/dehydrate-recursive-explorer.md`
**Worktree alvo:** `G:\projetos\teledrive\worktrees\televault-windows-native`
**Branch esperada:** `fix/windows-native-workthree`
**Escopo:** suíte automatizada JavaScript/TypeScript do Desktop, compilação necessária e relatório consolidado.
**Fora do escopo:** paridade visual/Stitch (E8.2), testes/build Rust na worktree proprietária (E8.3), aceite manual no Explorer/SyncRoot (E8.4), push/PR/merge/deploy.

## 1. Objetivo e definição de pronto

Executar todos os arquivos `*.test.js` presentes em `apps/desktop/tests` no estado exato do commit sob validação, em lotes determinísticos, com concorrência controlada e relatório JSON íntegro.

A etapa só pode ser marcada como concluída quando:

1. O ambiente estiver livre de outras suítes/builds concorrentes relevantes.
2. Branch, HEAD, working tree e inventário de testes forem registrados antes da execução.
3. `npm run compile` terminar com exit code 0.
4. O runner descobrir todos os arquivos `*.test.js` e executar todos os lotes, sem interrupção, timeout, erro de spawn ou resumo TAP inválido.
5. O relatório JSON indicar `complete: true`, `completedBatches === totalBatches`, `discoveredFiles` igual ao inventário imediatamente anterior e `failed === 0`.
6. Todo teste classificado como `cancelled`, `skipped` ou `todo` for explicado individualmente; nenhum caso pode ser silenciosamente tratado como aprovação.
7. Falhas reais forem corrigidas com testes de regressão e a bateria completa for repetida no commit final das correções.
8. `git diff --check` passar e o relatório, logs e commit validado forem registrados no plano mestre.

**Não** considerar uma execução parcial, timeout global, resumo ausente ou execução histórica de outra revisão como aprovação.

## 2. Estado conhecido e bloqueio atual

- O runner está em `apps/desktop/scripts/run-tests-batched.js`; os testes do próprio runner estão em `apps/desktop/tests/test-batch-runner.test.js`.
- O script `test:batched` executa `npm run compile && node scripts/run-tests-batched.js`.
- O runner enumera recursivamente `*.test.js`, ordena os caminhos, divide em lotes sequenciais e inicia um processo Node por lote.
- Padrões do runner: lote de 20 arquivos, timeout de 150.000 ms por lote, timeout individual de 60.000 ms e concorrência de 2 testes por processo. Todos são configuráveis por variáveis `TELEVAULT_TEST_BATCH_SIZE`, `TELEVAULT_TEST_BATCH_TIMEOUT_MS`, `TELEVAULT_TEST_TIMEOUT_MS` e `TELEVAULT_TEST_BATCH_REPORT`.
- Último inventário observado: **310 arquivos**. Deve ser recontado imediatamente antes da execução.
- Último estado Git observado nesta retomada: branch `fix/windows-native-workthree`, HEAD `07b9aa3`, working tree sem alterações reportadas.
- Há processos ativos de `npm run test:rclone`, suítes Node gerais e testes focados de concorrência/upload. Isso bloqueia novos testes, builds ou instalações neste momento.
- Serviços Node de ferramentas (MCP, busca, etc.) não são por si só suítes concorrentes; devem ser distinguidos pelo comando completo do processo.
- Nenhum processo será encerrado à força. Aguardaremos o término natural dos testes e revalidaremos.

## 3. Restrições e proteção do ambiente

- Não matar, suspender ou reiniciar processos de outras worktrees ou do host.
- Não iniciar a bateria enquanto houver processos de testes, builds ou instalações concorrentes.
- Não executar `npm install`, atualizar lockfiles ou alterar versões de dependências como tentativa de contornar falhas.
- Não tocar em `apps/desktop/vendor/televault-cfapi` nem em código Rust desta worktree; a propriedade e validação Rust permanecem separadas.
- Não incluir no staging alterações preexistentes ou de outra worktree. Em particular, conferir explicitamente `placeholders.rs` e o binário sidecar antes de qualquer commit.
- Preservar todos os relatórios e logs de falha; não sobrescrever evidências de tentativas anteriores.
- Não enfraquecer testes, aumentar tolerâncias sem causa comprovada, adicionar skips ou alterar o runner para forçar aprovação.
- Não misturar correções funcionais com atualização documental no mesmo commit se isso dificultar revisão.

## 4. Plano de execução

### Fase 0 — Espera segura e liberação do host

1. Consultar processos Windows com PID, nome e linha de comando completa.
2. Identificar especificamente:
   - `node --test` e seus processos filhos;
   - `npm test`, `npm run test:rclone`, `npm run test:batched`;
   - Playwright/Chromium iniciado por suites ou instalação;
   - `tsc`, `electron-builder`, builds Cargo e instalações de pacotes.
3. Distinguir esses processos dos serviços permanentes de integração/ferramentas.
4. Aguardar término natural das suítes concorrentes.
5. Reconsultar a lista de processos; não assumir que a ausência do processo pai implica ausência dos filhos.
6. Só liberar a fase seguinte quando não houver suíte/build/instalação concorrente relevante.

**Saída:** registro da hora, processos relevantes remanescentes e decisão explícita de liberar ou manter bloqueado.

### Fase 1 — Baseline imutável

Executar, sem alterar arquivos:

1. `git status --short --branch`.
2. `git rev-parse HEAD` e `git log -1 --oneline`.
3. `git diff --check`.
4. `git diff --stat` e `git status --short` para identificar alterações preexistentes.
5. Contar novamente os arquivos:
   `Get-ChildItem apps/desktop/tests -Filter *.test.js -Recurse | Measure-Object`.
6. Guardar a lista ordenada dos caminhos de teste para comparar com a descoberta do runner.
7. Verificar que o diretório de saída do relatório está disponível e escolher nome exclusivo por tentativa.
8. Confirmar que dependências locais necessárias para `compile` existem, sem instalar nada.

**Gate:** se houver alteração não explicada, branch inesperada, erro de whitespace ou arquivo de outra worktree misturado, parar e reconciliar antes de executar.

### Fase 2 — Validação isolada do harness

Com o host livre:

1. Executar somente:
   `node --test --test-force-exit --test-concurrency=1 tests/test-batch-runner.test.js`
   a partir de `apps/desktop`.
2. Exigir 5/5 testes aprovados (ou a contagem atual observada), zero falhas e exit code 0.
3. Verificar os casos cobertos:
   - divisão determinística dos arquivos sem perda/duplicação;
   - rejeição de tamanho de lote inválido;
   - rejeição de suíte vazia;
   - parsing do resumo TAP;
   - rejeição de resumo TAP ausente/incompleto/inconsistente.
4. Se falhar, corrigir primeiro o harness, acrescentar teste específico e repetir apenas este gate.
5. Fazer revisão do diff do harness antes de seguir.

**Gate:** harness aprovado; nenhuma alteração que ignore falhas ou aceite resumo incompleto.

### Fase 3 — Compilação limpa

1. Executar `npm run compile` em `apps/desktop`.
2. Registrar stdout/stderr, duração e exit code.
3. Se falhar, classificar o erro:
   - dependência ausente/inconsistente;
   - erro TypeScript introduzido pelo código;
   - incompatibilidade de ambiente/configuração;
   - falha transitória de processo.
4. Não instalar/atualizar dependências automaticamente. Se a instalação local estiver incompleta, registrar o bloqueio e solicitar/planejar restauração controlada em etapa própria.
5. Corrigir apenas erros atribuíveis ao código da worktree; acrescentar cobertura quando aplicável.
6. Reexecutar `npm run compile` até obter exit code 0.

**Gate:** compilação concluída e artefatos JS gerados correspondem às fontes TypeScript atuais.

### Fase 4 — Bateria completa em lotes

1. Recontar `*.test.js` imediatamente antes da execução e guardar inventário ordenado.
2. Executar `npm run test:batched` com relatório exclusivo. Para limitar risco de timeout e facilitar isolamento, iniciar com lote de 10 arquivos, timeout de lote de 150.000 ms e timeout individual de 60.000 ms.
3. Exemplo PowerShell (ajustar sufixo do relatório para cada tentativa):
   ```powershell
   $env:TELEVAULT_TEST_BATCH_SIZE = '10'
   $env:TELEVAULT_TEST_BATCH_TIMEOUT_MS = '150000'
   $env:TELEVAULT_TEST_TIMEOUT_MS = '60000'
   $env:TELEVAULT_TEST_BATCH_REPORT = "$env:TEMP\televault-e8-1-attempt-1.json"
   npm run test:batched
   ```
4. Não iniciar outras suites/builds durante a bateria.
5. Acompanhar saída de cada lote; o runner é sequencial e interrompe no primeiro lote com timeout, erro de spawn, exit code não zero ou resumo inválido.
6. Preservar integralmente o relatório JSON e a saída do primeiro lote com problema.
7. No fim, validar programaticamente:
   - `complete === true`;
   - `discoveredFiles` corresponde ao inventário;
   - `completedBatches === totalBatches`;
   - soma das contagens dos lotes corresponde aos totais;
   - `failed === 0`;
   - nenhum lote tem timeout, erro de spawn ou status diferente de zero.
8. Confirmar que a lista de arquivos executada cobre exatamente a lista inventariada: sem duplicatas e sem omissões.

**Importante:** `npm run test:batched` também compila. Se a compilação já tiver sido aprovada na Fase 3, ela será repetida pelo script; manter essa repetição para que o comando de aceite represente a sequência oficial completa.

### Fase 5 — Triagem e correção de falhas

Se o runner parar em um lote:

1. Marcar a execução global como **inconclusiva/reprovada**, nunca aprovada.
2. Identificar o lote e os arquivos exatos no JSON.
3. Ler o `outputTail` preservado e separar:
   - falha de assertion/regressão;
   - timeout de teste;
   - falha de inicialização/fixture;
   - dependência externa indisponível;
   - interferência/concorrência;
   - falha do próprio runner ou resumo TAP malformado.
4. Reproduzir o teste que falhou isoladamente, sem iniciar a suíte completa.
5. Reproduzir novamente o lote afetado para determinar se a falha é determinística ou flakey.
6. Corrigir a causa raiz; não alterar expectativa para refletir comportamento incorreto.
7. Adicionar teste de regressão para bugs de produto/harness.
8. Revisar o diff e executar os testes focados relacionados.
9. Reiniciar a bateria completa desde o primeiro lote em novo relatório. Não somar lotes de tentativas diferentes para declarar cobertura integral.
10. Se a causa for ambiente externo, registrar evidência, dependência, responsável/ação necessária e manter E8.1 aberta até execução íntegra.

### Fase 6 — Revisão pós-execução

1. Revisar o JSON final e confirmar integridade das contagens.
2. Conferir que nenhum arquivo de teste foi criado/removido durante a execução.
3. Executar `git diff --check`.
4. Revisar `git status` e `git diff`; confirmar que não há alterações de outra worktree.
5. Revisar alterações funcionais e testes de regressão.
6. Registrar versões relevantes de Node/npm, branch/HEAD, inventário, configuração do runner, data/hora, duração, relatório e totais.
7. Commitar apenas correções próprias, revisadas e aprovadas. Se não houver alteração funcional, fazer apenas a atualização documental necessária, sem commit vazio.
8. Revalidar HEAD e working tree após o commit.

## 5. Critérios de aprovação quantitativos

| Métrica | Critério |
|---|---|
| Inventário | Todos os `*.test.js` descobertos e executados |
| Lotes | 100% concluídos |
| Spawn/timeout | Zero erros e zero timeouts |
| TAP | Resumo completo e consistente em cada lote |
| Falhas | Zero |
| Cancelados | Zero, salvo justificativa explícita e aprovação do escopo |
| Skipped/TODO | Inventariados e justificados; não contabilizados como testes aprovados |
| Compilação | Exit code 0 |
| Harness isolado | Todos os testes aprovados |
| Integridade Git | `git diff --check` aprovado; nenhum arquivo externo staged |
| Evidência | JSON final preservado e referenciado no plano mestre |

A contagem exata de testes executados não deve ser presumida a partir dos 310 arquivos: um arquivo pode conter vários testes ou nenhum. O total autoritativo é o resumo TAP agregado do relatório final.

## 6. Tratamento de timeout e limites da ferramenta

- Timeout de lote (150 s) e timeout individual (60 s) são limites diferentes e devem ser registrados separadamente.
- Se o comando externo de execução atingir limite antes de o runner escrever o relatório, a execução é inconclusiva. Verificar processos remanescentes e arquivos de relatório antes de qualquer repetição.
- Não iniciar uma segunda bateria enquanto a primeira ou seus filhos ainda estiverem ativos.
- Se lotes de 10 ainda excederem o timeout, identificar o teste lento; só então ajustar o tamanho do lote ou timeout com justificativa mensurável, preservando os limites individuais razoáveis.
- Nunca remover `--test-force-exit`, reduzir cobertura ou marcar lote não executado como concluído para contornar travamento.

## 7. Riscos e mitigação

| Risco | Mitigação |
|---|---|
| Concorrência com outras worktrees | Espera e inspeção por linha de comando; não matar processos |
| Timeout global da ferramenta | Execução controlada, verificar processos/relatório antes de repetir |
| Flakiness | Reprodução isolada e por lote; corrigir causa, repetir bateria integral |
| Relatório sobrescrito | Nome exclusivo por tentativa |
| Inventário mudar entre contagem e execução | Guardar lista ordenada e comparar com arquivos do relatório |
| Compilação depender de pacote ausente | Registrar bloqueio; não instalar ou atualizar sem plano separado |
| Falso positivo por TAP incompleto | Manter validação estrita do runner |
| Mistura com alterações Rust | Não tocar/stage arquivos Rust ou binário sidecar nesta etapa |

## 8. Artefatos e evidências a entregar

- Relatório JSON da execução final, em caminho temporário preservado e citado no plano mestre.
- Log completo da compilação e da bateria.
- Inventário ordenado dos arquivos de teste.
- Resumo por lote e totais TAP.
- Lista de falhas/correções e testes de regressão, se houver.
- Commit(s) das correções próprias e commit documental, quando aplicável.
- Registro explícito de qualquer limitação ambiental remanescente.

## 9. Checklist operacional

- [ ] Host livre de suites/builds concorrentes.
- [ ] Branch/HEAD/working tree conferidos.
- [ ] `git diff --check` aprovado.
- [ ] Inventário recontado e lista preservada.
- [ ] Harness isolado aprovado.
- [ ] `npm run compile` aprovado.
- [ ] Bateria completa executada em lotes.
- [ ] JSON final íntegro e `complete: true`.
- [ ] Todos os lotes concluídos, zero falhas/timeouts/spawn errors.
- [ ] Skips/TODO/cancelled avaliados e justificados.
- [ ] Falhas corrigidas com regressão e bateria completa repetida, se necessário.
- [ ] Revisão final do diff e proteção dos arquivos da outra worktree.
- [ ] Evidências adicionadas ao plano mestre.
- [ ] E8.1 marcada como concluída somente após todos os gates acima.

## 10. Plano operacional da Fase 0

O procedimento detalhado para identificar e aguardar a liberação segura do host está em `plans/e8-1-phase-0-host-release.md`. Esse documento define a inspeção em duas capturas, classificação de processos, verificação de árvores pai/filho, critérios de bloqueio e formato do relatório. A Fase 0 não encerra processos nem inicia testes.

## 11. Próxima ação

**Não executar ainda:** a inspeção mais recente encontrou suites Node concorrentes ativas, incluindo `npm run test:rclone`, testes desktop gerais e testes focados de upload/concorrência. A próxima ação é aguardar o término natural, revalidar processos e iniciar pela Fase 0. Nenhum processo deve ser encerrado para liberar a bateria.
