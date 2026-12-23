# Plano detalhado — E8.1 / Fase 0: liberação segura do host

**Objetivo:** determinar, com evidência verificável, quando o host Windows está livre para executar a validação automatizada do Desktop sem competir com testes, builds ou instalações de outras worktrees.

**Plano pai:** `plans/e8-1-full-desktop-test-suite.md`
**Plano mestre:** `plans/dehydrate-recursive-explorer.md`
**Worktree alvo:** `G:\projetos\teledrive\worktrees\televault-windows-native`
**Branch esperada:** `fix/windows-native-workthree`

## 1. Escopo e limites

Esta fase somente inspeciona processos e registra uma decisão de liberação. Não executa testes, builds, instalações, atualizações de dependências ou operações que alterem processos.

É proibido:
- encerrar, suspender, reiniciar ou alterar prioridade de processos de outras worktrees;
- matar processos Node, npm, Playwright, Chromium, Cargo/Rust ou ferramentas conectadas;
- iniciar a suíte, compilação, instalação ou captura visual durante concorrência;
- assumir que um processo é descartável apenas por estar consumindo CPU ou memória;
- usar apenas o nome do processo para classificá-lo; a linha de comando e a árvore pai/filho são necessárias.

Serviços permanentes de integração (MCP, servidores auxiliares) não são automaticamente bloqueadores. Devem ser diferenciados de tarefas transitórias de teste/build.

## 2. Definição de host liberado

O host só pode ser declarado liberado quando uma inspeção completa demonstrar:

1. Nenhuma execução ativa de `node --test`, `npm test`, `npm run test:*`, `test:batched` ou equivalente referente a suítes.
2. Nenhum processo de build/compilação relevante: `tsc`, `electron-builder`, `vite`, `webpack`, `cargo build/test`, compiladores nativos ou scripts de build do TeleVault.
3. Nenhuma instalação ou restauração de dependências em andamento: `npm install/ci`, `pnpm install`, `yarn install`, `npx` instalando pacote, ou download/instalação de browser.
4. Nenhum processo filho de teste/build continua ativo depois que o processo pai terminou.
5. A lista de processos foi obtida em duas inspeções consecutivas, separadas por um intervalo operacional razoável, sem reaparecimento de uma suíte concorrente.
6. Todos os processos ambíguos foram classificados ou mantidos como bloqueadores por precaução.

A ausência de processos encontrados em uma única consulta não é evidência suficiente se existirem processos de inicialização, shells intermediários ou filhos órfãos.

## 3. Inventário de processos a inspecionar

### 3.1 Processos candidatos a bloqueador

| Família | Exemplos de linha de comando | Decisão inicial |
|---|---|---|
| Testes Node | `node --test`, `--test-concurrency`, caminhos `*.test.js` | Bloqueia |
| NPM scripts de teste | `npm test`, `npm run test:rclone`, `npm run test:batched` | Bloqueia |
| Playwright/browser | `playwright test`, Chromium/Edge iniciado por teste, instalação de browser | Bloqueia se ligado a teste/instalação |
| TypeScript/build | `tsc`, `electron-builder`, `npm run compile/pack/dist` | Bloqueia |
| Rust/native | `cargo build`, `cargo test`, linker, rustc | Bloqueia |
| Dependências | `npm install/ci`, `pnpm/yarn install`, `npx -y` baixando pacote | Bloqueia |
| Serviços conectados | servidores MCP, busca, análise de imagem | Não bloqueia por padrão; confirmar que não executam testes/builds |

### 3.2 Informações obrigatórias por processo

Para cada candidato:
- PID e ParentProcessId;
- nome do executável;
- linha de comando completa;
- horário de criação;
- processo pai e filhos conhecidos;
- diretório de trabalho, quando possível;
- worktree/projeto ao qual pertence;
- classificação: bloqueador, serviço persistente ou inconclusivo;
- evidência que sustenta a classificação.

Se o diretório de trabalho não estiver disponível, usar a linha de comando, os caminhos dos scripts e a árvore de processos. Não inferir propriedade com base apenas no usuário Windows.

## 4. Procedimento operacional

### Passo 1 — Captura inicial

Executar PowerShell sem modificar o host:

```powershell
$processes = Get-CimInstance Win32_Process |
  Select-Object ProcessId, ParentProcessId, Name, CreationDate, CommandLine |
  Sort-Object CreationDate

$processes |
  Where-Object {
    $_.Name -match '^(node|npm|npx|pnpm|yarn|cmd|powershell|pwsh|cargo|rustc|link|cl|MSBuild|dotnet|chrome|msedge|chromium).*' -or
    $_.CommandLine -match '(--test|test:|playwright|electron-builder|\btsc\b|cargo (build|test)|npm (install|ci)|pnpm install|yarn install|chromium|playwright install)'
  } |
  Format-List ProcessId,ParentProcessId,Name,CreationDate,CommandLine
```

A consulta é apenas um filtro inicial; não classificar como bloqueador apenas por aparecer no filtro.

### Passo 2 — Construir a árvore pai/filho

