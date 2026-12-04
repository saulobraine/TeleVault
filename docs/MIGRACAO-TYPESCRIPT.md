# Migração para TypeScript 100% tipado (sem `any`)

Regra de ouro: **nenhum `any`**, nenhum `@ts-ignore`, `@ts-nocheck` ou `as any`.
Use `unknown` + narrowing (`typeof`, `in`, type guards) quando o tipo não é conhecido.

## Pipeline (já configurado)

- **Dois** configs (Node e DOM não podem conviver — conflitos como `Notification`):
  - `tsconfig.json` → processo principal (`main.ts`, `preload.ts`, `src/**`, `build/**`), `lib: ES2022`, `types: [node]`.
  - `tsconfig.renderer.json` → renderer (`renderer/**`), `lib: ES2022 + DOM`, `types: []`.
- Ambos com `strict: true`, `noImplicitAny: true`, `useUnknownInCatchVariables: true`,
  emissão **in-place** (sem `outDir`) — `tsc` gera o `.js` ao lado de cada `.ts`.
- `npm run compile` → roda os dois configs (gera os `.js` que o Electron/HTML consomem).
- `npm run check` → os dois configs com `--noEmit`.
- `npm run start` / `pack` / `dist` / `test` já compilam antes.
- Os `.js` gerados **não são fonte** — a fonte é o `.ts`. Não edite `.js`.

## Processo principal (`main.ts`, `preload.ts`, `src/**/*.ts`)

- `const x = require('y')` → `import x = require('y');` (tipado) ou `import ... from 'y'`.
- `module.exports = X` → `export = X` (mantém `require()` funcionando).
- `module.exports = { a, b }` (vários) → `export const a = ...; export function b() ...`
  (o `tsc` CommonJS gera `exports.a`, compatível com `require('./x').a`).
- Tipar `config`, opções e payloads com `interface`. Nada de objeto solto sem tipo.
- `catch (e)` → `e` é `unknown`; converta com um helper (`erroMessage(e: unknown)`).

## Renderer (`renderer/**/*.ts`)

- O renderer **não usa `import`** (carregado por `<script src>`; `file://` bloqueia ES modules).
- Cada módulo vira um `namespace` global que se funde entre arquivos:

  ```ts
  namespace TeleVaultUI {
    export class DomHelper { /* membros tipados */ }
  }
  ```

- Remover o wrapper `(function (global) { ... })(window)` e as linhas `UI.X = X`
  (o `export` do namespace cuida disso). O `var TeleVaultUI` emitido já vira `window.TeleVaultUI`.
- `app.ts` continua consumindo `TeleVaultUI.DomHelper`, etc.
- `document.getElementById(...)` retorna `HTMLElement | null`: trate o `null`
  ou use `as HTMLElement` só quando o elemento é garantido no `index.html`.

## Empacotamento (electron-builder)

- Fontes `.ts`/`.d.ts` **não são empacotadas**: o app roda dos `.js` emitidos
  (electron-builder `files`: `main.js`, `preload.js`, `src/**/*.js`, `renderer/**/*`
  com `!renderer/**/*.ts`). Mantém o asar menor e evita divergência entre fonte e runtime.
- `build/afterPack.js` é emitido por `npm run compile` e usado apenas em tempo de build
  (hook `afterPack`), não entra no pacote.

## Verificação

```
npx tsc -p tsconfig.json --noEmit           # main-process (main/preload/src/build)
npx tsc -p tsconfig.renderer.json --noEmit  # renderer
```

O alvo é **zero erros**. `npm test` deve continuar passando.
