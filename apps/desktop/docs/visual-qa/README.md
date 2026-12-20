# QA visual e funcional do TeleVault

## Objetivo

Usar os 14 protótipos versionados em `prototypes/` como referência visual local e os respectivos `actions.json` como contrato funcional rastreável.

**Proveniência:** os PNGs de referência gerados pelo pipeline são capturas locais dos `index.html` dos protótipos. Eles não são PNGs oficiais exportados pelo Google Stitch. O pipeline registra essa distinção no manifesto.

## Comandos

Executar a partir de `apps/desktop`:

```bash
npm run validate:prototypes
npm run prototype:visual
npm run visual
npm run tokens
npm run parity
npm run qa
npm run check
npm run check:tests
npm run test:prototypes
npm run test:visual-qa
```

- `validate:prototypes`: valida JSON, IDs, maturidade, evidências, mapeamentos e coerência entre maturidade e automação.
- `prototype:visual`: renderiza os 14 HTMLs em Chromium a 1280px e grava referências em `.visual/prototype-reference/`.
- `visual`: compila e captura as nove telas/estados atualmente disponíveis na aplicação real.
- `tokens`: compara os 28 tokens compartilhados dos nove protótipos principais com os valores computados no renderer.
- `parity`: recompila, captura as referências e o aplicativo e compara regiões visuais. Exige as 14 telas e 28 regiões; estados ainda ausentes na produção resultam em `BLOCKED`.
- `qa`: executa os gates estáticos e consome relatórios recentes de captura, tokens e paridade.
- `check:tests`: verifica os testes TypeScript em `tsconfig.tests.json`.
- `test:prototypes` e `test:visual-qa`: executam os testes TypeScript compilados.

## Referências e relatórios

- Fontes visuais: `prototypes/<slug>/index.html`.
- Inventário funcional: `prototypes/<slug>/actions.json`.
- Capturas de referência geradas: `.visual/prototype-reference/`.
- Capturas da aplicação real: `.visual/*.png`.
- Manifestos e relatórios: `.visual/manifest.json`, `.visual/prototype-reference/manifest.json`, `.visual/tokens.json`, `.visual/parity.json` e `.visual/prototype-validation.*`.

Os artefatos em `.visual/` são gerados e ignorados pelo Git. As fontes de referência versionadas permanecem em `prototypes/`.

## Cobertura visual

As 14 telas são obrigatórias. Atualmente, nove telas/estados têm captura na aplicação real:
- Entrar no Telegram
- Unidade Montada
- Desbloquear Cofre
- Arquivos no Drive
- Transferências
- Sincronizar
- Opções
- Registro
- Auditoria

As cinco superfícies Drive Sync adicionais possuem referências locais, mas ainda precisam ser ligadas a estados/capturas da aplicação real:
- Drive Sync Dialog
- Drive Sync Navigation F1
- Drive Sync Selective Tree
- Drive Sync Pane Errors & Pause
- Drive Sync Blocked & Empty States

Enquanto essas cinco capturas não existirem, a paridade geral deve permanecer `BLOCKED`. Não reduzir o escopo obrigatório para obter um PASS artificial.

## Baseline de tokens

Os tokens são extraídos do bloco CSS `:root` dos nove protótipos principais e comparados com o estilo computado do renderer.

O relatório usa:
- `referenceVerified: true`: os nove arquivos locais foram lidos e comparados.
- `referenceType: local-prototype-html-render`: a origem é o HTML versionado.
- `officialStitchPng: false` e `baselineVerified: false`: não há alegação de que os PNGs sejam exportações oficiais do Stitch.

## Regras de aprovação

- Ausência de referência, captura, dimensão, estado ou cobertura resulta em `BLOCKED`.
- Divergência acima da tolerância resulta em `FAIL`.
- Um relatório antigo não pode ser reutilizado como aprovação atual.
- Zero regiões comparadas nunca é PASS.
- Não aumentar tolerâncias apenas para liberar o pipeline.
- Não editar HTMLs ou screenshots de referência para fazer o aplicativo passar.
- Não classificar como `ready` um teste associado a especificação `conflict`, `unknown` ou `inferred`.
- Os cenários destrutivos devem usar dados e contas isolados.
