# TeleVault Desktop — Protótipos Versionáveis

Índice de protótipos autocontidos e CSP-safe (zero CDN, `@font-face` local Inter/JetBrains Mono, SVGs inline, tokens `:root`) gerados a partir do projeto Stitch `projects/10655410111563220920` (8 telas oficiais via `stitch:download_file`), do DOM/CSS de produção (`apps/desktop/renderer/` para `registro`) e dos frames locais `stitch-ref/drive-sync-*.html`.

> **Nota de proveniência:** Todos os arquivos `screenshot.png` nesta pasta são renders locais em `1280px` de largura gerados via Playwright a partir de cada `index.html` local — **não** são PNGs oficiais exportados pelo Stitch.

## Telas do Manifest (9) + Superfícies Drive Sync (5) — Total: 421 controles

| Slug | Título | Controles | Artefatos |
|---|---|---:|---|
| [`entrar-no-telegram`](./entrar-no-telegram/index.html) | Entrar no Telegram | 15 | [screenshot](./entrar-no-telegram/screenshot.png) · [actions](./entrar-no-telegram/actions.json) · [README](./entrar-no-telegram/README.md) |
| [`unidade-montada`](./unidade-montada/index.html) | Unidade Montada | 23 | [screenshot](./unidade-montada/screenshot.png) · [actions](./unidade-montada/actions.json) · [README](./unidade-montada/README.md) |
| [`desbloquear-cofre`](./desbloquear-cofre/index.html) | Desbloquear Cofre | 12 | [screenshot](./desbloquear-cofre/screenshot.png) · [actions](./desbloquear-cofre/actions.json) · [README](./desbloquear-cofre/README.md) |
| [`arquivos-no-drive`](./arquivos-no-drive/index.html) | Arquivos no Drive | 102 | [screenshot](./arquivos-no-drive/screenshot.png) · [actions](./arquivos-no-drive/actions.json) · [README](./arquivos-no-drive/README.md) |
| [`transferencias`](./transferencias/index.html) | Transferências | 39 | [screenshot](./transferencias/screenshot.png) · [actions](./transferencias/actions.json) · [README](./transferencias/README.md) |
| [`sincronizar`](./sincronizar/index.html) | Sincronizar | 40 | [screenshot](./sincronizar/screenshot.png) · [actions](./sincronizar/actions.json) · [README](./sincronizar/README.md) |
| [`opcoes`](./opcoes/index.html) | Opções | 35 | [screenshot](./opcoes/screenshot.png) · [actions](./opcoes/actions.json) · [README](./opcoes/README.md) |
| [`registro`](./registro/index.html) | Registro | 34 | [screenshot](./registro/screenshot.png) · [actions](./registro/actions.json) · [README](./registro/README.md) |
| [`auditoria`](./auditoria/index.html) | Auditoria | 35 | [screenshot](./auditoria/screenshot.png) · [actions](./auditoria/actions.json) · [README](./auditoria/README.md) |
| [`drive-sync-dialog`](./drive-sync-dialog/index.html) | Drive Sync Dialog (Estados A / B / C) | 20 | [screenshot](./drive-sync-dialog/screenshot.png) · [actions](./drive-sync-dialog/actions.json) · [README](./drive-sync-dialog/README.md) |
| [`drive-sync-navigation-f1`](./drive-sync-navigation-f1/index.html) | Drive Sync Navigation (F1) | 26 | [screenshot](./drive-sync-navigation-f1/screenshot.png) · [actions](./drive-sync-navigation-f1/actions.json) · [README](./drive-sync-navigation-f1/README.md) |
| [`drive-sync-selective-tree`](./drive-sync-selective-tree/index.html) | Drive Sync Selective Tree | 11 | [screenshot](./drive-sync-selective-tree/screenshot.png) · [actions](./drive-sync-selective-tree/actions.json) · [README](./drive-sync-selective-tree/README.md) |
| [`drive-sync-pane-errors-pause`](./drive-sync-pane-errors-pause/index.html) | Drive Sync Pane Errors & Pause | 9 | [screenshot](./drive-sync-pane-errors-pause/screenshot.png) · [actions](./drive-sync-pane-errors-pause/actions.json) · [README](./drive-sync-pane-errors-pause/README.md) |
| [`drive-sync-blocked-empty-states`](./drive-sync-blocked-empty-states/index.html) | Drive Sync Blocked & Empty States | 20 | [screenshot](./drive-sync-blocked-empty-states/screenshot.png) · [actions](./drive-sync-blocked-empty-states/actions.json) · [README](./drive-sync-blocked-empty-states/README.md) |

