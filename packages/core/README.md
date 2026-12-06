# TeleDrive Core (Rust)

Este pacote é reservado para o futuro núcleo criptográfico e de armazenamento em Rust, compartilhável via FFI/UniFFI entre:

- **Desktop** (Node.js/Electron via `napi-rs` ou `ffi-napi`)
- **Android** (Kotlin/JVM via JNI/UniFFI)
- **iOS/macOS** (Swift via UniFFI)
- **CLI/Server** (Rust nativo)

## Escopo Planejado

| Módulo | Responsabilidade |
|--------|------------------|
| `crypto` | scrypt, AES-256-GCM, key-wrap, key-check, index encryption |
| `index` | Índice criptografado (TVLT1), serialização, busca, merge |
| `blocks` | Criptografia/descriptografia de blocos 1 MiB, streaming |
| `telegram` | MTProto leve, upload/download de partes, small-file packer |
| `sync` | Sincronização de índice, resolução de conflitos, CRDT |
| `mount` | Abstração VFS (WebDAV loopback, FUSE, WinFsp, rclone) |

## Integração Atual (Interina)

Enquanto o core Rust não existe, as implementações nativas coexistem:

- **Desktop**: `apps/desktop/src/crypto.ts` + `src/index-store.ts` + `src/telegram/*.ts`
- **Android**: `apps/android/app/src/main/java/com/televault/crypto/`

Ambas são validadas contra `shared/interop-fixture.json`.

## Roadmap

1. **Fase 1** — Extrair `crypto` para Rust + bindings Node.js (`napi-rs`)
2. **Fase 2** — Extrair `index` + `blocks` + bindings Android (UniFFI/JNI)
3. **Fase 3** — Extrair `telegram` + `sync` + unificar WebDAV mount
4. **Fase 4** — Publicar `teledrive-core` no crates.io / npm / Maven Central

## Convenções

- `no_std` compatível onde possível (core crypto)
- `serde` + `bincode` para serialização determinística
- Testes de vetor conhecidos (KAT) em `tests/kat/` espelhando `shared/interop-fixture.json`
- Versionamento semântico independente do monorepo