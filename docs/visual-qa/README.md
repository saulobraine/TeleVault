# QA visual e funcional do TeleVault

## Objetivo e proveniência

Os 14 protótipos versionados em `apps/desktop/prototypes/` são a referência visual local. Seus `actions.json` documentam os controles, especificações, evidências, mapeamentos de produção e casos de teste.

**Importante:** as referências PNG geradas pelo pipeline são renderizações locais dos HTMLs dos protótipos. Não são exportações oficiais do Google Stitch. A paridade atual mede consistência com essas fontes locais, não homologação contra PNGs oficiais do Stitch.

## Comandos

Executar a partir de `apps/desktop`:

```bash
npm run reconcile:prototypes
npm run validate:prototypes
npm run prototype:visual
npm run visual
npm run tokens
npm run parity
npm run qa
npm run check
npm run check:tests
npm run test:qa
```

- `reconcile:prototypes`: aplica apenas reconciliações explícitas com evidência de produção. É idempotente e não altera especificações inferidas/desconhecidas.
- `validate:prototypes`: valida os 14 inventários, IDs, maturidade, evidências, mapeamentos e cobertura de casos de teste.
- `prototype:visual`: renderiza os 14 HTMLs em Chromium a 1280px e grava referências locais em `.visual/prototype-reference/`.
- `visual`: captura 17 telas/estados do renderer, incluindo os estados Drive Sync.
- `tokens`: compara 252 valores computados contra os nove protótipos principais.
- `parity`: compara 38 regiões obrigatórias em 14 telas/estados contra as referências HTML locais.
- `qa`: executa 22 gates estáticos e consome relatórios recentes de captura, tokens, paridade e inventário.
- `check:tests`, `test:prototypes`, `test:visual-qa` e `test:qa`: verificam e executam a suíte QA escrita em TypeScript.

## Estado atual

- Inventário: 14 telas, 421 controles e 424 casos de teste.
- Mapeamento: nenhum controle sem código ou disposição explícita justificada.
- Cobertura: nenhum controle sem caso de teste ou justificativa; todos os casos têm assertions e pré-condições.
- Reconciliação: 126 divergências/semânticas resolvidas usando o comportamento do renderer como fonte funcional, incluindo navegação de arquivos, controles da janela, upload, atualização, logout, cache, ações de sincronização, pin offline, criação de canal privado, retry de sincronização por pasta, steppers de limite de cache, revisão/bloqueio D1, detalhes/retentativa segura de falhas por pasta, envio do código de login, campo de senha mestra atual e seleção acessível da lista/grade/assistente.
- Especificações: 389 confirmadas, 31 parciais e 1 pendente de decisão de produto.
- Captura: 17/17 estados visíveis, sem erros de console/renderer.
- Tokens: 252/252 conformes com os protótipos HTML locais.
- Paridade: 38/38 regiões aprovadas.

O gate G19 permanece bloqueado por uma especificação não resolvida: o link de ajuda de 2FA não tem destino/modal implementado no protótipo e está ausente em produção. A finalidade ainda exige decisão de produto; não inventar URL ou fluxo.

## Política de aprovação

- Ausência de referência, captura, dimensão, estado ou cobertura resulta em `BLOCKED`.
- Divergência acima da tolerância resulta em `FAIL`.
- Relatórios antigos não podem ser reutilizados como aprovação.
- Zero regiões comparadas nunca é PASS.
- Não aumentar tolerâncias apenas para liberar o pipeline.
- Não editar referências para fazer o aplicativo passar.
- Não classificar como `ready` um teste associado a especificação `conflict`, `unknown` ou `inferred`.
- Não alterar a maturidade de uma especificação sem evidência rastreável.