---

## Relatório Consolidado de Especificação Funcional e QA

> [!WARNING]
> **Nota de cobertura:** Não declarar 100% de cobertura funcional enquanto existirem controles com status `partial` (**68**), `inferred` (**4**), `unknown` (**1**) ou `conflict` (**73**). Apenas **275 de 421 controles (65,3%)** possuem especificação funcional totalmente `confirmed` em produção.

### 1. Resultado da Auditoria Programática

- **Status:** `PASS` (integridade estrutural e consistência matemática de todos os 14 `actions.json` verificadas; nenhuma alteração fora de `apps/desktop/prototypes/`).
- **JSON válido e IDs únicos:** 14/14 arquivos válidos, zero IDs duplicados dentro de cada tela.
- **Contagem de controles:** `totalControls === controls.length` em todas as telas, soma exata de **421** controles.
- **Campos obrigatórios:** 421/421 controles contêm `id`, `label`, `tipo`, `papel`, `estado`, `functionalSpec`, `specificationStatus`, `evidence`, `ambiguities` e `testCases`.
- **Test cases:** **407** casos de teste com `automationStatus` válido (`ready`, `blocked`, `manual`, `not-applicable`).
- **Consistência de `summary`:** Todas as contagens nos resumos dos 14 arquivos batem com os valores reais calculados sobre `controls[]` e `testCases[]` *(nota estrutural: os shards usam chaves equivalentes para o resumo de automação — `summary.testCases.byAutomationStatus`, `summary.testCasesAutomationStatus` ou `summary.testCasesByAutomationStatus`)*.
- **Mapeamento em produção (`productionMapping.module`):** Todas as referências não-nulas existem no disco em `apps/desktop/`.

### 2. Totais Consolidados

| Métrica | Quantidade | Percentual |
|---|---:|---:|
| **Total de Controles** | **421** | **100,0%** |
| `confirmed` | 275 | 65,3% |
| `partial` | 68 | 16,2% |
| `inferred` | 4 | 1,0% |
| `unknown` | 1 | 0,2% |
| `conflict` | 73 | 17,3% |
| **Total de Test Cases** | **407** | **100,0%** |
| `ready` | 328 | 80,6% |
| `blocked` | 65 | 16,0% |
| `manual` | 10 | 2,5% |
| `not-applicable` | 4 | 1,0% |

### 3. Matriz Consolidada dos 14 Protótipos

