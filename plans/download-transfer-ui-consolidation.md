# Plano: consolidar downloads por arquivo na área de transferências

## Objetivo

Corrigir a visualização de downloads WebDAV para que uma transferência de arquivo seja representada por um único item coerente, com bytes e percentual reais, sem multiplicar entradas de conclusão por requisições Range pequenas.

## Diagnóstico confirmado

- `streamDownload()` cria um tracker por requisição HTTP GET, com total igual ao tamanho do Range solicitado, não ao tamanho integral do arquivo.
- O renderer recebe esses trackers como operações independentes; requisições Range de 512 KiB podem, portanto, gerar várias entradas concluídas.
- `projectVisibleActivity()` suprime downloads até que `done >= 8 MiB`, escondendo downloads pequenos e requisições Range menores da aba Downloads.
- O histórico do engine só suprime eventos de thumbnail pequeno; outros Ranges concluídos são mantidos individualmente.
- A UI já sabe renderizar um item de download com percentual, mas a identidade e o total são por GET, não por arquivo.

## Fase 1 — regressão e contrato de agregação

1. Adicionar testes que reproduzam GETs Range sequenciais e concorrentes para o mesmo arquivo.
2. Definir o contrato: um item ativo por caminho, total igual ao tamanho do arquivo, progresso baseado em bytes únicos efetivamente entregues, e no máximo um evento de conclusão quando a cobertura do arquivo alcançar 100%.
3. Downloads parciais/incompletos não devem virar conclusão artificial.
4. Arquivos diferentes permanecem transferências independentes.

## Fase 2 — agregador de downloads no WebDAV

1. Implementar um componente pequeno e testável para agregar intervalos por caminho.
2. Unir intervalos recebidos sem contar bytes sobrepostos duas vezes.
3. Reutilizar o mesmo tracker entre requisições Range simultâneas/sequenciais dentro da janela de atividade.
4. Encerrar/limpar a sessão em sucesso integral, erro, cancelamento, desconexão e expiração por inatividade.
5. Preservar pause/resume/cancel e os timeouts atuais de cada requisição; não alterar MTProto, retries, criptografia ou concorrência de leitura.

## Fase 3 — integração e projeção

1. Fazer `streamDownload()` registrar início/fim de cada intervalo no agregador, atualizando o progresso por bytes únicos.
2. Projetar downloads ativos independentemente do limite de 8 MiB; thumbnails devem ser filtradas por identidade de thumbnail, não por tamanho de transferência.
3. Emitir um único evento concluído por arquivo somente quando todos os bytes do arquivo tiverem sido entregues.
4. Preservar falhas no histórico de erros e impedir que intervalos parciais sejam classificados como concluídos.
5. Manter uploads e eventos existentes sem regressão.

## Fase 4 — validação

Cobrir: arquivo pequeno; arquivo grande; Range único completo; vários Ranges sequenciais; Ranges concorrentes; intervalos sobrepostos; downloads simultâneos de caminhos diferentes; parcial interrompido; erro; cancelamento; pausa/retomada; thumbnails; histórico; upload.

Executar na worktree:
- `npm run check`
- `npm test`
- `npm run qa`

Corrigir e repetir os gates. Não marcar critérios como aprovados sem evidência.

## Critérios de aceite

- A aba Downloads mostra imediatamente um item por arquivo em andamento, inclusive abaixo de 8 MiB.
- O item mostra progresso monotônico e correto: bytes únicos recebidos / tamanho integral do arquivo.
- Ranges de 512 KiB do mesmo arquivo não geram linhas separadas nem conclusões artificiais.
- Há uma única conclusão quando a cobertura integral do arquivo termina.
- Parcial, erro, cancelamento e timeout não são apresentados como sucesso.
- Downloads independentes e uploads continuam isolados e funcionais.

## Restrições

- Alterar somente esta worktree.
- Não modificar branch principal, outras worktrees, protocolo Telegram, criptografia, estratégia de concorrência ou política de retry.
- Manter TypeScript estrito, TDD e estilo do `AGENTS.md`.
- Commits por fase concluída, com Conventional Commits em português.


## Resultado final da execução — 31/12/2026

**Status: concluído na worktree `worktrees/download-transfer-ui`.**

### Entrega

