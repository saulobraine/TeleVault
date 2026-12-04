# Release Checklist — TeleVault / whitelabel

> **REGRA DURA:** nada pode ser **pushed** ou **published** ao GitHub até o usuário
> aprovar explicitamente. Nem tags, nem releases, nem artefatos, nem `npm publish`.

Contexto do incidente: a build whitelabel (v1.0.0) tinha `build.publish` apontando
para um feed público upstream (`github: saulobraine/TeleVault`, release mais recente
v1.3.0). Com `autoDownload`/`autoInstallOnAppQuit` ligados, **fechar o app instalava
o v1.3.0 por cima do whitelabel**. Mitigado em `src/updater.ts`.

---

## 1. Opções de feed (escolher UMA antes de empacotar)

### Opção A — Apontar para um feed do próprio whitelabel
Publicar as releases num repositório controlado por nós e assiná-las. Só então o
auto-update pode ser reativado de forma segura.

`package.json` → `build.publish`:
```json
"publish": {
  "provider": "github",
  "owner": "<ORG_WHITELABEL>",
  "repo": "<REPO_WHITELABEL>"
}
```
Requisitos: releases assinadas, feed privado/controlado, `autoDownload`/`autoInstallOnAppQuit`
religados **somente** após validação.

### Opção B — Remover o feed por completo
Sem feed, o updater faz **no-op gracioso** (defesa `resolvePublishedRepository()` em
`src/updater.ts`). Remova a chave `build.publish` inteira:

`package.json` → remover o bloco:
```json
"publish": {
  "provider": "github",
  "owner": "saulobraine",
  "repo": "TeleVault"
},
```
> Não deixe `"publish": {}` nem `"publish": ""` — embora tratados como vazio, é mais
> limpo remover a chave.

### Opção C — Opt-in apenas (APLICADA ATUALMENTE)
Mantém o feed, mas o app **nunca baixa nem instala sozinho**. Checagem só por ação
explícita do usuário (botão "Verificar atualizações") ou com
`optInCheckOnStartup: true` em `initialize()` (ver `main.ts`).

`package.json` → `build.publish` (recomendação enquanto C estiver vigente):
remover o bloco `publish` (equivale à B) **ou** apontar para feed próprio (A).
Enquanto o feed aponta para upstream, mantenha C.

---

## 2. Alteração exata recomendada em `package.json` (para o Dev2 aplicar)

SCOPE: esta mudança é do Dev2 (`package.json`). Não foi aplicada por Dev3.

**Recomendado (remover o feed upstream):** apagar a propriedade `publish` do objeto `build`,
ou seja, estas 5 linhas (atualmente linhas 61–65):

```json
    "publish": {
      "provider": "github",
      "owner": "saulobraine",
      "repo": "TeleVault"
    },
```

Resultado: `afterPack` passa a ser a última chave de `build`. A vírgula final de
`"portable": { ... }` (que hoje precede `publish`) deve ser mantida.

**Se preferir manter feed (opção A):** trocar `owner`/`repo` pelos do whitelabel.

---

## 3. Garantias aplicadas em `src/updater.ts` (Dev3)

- `autoDownload = false` e `autoInstallOnAppQuit = false` reafirmados **antes de cada**
  check e install (`_applyNoAutoInstall`), não só no setup — resiste a reativações acidentais.
- Checagem de startup é **opt-in** (`optInCheckOnStartup`, padrão `false`). Sem isso,
  nenhuma consulta ao feed acontece sozinha.
- `build.publish` ausente/vazio → `checkForUpdates()` faz **no-op gracioso**
  (`resolvePublishedRepository()` nulo → marca `unavailable`, não chama o updater).
- `installUpdate()` só age com feed presente e nunca dispara download implícito.
- Strict TS, sem `any`.

Wiring opcional (fora do escopo Dev3, em `main.ts`): passar
`optInCheckOnStartup: true` em `_initUpdater()` se quiser check automático sob C.

---

## 4. Auditoria de caminhos de publish/clobber

| Caminho | Risco | Ação |
|---|---|---|
| `package.json` → `build.publish` (`saulobraine/TeleVault`) | Feed upstream v1.3.0 sobrescreve whitelabel | Trocar (A) ou remover (B). **Dev2** |
| `.github/workflows/release.yml` (era `on: push: main`) | semantic-release criava tag/release + `gh release upload` publicava no feed a cada push | **Corrigido:** agora só `workflow_dispatch` (manual = aprovação) + `if` de defesa no job |
| `.releaserc.json` | Config do semantic-release; inerte sem o workflow acima | Documentado; não publica sozinho |
| Scripts npm `publish`/`deploy`/`release` | **Não existem.** `dist`/`pack` apenas compilam/local | OK |
| `.git/hooks/*` | Só `.sample` (inativos); sem publish | OK |
| `build/afterPack.ts` | Só aplica Electron Fuses; não publica | OK |
| `electron-builder --win --x64 --publish never` (release.yml) | Já neutraliza publish do builder | Mantido |

---

## 5. Fluxo seguro de release (quando o usuário aprovar)

1. Garantir árvore limpa e CI verde (`.github/workflows/ci.yml`: `npm ci && npm test`).
2. Escolher opção de feed (A/B/C) e ajustar `package.json` conforme §2.
3. Confirmar aprovação **explícita** do usuário.
4. Só então disparar `.github/workflows/release.yml` manualmente (Actions → Run workflow).
5. Reverter qualquer reativação de auto-download/install até feed próprio assinado.

Nunca reintroduzir `on: push:` no `release.yml` sem autorização.
