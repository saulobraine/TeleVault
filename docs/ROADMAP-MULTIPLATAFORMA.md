# Roadmap Multiplataforma — TeleVault / TeleDrive

**Direção escolhida:** Pragmática agora (Desktop TS multiplataforma + Android Kotlin) com migração gradual do núcleo para **Rust**.

---

## Fase 1 — Limpeza do repositório + Suporte Linux no Desktop TS
**Objetivo:** limpar a raiz do projeto e fazer o app desktop atual rodar nativamente em **Windows e Linux** a partir da mesma base TypeScript, sem quebrar o build Windows.

1. **Limpeza da raiz:**
   - Remover os 3 arquivos vazios acidentais (`configuração`, `em`, `Escopo`).
   - Remover logs e notas temporárias de sessão (`*.md` de status, `dist-build.log`, `dist-build.exit`).
2. **Abstração de plataforma no Desktop (`src/platform/`):**
   - **Montagem:** separar estratégia `win32` (letra `T:`, WinFsp, `net use`) de `linux` (ponto de montagem em diretório como `~/TeleVault` via `rclone mount` + FUSE3, `fusermount3 -u` no `unmount`).
   - **Binário `rclone`:** resolver `vendor/win32-x64/rclone.exe` no Windows e `vendor/linux-x64/rclone` (ou `rclone` do `PATH`) no Linux.
   - **Segredos (`safeStorage`):** liberar `safeStorage` no Linux (`libsecret`/`kwallet`) sem travar em mensagens exclusivas de DPAPI.
   - **Miniaturas e Auto-start:** tornar `src/thumbnails.ts` um adaptador opcional (PowerShell COM apenas no Windows; no-op/cache no Linux) e adicionar geração de `~/.config/autostart/*.desktop` no Linux.
3. **Empacotamento Linux:**
   - Adicionar alvo `build.linux` (`AppImage`, `deb`) em `package.json` e job Linux no `.github/workflows/ci.yml`.

---

## Fase 2 — Organização em Monorepo + Desbloqueio do Android
**Objetivo:** separar claramente cada alvo e destravar o build/CI do app Android.

1. **Estrutura alvo:**
   - `apps/desktop/` — app Electron (Windows, Linux, futuro macOS).
   - `apps/android/` — app Kotlin + Jetpack Compose (`minSdk 26`, `targetSdk 35`).
   - `shared/` — `interop-fixture.json` e contratos compartilhados (`TVLT1`, `TVKEY1`, blocos 1 MiB).
   - `docs/` — planos técnicos, specs e checklists.
   - `packages/core/` — reservado para o núcleo Rust da Fase 3.
2. **Desbloqueio do Android (`apps/android/`):**
   - Adicionar Gradle Wrapper (`gradlew` / `gradlew.bat`) para build reproduzível.
   - Substituir a dependência inválida `org.drinkless:tdlib:1.8.0` por um artefato TDLib/JNI válido (ou cliente MTProto compatível) e corrigir os erros de compilação em `TDLibTelegramPort.kt`.
   - Conectar `VaultSession` ao `TelegramPort` e evoluir `TeleVaultDocumentsProvider` (SAF) para leitura por Range + escrita.
   - Implementar as 9 telas Compose especificadas em `"Android — Design e Telas"`.

---

## Fase 3 — Migração Gradual para Core Único em Rust
**Objetivo:** eliminar a duplicação TS/Kotlin e remover as dependências frágeis (**GramJS** no desktop e **TDLib JNI C++** no Android).

1. **Crate `televault-core` (`packages/core/`):**
   - Módulo 1: **Cripto + `TVLT1`/`TVKEY1` + `zstd`** (validado contra `shared/interop-fixture.json`).
   - Módulo 2: **IndexStore + merge 3-vias + auditoria Merkle**.
   - Módulo 3: **MTProto nativo (`grammers`)** com gate global adaptativo de upload (`<= 512 KiB`, sem `state.promise.reject`, sem C++ JNI).
   - Módulo 4: **Streaming Range + servidor WebDAV loopback**.
2. **Bindings:**
   - **Desktop:** N-API (`napi-rs`) para o Electron atual (ou migração opcional para Tauri 2).
   - **Android:** UniFFI (`cargo-ndk`) gerando bindings Kotlin consumidos direto pelo `VaultEngine` e `TeleVaultDocumentsProvider`.
   - **Docker/VPS:** mesmo core Rust exposto pelo BFF web.