| Slug | Título | Controles | `confirmed` | `partial` | `inferred` | `unknown` | `conflict` | Test Cases (`ready`/`blocked`/`manual`/`n-a`) | Artefatos |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| `entrar-no-telegram` | Entrar no Telegram | 15 | 9 | 1 | 0 | 1 | 4 | **15** (10 / 5 / 0 / 0) | [index](./entrar-no-telegram/index.html) · [screenshot](./entrar-no-telegram/screenshot.png) · [actions](./entrar-no-telegram/actions.json) · [README](./entrar-no-telegram/README.md) |
| `unidade-montada` | Unidade Montada | 23 | 13 | 1 | 0 | 0 | 9 | **23** (17 / 6 / 0 / 0) | [index](./unidade-montada/index.html) · [screenshot](./unidade-montada/screenshot.png) · [actions](./unidade-montada/actions.json) · [README](./unidade-montada/README.md) |
| `desbloquear-cofre` | Desbloquear Cofre | 12 | 8 | 0 | 0 | 0 | 4 | **13** (9 / 4 / 0 / 0) | [index](./desbloquear-cofre/index.html) · [screenshot](./desbloquear-cofre/screenshot.png) · [actions](./desbloquear-cofre/actions.json) · [README](./desbloquear-cofre/README.md) |
| `arquivos-no-drive` | Arquivos no Drive | 102 | 57 | 25 | 1 | 0 | 19 | **103** (58 / 45 / 0 / 0) | [index](./arquivos-no-drive/index.html) · [screenshot](./arquivos-no-drive/screenshot.png) · [actions](./arquivos-no-drive/actions.json) · [README](./arquivos-no-drive/README.md) |
| `transferencias` | Transferências | 39 | 27 | 1 | 0 | 0 | 11 | **39** (37 / 0 / 0 / 2) | [index](./transferencias/index.html) · [screenshot](./transferencias/screenshot.png) · [actions](./transferencias/actions.json) · [README](./transferencias/README.md) |
| `sincronizar` | Sincronizar | 40 | 26 | 2 | 0 | 0 | 12 | **41** (39 / 0 / 0 / 2) | [index](./sincronizar/index.html) · [screenshot](./sincronizar/screenshot.png) · [actions](./sincronizar/actions.json) · [README](./sincronizar/README.md) |
| `opcoes` | Opções | 35 | 22 | 5 | 3 | 0 | 5 | **35** (21 / 5 / 9 / 0) | [index](./opcoes/index.html) · [screenshot](./opcoes/screenshot.png) · [actions](./opcoes/actions.json) · [README](./opcoes/README.md) |
| `registro` | Registro | 34 | 32 | 1 | 0 | 0 | 1 | **17** (17 / 0 / 0 / 0) | [index](./registro/index.html) · [screenshot](./registro/screenshot.png) · [actions](./registro/actions.json) · [README](./registro/README.md) |
| `auditoria` | Auditoria | 35 | 26 | 1 | 0 | 0 | 8 | **35** (35 / 0 / 0 / 0) | [index](./auditoria/index.html) · [screenshot](./auditoria/screenshot.png) · [actions](./auditoria/actions.json) · [README](./auditoria/README.md) |
| `drive-sync-dialog` | Drive Sync Dialog (Estados A / B / C) | 20 | 20 | 0 | 0 | 0 | 0 | **20** (19 / 0 / 1 / 0) | [index](./drive-sync-dialog/index.html) · [screenshot](./drive-sync-dialog/screenshot.png) · [actions](./drive-sync-dialog/actions.json) · [README](./drive-sync-dialog/README.md) |
| `drive-sync-navigation-f1` | Drive Sync Navigation (F1) | 26 | 13 | 13 | 0 | 0 | 0 | **26** (26 / 0 / 0 / 0) | [index](./drive-sync-navigation-f1/index.html) · [screenshot](./drive-sync-navigation-f1/screenshot.png) · [actions](./drive-sync-navigation-f1/actions.json) · [README](./drive-sync-navigation-f1/README.md) |
| `drive-sync-selective-tree` | Drive Sync Selective Tree | 11 | 11 | 0 | 0 | 0 | 0 | **11** (11 / 0 / 0 / 0) | [index](./drive-sync-selective-tree/index.html) · [screenshot](./drive-sync-selective-tree/screenshot.png) · [actions](./drive-sync-selective-tree/actions.json) · [README](./drive-sync-selective-tree/README.md) |
| `drive-sync-pane-errors-pause` | Drive Sync Pane Errors & Pause | 9 | 2 | 7 | 0 | 0 | 0 | **9** (9 / 0 / 0 / 0) | [index](./drive-sync-pane-errors-pause/index.html) · [screenshot](./drive-sync-pane-errors-pause/screenshot.png) · [actions](./drive-sync-pane-errors-pause/actions.json) · [README](./drive-sync-pane-errors-pause/README.md) |
| `drive-sync-blocked-empty-states` | Drive Sync Blocked & Empty States | 20 | 9 | 11 | 0 | 0 | 0 | **20** (20 / 0 / 0 / 0) | [index](./drive-sync-blocked-empty-states/index.html) · [screenshot](./drive-sync-blocked-empty-states/screenshot.png) · [actions](./drive-sync-blocked-empty-states/actions.json) · [README](./drive-sync-blocked-empty-states/README.md) |
| **TOTAL** | **14 protótipos** | **421** | **275** | **68** | **4** | **1** | **73** | **407** (328 / 65 / 10 / 4) | — |

### 4. Principais Divergências Protótipo vs Produção

1. **Atalhos e estrutura da Sidebar (`renderer/app.ts`, `renderer/index.html`):**
   - Protótipos exibem `Opções ⌘5` na sidebar, `Arquivos no Drive ⌘2`, `Transferências ⌘3`, `Sincronizar ⌘4` e `Registro ⌘6`.
   - Em produção (`CTRL_TAB_MAP`), `Opções` foi movida para o menu do perfil, `⌘2` navega para `sync` (Sincronizar), `⌘3` não existe, `⌘4` navega para `registro`, `⌘5` navega para `auditoria` e `Arquivos` não tem atalho `⌘2`.
   - Telas de autenticação/desbloqueio (`entrar-no-telegram`, `desbloquear-cofre`) exibem a sidebar ativa com links `#` nos protótipos, enquanto em produção a navegação exige `_store.isLoggedIn()`.
   - O resumo de velocidade na sidebar (`Abrir Transferências`) é link navegável nos protótipos, mas em produção (`#sidebarUploadCard`) é apenas indicador passivo (sem handler de clique na maior parte das telas) exibindo somente UPLOAD.
