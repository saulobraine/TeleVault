# QA visual e funcional do TeleVault

## Objetivo

Usar os 14 protótipos versionados em `prototypes/` como referência visual local e os respectivos `actions.json` como contrato funcional rastreável.

**Proveniência:** os PNGs de referência gerados pelo pipeline são capturas locais dos `index.html` dos protótipos. Eles não são PNGs oficiais exportados pelo Google Stitch. A comparação atual comprova paridade com os HTMLs locais, não homologação visual oficial do Stitch.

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

- `reconcile:prototypes`: aplica reconciliações explícitas baseadas em evidência de produção; é idempotente e preserva itens inferidos/desconhecidos.
- `validate:prototypes`: valida JSON, IDs, maturidade, evidências, mapeamentos e coerência entre maturidade e automação.
- `prototype:visual`: renderiza os 14 HTMLs em Chromium a 1280px e grava referências em `.visual/prototype-reference/`.
- `visual`: compila e captura 17 telas/estados da aplicação real/harness, incluindo os estados Drive Sync.
- `tokens`: compara 252 valores computados dos nove protótipos principais com o renderer.
- `parity`: compara 38 regiões obrigatórias em 14 telas/estados com as referências locais.
- `qa`: executa 22 gates estáticos e consome relatórios recentes de captura, tokens, paridade e validação.
- `check:tests`, `test:prototypes`, `test:visual-qa` e `test:qa`: verificam e executam os testes QA em TypeScript.

## Referências e relatórios

- Fontes visuais: `prototypes/<slug>/index.html`.
- Inventário funcional: `prototypes/<slug>/actions.json`.
- Capturas de referência geradas: `.visual/prototype-reference/`.
- Capturas da aplicação/harness: `.visual/*.png`.
- Manifestos e relatórios: `.visual/manifest.json`, `.visual/prototype-reference/manifest.json`, `.visual/tokens.json`, `.visual/parity.json` e `.visual/prototype-validation.*`.

Os artefatos em `.visual/` são gerados e ignorados pelo Git. As fontes de referência versionadas permanecem em `prototypes/`.

## Estado atual

- 14 telas, 421 controles e 424 casos de teste.
- 126 divergências/semânticas resolvidas com base no renderer como fonte funcional, incluindo navegação de arquivos, controles da janela, upload, atualização, logout, cache, ações de sincronização, pin offline, criação de canal privado, retry de sincronização por pasta, steppers de limite de cache, revisão/bloqueio D1, detalhes/retentativa segura de falhas por pasta, envio do código de login, campo de senha mestra atual e seleção acessível da lista/grade/assistente.
- 389 especificações confirmadas, 31 parciais e 1 ainda não resolvida.
- 17/17 capturas visíveis e sem erros de console/renderer.
- 252/252 tokens e 38/38 regiões dentro da tolerância.

O gate G19 permanece bloqueado por um link de ajuda 2FA sem destino definido e ausente em produção. Não inventar URL ou fluxo sem decisão de produto.

## Regras de aprovação

- Ausência de referência, captura, dimensão, estado ou cobertura resulta em `BLOCKED`.
- Divergência acima da tolerância resulta em `FAIL`.
- Um relatório antigo não pode ser reutilizado como aprovação atual.
- Zero regiões comparadas nunca é PASS.
- Não aumentar tolerâncias apenas para liberar o pipeline.
- Não editar HTMLs ou screenshots de referência para fazer o aplicativo passar.
- Não classificar como `ready` um teste associado a especificação `conflict`, `unknown` ou `inferred`.
- Cenários destrutivos devem usar dados e contas isolados.
