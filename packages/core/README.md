# TeleVault Core (Rust)

Subsistema Rust do TeleVault em migração incremental. O contrato de produto não muda até que a paridade com o backend TypeScript atual seja comprovada.

## Estrutura

- `crates/core`: domínio multiplataforma, lifecycle Tokio e primitivas criptográficas.
- `crates/node`: bridge N-API para Node/Electron.
- Sidecars Windows existentes (CFAPI, Shell Extension e Safe Open) permanecem isolados.

## Estado da migração

Fundação implementada:
- `CoreRuntime`: lifecycle start/stop, erros tipados e eventos ordenados.
- Crypto: scrypt, key-check, wrap/unwrap de file key, encrypt/decrypt de blocos AES-256-GCM e índice TVLT1 com HKDF-SHA256 + Zstandard TVLZ1.
- Exportação/importação TVKEY1 nos modos direto e protegido por senha, incluindo validação de keyCheck e sanitização de metadados.
- Índice preserva leitura de JSON legado sem compressão e limita a saída Zstandard descompactada a 64 MiB.
- Interoperabilidade bidirecional validada entre Rust e TypeScript para blocos, índices TVLT1/TVLZ1 e TVKEY1.
- Testes Rust consomem diretamente `shared/interop-fixture.json`, a mesma fonte de vetores usada no fluxo Android.
- Bridge N-API expõe primitivas criptográficas e lifecycle por contratos Buffer/JSON; operações com scrypt, índices e TVKEY1 são assíncronas.
- Shadow mode opcional de índices (`TELEVAULT_RUST_CORE_INDEX_SHADOW=1`) compara Rust ↔ TypeScript sem alterar o payload retornado nem interromper operações; permanece desligado por padrão até validação do binário N-API real em Windows/MSVC.
- Loader TypeScript valida plataforma, caminho e ABI; smoke nativo cobre criptografia, export/import e lifecycle.
- Build Windows x64 MSVC estagia o módulo em `apps/desktop/vendor/televault-node`, incluído nos recursos externos do Electron.
- Nenhuma capacidade de produção foi redirecionada do TypeScript.

## Como validar

```bash
cargo fmt --all -- --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
npm run rust:interop:index
npm run rust:interop:key
npm run rust:build:native
npm run compile
npm run rust:test:native
npm run check
```

O build e o smoke do binário N-API são gates do CI Windows/MSVC. No ambiente local Windows GNU, a checagem da bridge depende da presença de `libnode.dll`; a compilação/execução real do módulo é feita no runner MSVC.

Plano, fronteiras e gates: `docs/architecture/rust-core-foundation.md`.