2. **Capacidade NVMe (`arquivos-no-drive`, `files-view.ts`):**
   - Protótipo exibe teto de **64 GB** para o cache NVMe; produção (`files-view.ts:931`) exibe **`0,0 / 10 GB`**.
3. **Rótulo e semântica de Pin Offline (`arquivos-no-drive`, `files-renderers.ts`):**
   - Protótipo rotula a ação como `"Baixar / Sincronizar"` com toast de sincronização; produção (`files-renderers.ts:198`) usa `"Manter em cache offline"` com ação `"pin"`.
4. **Ações destrutivas sem confirmação em produção:**
   - **Sair da conta** (`a-17` / `logout`): especificado com confirmação destrutiva nos inventários, mas `_runProfileAction('logout')` em `renderer/app.ts` invoca o IPC `sair` imediatamente sem diálogo.
   - **Limpar cachê NVMe** (`btn-clear-nvme-cache`): marcado como papel `destrutiva`, porém nem protótipo nem produção exibem confirmação prévia.
   - **Limpar concluídas** (`clearCompletedBtn` em `transferencias`), **Limpar** (`btnClearLogs` em `registro`) e **Limpar buffer visual** (`clear-buffer` em `auditoria`): especificados com confirmação no protótipo, mas executam imediatamente em produção (`limparHistoricoTransferencias`, `_clearLogs()`, `_clearEvents()`).
5. **Fluxo de atualização simulado vs `updates-view.ts`:**
   - Protótipos simulam download/progresso local ao clicar em `"Atualizar"` (`[data-update-start]`) e alteram o texto em `"Reiniciar agora"` sem reiniciar o processo; em produção (`updates-view.ts`), `[data-update-start]` dispara `checkForUpdates` e `btnTitlebarUpdate` / instalação usam `installUpdate`.
6. **Abas, botões e fluxos ausentes ou sem handler:**
   - **Transferências:** aba `"Pausadas (1)"`, botão de linha inteira `"Reupar arquivo"` (produção só tem retentativa granular por parte `"Retentar parte"`) e botão individual `"Remover"` em `errorHistory` não existem em produção.
   - **Sincronizar:** botão `"Limpar cache local ⌥C"` não existe nessa tela em produção (nem atalho `Alt+C`); botões `"Detalhes do canal"` (`Configurações do canal`) são renderizados sem listener de clique (`no-op`).
   - **Unidade Montada:** seletor de letra de unidade (`drive-letter`) aparece habilitado com unidade montada no protótipo, enquanto em produção (`drive-view.ts`) é desabilitado quando montado e oculto no modo CFAPI nativo.
   - **Drive Sync (telas futuras / estados bloqueados):** ações de resolução de conflito (`Manter local`, `Aceitar nuvem`, `Manter ambos (cópia)`, `Resolução por item — em breve`) e ações do painel de erro/pausa (`Tentar de novo`, `Ver detalhes`, `Trazer de volta`) ainda não possuem canais IPC dedicados em `preload.ts`.

### 5. Pendências que Exigem Decisão Humana

1. **Link morto de 2FA (`entrar-no-telegram` -> `a-10`, status `unknown`):** Definir se `"Precisa de ajuda com o 2FA?"` abrirá modal interno, tooltip explicativo ou URL externa de suporte.
2. **Botões sem rótulo no Stitch (`opcoes` -> `button-19`, `button-20`, `button-21`, status `inferred`):** Inspecionar visualmente o HTML/design original do Stitch para confirmar função ou removê-los da especificação caso sejam artefatos visuais.
3. **Confirmação em ações destrutivas (`Sair da conta`, `Limpar cachê`, `Limpar concluídas`, `Limpar logs`, `Limpar buffer`):** Decidir se produção deve ganhar diálogo de confirmação (alinhando à especificação) ou se a especificação deve ser atualizada para execução imediata.
4. **Paridade de atalhos e sidebar:** Confirmar produção (`CTRL_TAB_MAP` + `Opções` no popover de perfil + `Auditoria ⌘5`) como fonte da verdade e atualizar os protótipos Stitch divergentes, ou reintroduzir atalhos faltantes (`⌘3` para Transferências).
5. **Teto de cache NVMe (10 GB vs 64 GB) e botões sem handler (`Detalhes do canal`, `Pausadas`, `Reupar arquivo`):** Definir quais recursos serão implementados em produção e quais devem ser removidos dos protótipos.
6. **Padronização do schema de `summary` nos `actions.json`:** Opcionalmente unificar as chaves `summary.testCases.byAutomationStatus`, `summary.testCasesAutomationStatus` e `summary.testCasesByAutomationStatus` em um único formato para scripts de CI futuros.