- Agregador por caminho e tamanho do arquivo, compartilhado entre GETs Range.
- União de intervalos recebidos, sem dupla contagem de bytes sobrepostos.
- Tracker com total do arquivo, progresso monotônico e controles compartilhados.
- Sessões parciais expiram sem gerar conclusão; erros e cancelamentos não são sucesso.
- Sessões ociosas são liberadas no encerramento do DriveServer.
- Downloads pequenos são projetados imediatamente; a filtragem de thumbnail atual foi preservada.
- O protocolo MTProto, a criptografia, a política de retry e a concorrência de leitura permaneceram inalterados.

### Cobertura de regressão

- Ranges sequenciais de 512 KiB para um arquivo de 1 MiB: um item e uma conclusão.
- Ranges sobrepostos: bytes únicos, sem duplicação.
- Ranges concorrentes e arquivos diferentes: sessões isoladas corretamente.
- Range parcial: permanece ativo na janela de agregação e expira sem conclusão artificial.
- Erro, cancelamento, abort do cliente e callback de conclusão com falha.
- Pausa/retomada compartilhada, inclusive para um Range iniciado depois da pausa.
- GET pequeno visível na projeção antes de atingir 8 MiB.

### Gates finais

| Gate | Resultado |
|---|---|
| `npm run check` | PASS — TypeScript main e renderer sem erros |
| `npm test` | PASS — 2.054 testes, 2.051 aprovados, 0 falhas, 3 ignorados |
| `npm run qa` | PASS — 22/22 critérios |
| Validação de protótipos | PASS — 424 casos, 0 erros e 0 alertas |
| Capturas visuais | PASS — 17/17 estados visíveis, 0 erros de console/renderer |
| Paridade visual | PASS — 38/38 regiões e 252/252 tokens |

### Commits

1. `0664256 docs(plan): detalhar correção do rastreamento de downloads` — plano e critérios.
2. `dc0c1d8 fix(download): agregar requisições Range por arquivo` — agregação, integração, projeção e testes de regressão.
3. Este registro documenta a validação final; será commitado separadamente como fechamento da fase de validação.

### Limites respeitados

Nenhuma operação desta execução escreveu na raiz ou em outras worktrees. No fechamento, o status da raiz mostrou uma alteração adicional em `apps/desktop/tests/cfapi-watcher.test.js` e alterações em outras worktrees que não constavam no inventário inicial; foram preservadas sem intervenção. A branch principal não foi alterada por esta execução.


## Revisão complementar baseada na QA — 31/12/2026

### Achado corrigido

A revisão do ciclo de vida das sessões encontrou uma lacuna que os gates gerais não detectavam: quando uma sessão ficava marcada como falha/cancelada e ainda havia outros GETs Range em voo, um novo GET para o mesmo arquivo podia finalizar e desregistrar o tracker antigo prematuramente.

Correção aplicada:
- Uma sessão falha/cancelada com requests em voo é retirada da chave reutilizável, mas continua registrada em `server.active` até que todos os seus requests antigos terminem.
- A nova tentativa recebe uma sessão/tracker independente.
- A finalização da sessão antiga só remove a chave do registry se ela ainda apontar para a própria sessão, evitando apagar uma sessão de retry criada para o mesmo arquivo.

Regressões adicionadas:
- Novo GET após cancelamento preserva o tracker anterior até o settle do Range antigo.
- Novo GET após falha preserva outros Ranges antigos em voo; a falha permanece no histórico e o retry pode concluir separadamente.

### Revalidação após a correção

| Gate | Resultado |
|---|---|
| `npm run check` | PASS |
| Testes direcionados de download/histórico/cache | PASS — 40/40 antes da ampliação; 11/11 testes de agregação após a ampliação |
| `npm test` | PASS — 2.055 testes, 2.052 aprovados, 0 falhas, 3 ignorados |
| `npm run qa` | PASS — 22/22 critérios |
| Validação de protótipos | PASS — 424 casos, 0 erros, 0 alertas |
| Capturas visuais | PASS — 17/17, 0 erros de console/renderer |
| Paridade visual | PASS — 38/38 regiões e 252/252 tokens |

### Observação de escopo QA

O gate visual/aceitação de 22 critérios valida a interface e a conformidade dos protótipos, mas não exercita por si só o ciclo de vida concorrente das sessões Range. Por isso, a regressão foi coberta com testes unitários dedicados ao registry e executada também na suíte integral.