1. Para cada processo candidato, localizar o pai pelo `ParentProcessId`.
2. Localizar filhos cujo `ParentProcessId` corresponda ao PID candidato.
3. Seguir a cadeia até identificar o comando de origem.
4. Se o pai já terminou, examinar o comando e os caminhos do filho para identificar se é processo órfão de uma suíte.
5. Não encerrar processos órfãos; se houver dúvida, manter bloqueado.

Exemplo de consulta para uma árvore específica:

```powershell
$all = Get-CimInstance Win32_Process
$pidToInspect = 12345
$all | Where-Object {
  $_.ProcessId -eq $pidToInspect -or $_.ParentProcessId -eq $pidToInspect
} | Format-List ProcessId,ParentProcessId,Name,CommandLine
```

Substituir o PID de exemplo pelo PID real observado; não executar comando de encerramento.

### Passo 3 — Classificação

Classificar cada candidato em uma destas categorias:

- **BLOQUEADOR:** teste/build/instalação em andamento ou filho relacionado ainda ativo.
- **SERVIÇO PERSISTENTE:** serviço auxiliar conectado, sem indício de teste/build/instalação.
- **INCONCLUSIVO:** linha de comando truncada, árvore incompleta, processo sem origem clara ou possível atividade de build/teste.

Regras:
- BLOQUEADOR impede liberação.
- INCONCLUSIVO impede liberação até obter evidência suficiente.
- SERVIÇO PERSISTENTE pode permanecer ativo, mas sua classificação deve ser registrada.
- Não classificar `npx` como serviço permanente sem verificar se está baixando/instalando pacote.

### Passo 4 — Espera passiva

Se houver bloqueadores:
1. Registrar PID, comando, worktree provável e motivo.
2. Não interagir com os processos.
3. Aguardar seu término natural.
4. Repetir a captura após um intervalo operacional (por exemplo, 60 segundos).
5. Verificar novamente processos filhos e novas instâncias.
6. Se persistirem, manter a fase bloqueada; não definir prazo artificial nem matar processos.

### Passo 5 — Dupla confirmação

Quando a primeira captura não apontar bloqueadores/inconclusivos:
1. Repetir a consulta após pelo menos 60 segundos.
2. Comparar PIDs e linhas de comando das duas capturas.
3. Verificar que nenhum processo novo de teste/build/instalação apareceu.
4. Confirmar que nenhum filho órfão continua ativo.
5. Só então registrar **HOST LIBERADO** com data/hora das duas inspeções.

Se surgir processo concorrente entre as capturas, reiniciar a dupla confirmação.

### Passo 6 — Handoff para a Fase 1 do plano pai

Após a liberação:
1. Não iniciar testes automaticamente nesta fase.
2. Registrar a decisão e as evidências no plano pai.
3. Prosseguir para a Fase 1 — baseline imutável — do plano `e8-1-full-desktop-test-suite.md`.
4. A Fase 1 deve revalidar branch, HEAD, working tree, diff e inventário antes de qualquer execução.
5. Se o host voltar a ficar ocupado antes da bateria, suspender o avanço e repetir esta Fase 0.

## 5. Formato obrigatório do relatório de execução

Adicionar ao plano pai um registro com esta estrutura:

```text
Fase 0 — liberação do host
Data/hora inspeção 1:
Data/hora inspeção 2:
Host: Windows
Worktree alvo:
Branch/HEAD observado:
Bloqueadores:
- PID / comando / origem / status
Inconclusivos:
- PID / comando / motivo
Serviços persistentes mantidos:
- PID / comando / motivo para não bloquear
Processos filhos/órfãos verificados:
Decisão: BLOQUEADO | HOST LIBERADO
Justificativa:
Ações executadas: somente inspeção; nenhum processo encerrado
```

Não registrar senhas, tokens, argumentos que contenham segredos ou conteúdo de arquivos pessoais. Redigir argumentos sensíveis antes de anexar logs.

## 6. Critérios de aceite

- [ ] Duas capturas completas realizadas, separadas por pelo menos 60 segundos.
- [ ] Todos os processos candidatos classificados.
- [ ] Nenhum bloqueador ativo.
- [ ] Nenhum processo inconclusivo com possibilidade razoável de teste/build/instalação.
- [ ] Árvores pai/filho e processos órfãos avaliados.
- [ ] Serviços persistentes identificados e justificados.
- [ ] Nenhum processo encerrado, suspenso ou alterado.
- [ ] Decisão e evidências registradas no plano pai.
- [ ] Handoff autorizado para a Fase 1.

**Resultado negativo válido:** se houver qualquer bloqueador ou inconclusivo, a fase termina como **BLOQUEADA**, com lista de processos e próxima condição de reavaliação. Não é falha do plano nem autorização para interferir nos processos.

## 7. Estado inicial conhecido

Na inspeção anterior foram observados:
- `npm run test:rclone` e processo filho executando testes Node;
- suítes Node gerais do Desktop;
- testes focados em concorrência/upload;
- serviços auxiliares Node conectados.

A última inspeção já não é suficiente para declarar o estado atual do host. É obrigatório executar novamente os Passos 1–5 quando a fase for iniciada.

## 8. Próxima ação

Executar somente a captura inicial de processos, classificar os candidatos e aguardar passivamente os bloqueadores. Não executar compilação ou testes até concluir a dupla confirmação e registrar **HOST LIBERADO**.
