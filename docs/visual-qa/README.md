# QA visual do TeleVault

## Objetivo

Validar separadamente:
- renderização das telas no Chromium;
- tokens CSS computados;
- comparação com referências aprovadas do Google Stitch;
- integridade e atualidade das evidências consumidas pelo QA.

Uma execução sem referências não é uma aprovação.

## Comandos

Executar a partir de `apps/desktop`:

```bash
npm run visual
npm run tokens
npm run parity
npm run qa
npm run check
```

- `visual`: compila o renderer, captura as nove telas e grava `.visual/manifest.json` e PNGs.
- `tokens`: compila o renderer e mede os estilos computados em Chromium. A medição atual usa valores provisórios de uma referência legada; não homologa a paridade com o projeto Stitch ativo.
- `parity`: compara as sete telas com pares configurados em `scripts/visual-compare.js`. Exige duas regiões por tela. Referência ausente, captura ausente, dimensões incompatíveis ou cobertura incompleta resultam em `BLOCKED` e código de saída diferente de zero.
- `qa`: consome os relatórios e bloqueia ausência, corrupção, baseline não verificada ou evidência de paridade desatualizada.

## Evidências

- Capturas do aplicativo e relatórios gerados ficam em `apps/desktop/.visual/` e não devem ser versionados.
- Referências aprovadas do Stitch ficam em `apps/desktop/.visual/stitch/` e podem ser versionadas.
- Cada referência deve ter origem, tela, ID do projeto/tela Stitch, data de exportação e resolução documentadas em `stitch/manifest.json`.
- Um render local de HTML exportado não deve ser rotulado como screenshot oficial do Stitch. Identifique a origem no manifesto.

Nomes de arquivos esperados atualmente pelo comparador:

```text
unidade-montada.png
entrar-no-telegram.png
sincronizar.png
registro.png
auditoria.png
transferencias.png
arquivos-no-drive.png
```

Os diálogos A/B/C são registrados como pendências opcionais até que existam capturas do aplicativo e referências aprovadas correspondentes.

## Estado da baseline

O projeto legado `3707174131632711961` não foi recuperado na sondagem documentada em 09/12/2026. O projeto candidato `10655410111563220920` precisa ser confirmado como fonte oficial antes de homologar cores, tipografia e espaçamentos.

Por isso:
- `token-conformance.js` informa `baselineVerified: false`;
- o gate G17 permanece reprovado até a baseline ser conferida com o projeto ativo;
- o gate G18 permanece reprovado enquanto os pares de referência não existirem e forem comparados;
- não se deve alterar o status de baseline verificada apenas para liberar o CI.

## Política de falha

- `0` regiões comparadas nunca é PASS.
- Relatórios antigos são invalidados antes de uma nova captura/medição/comparação.
- A data do relatório de paridade deve ser posterior à última alteração das imagens de entrada.
- Falha no Chromium, PNG inválido ou evidência ausente deve deixar o gate em estado bloqueado/reprovado.
