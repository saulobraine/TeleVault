# Rust Core - fundação e fronteiras

## Objetivo

Introduzir um núcleo Rust multiplataforma sem alterar o comportamento atual do TeleVault. Electron/TypeScript continua sendo a aplicação de produção; cada capacidade só muda de backend após paridade comprovada.

## Workspace

- `crates/core`: domínio independente de plataforma, erros, eventos, lifecycle Tokio e primitivas criptográficas.
- `crates/node`: adaptador N-API para Node/Electron.
- Sidecars `televault-cfapi`, `televault-shellext` e `televault-safe-open` permanecem isolados.

## Etapas concluídas

### 1. Fundação e lifecycle

- Estado inicial Stopped.
- Start duplicado rejeitado sem alterar estado.
- Stop inválido rejeitado.
- Eventos Started/Stopped com sequência monotônica crescente.
- Testes concorrentes para duas chamadas start.

### 2. Crypto parity - primitivas iniciais

Implementado em `crates/core/src/crypto.rs`:
- Derivação de master key via scrypt com limites iguais aos validadores TypeScript.
- Criação e verificação de key-check AES-256-GCM.
- Wrap/unwrap de file key com AAD `televault:fk:<fileId>`.
- Encrypt/decrypt de bloco no formato `IV || ciphertext || tag`, com AAD contendo fileId, partIndex, blockIndex e plainLen.
- Nonces gerados pelo CSPRNG do sistema operacional.

Os testes usam `shared/interop-fixture.json` diretamente e cobrem derivação, key-check, unwrap, decrypt de bloco, AAD, adulteração, parâmetros inválidos e round-trip Rust.

### 3. Índice criptografado TVLT1

Implementado em `crates/core/src/index_crypto.rs`:
- HKDF-SHA256 com salt de 32 bytes e info `televault:index:v1`.
- Formato externo `TVLT1 || salt || iv || ciphertext || tag`, autenticando `TVLT1 || salt` como AAD.
- Compressão Zstandard nível 5 com cabeçalho `TVLZ1 || version(1)`, somente quando o resultado reduz o tamanho.
- Leitura de payloads legados com JSON cru e leitura/escrita do formato compactado.
- Teto de 64 MiB na saída descompactada, com leitura limitada.
- `npm run rust:interop:index` valida interoperabilidade bidirecional Rust ↔ TypeScript nos caminhos compactado e não compactado.

### 4. Exportação/importação TVKEY1

Implementado em `crates/core/src/key_export.rs`:
- Exportação direta contendo masterKey em Base64 e metadados sanitizados.
- Exportação protegida por senha: scrypt com parâmetros padrão, AES-256-GCM e AAD `televault:keyexport:v1`.
- Importação dos dois formatos, validação de limite de 1 MiB, versões, parâmetros scrypt, tamanhos IV/tag e integridade GCM.
- Validação da masterKey contra o keyCheck do vault antes de devolver a chave.
- Limpeza explícita dos buffers de chave de transporte e plaintext nos caminhos implementados.
- `npm run rust:interop:key` valida importação/exportação bidirecional Rust ↔ TypeScript nos formatos direto e protegido.

### 5. Bridge N-API (primeira integração)

Implementada em `crates/node` e `apps/desktop/src/native/rust-core.ts`:
- Exposição de scrypt, geração de file key, keyCheck, wrap/unwrap, encrypt/decrypt de bloco, TVLT1 e TVKEY1.
- Dados binários trafegam como Node Buffer; envelopes e metadados estruturados usam JSON validado.
- Scrypt, processamento de índices e TVKEY1 são funções N-API assíncronas para não bloquear o event loop com trabalho pesado.
- Loader valida plataforma/arquitetura, caminho de desenvolvimento/recursos empacotados e ABI obrigatória; ausência ou incompatibilidade falha explicitamente.
- `npm run rust:build:native` compila e estagia o módulo Windows x64 MSVC; `npm run rust:test:native` executa smoke real das APIs e do lifecycle.
- Os builds Windows `pack` e `dist` constroem o módulo antes do Electron Builder; o módulo é incluído em `extraResources/vendor`.
- CI compila o loader TypeScript, constrói o módulo e executa o smoke antes dos gates restantes.

## Limites e não objetivos desta etapa

- Nenhum caminho de produção foi redirecionado do TypeScript.
- Nenhum dado persistido foi reescrito pelo Rust em produção.
- O loader está disponível, mas nenhum consumidor de produção chama as APIs Rust ainda.
- Não alterar MTProto nem substituir GramJS.
- Não substituir Electron por Tauri.

## Próximas etapas

6. Storage/index: leitura compatível, escrita atrás de feature flag e rollback.
7. Sync/transfer: filas, checkpoints, retries e cancelamento com testes crash/restart.
8. Adaptador GramJS: Rust orquestra; GramJS continua responsável pelo MTProto.
9. Integração Windows e paridade de comportamento.
10. Cutover por capacidade, nunca por reescrita simultânea.

Cada etapa exige testes de regressão, comparação com o backend TypeScript e gate explícito antes de remover a implementação anterior.
