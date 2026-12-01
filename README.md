# TeleVault

**Versão:** `1.0.0`  
**Descrição:** Unidade de disco ilimitada e criptografada via Telegram no Windows, com identidade 100% whitelabel centralizada em `src/brand.js`.

---

## Visão Geral

O **TeleVault** monta um canal privado do Telegram como uma unidade de rede/disco local no Windows, cifrando todos os dados e metadados do lado do cliente antes do envio.

### Arquitetura e Segurança

- **Whitelabel centralizado (`src/brand.js`):** Nome do aplicativo, slug, `appId`, marcadores de canal, nomes de arquivos de índice, rótulo de volume e prefixos de variáveis de ambiente (`TELEVAULT_*`) definidos em um único módulo.
- **Criptografia de Arquivos (`src/crypto.js`):**
  - **AES-256-GCM** por bloco alinhado a **1 MiB** (`1.048.576 B` cifrados = `1.048.548 B` plaintext + `12 B` IV + `16 B` tag), compatível com `upload.GetFile` do MTProto e leitura aleatória (*range requests*).
  - Cada arquivo recebe uma `fileKey` aleatória de 256 bits, embrulhada (*envelope encryption*) com a `masterKey` e autenticada com AAD (`televault:fk:<fileId>`).
- **Derivação de Chave (`scrypt`):**
  - Parâmetros padrão: `N = 32768`, `r = 8`, `p = 1`, salt aleatório de 32 bytes e validação estrita via `assertScryptParams`.
  - A `masterKey` permanece apenas em RAM (ou protegida via DPAPI / `safeStorage` do Windows quando o usuário opta por lembrar).
- **Índice Cifrado (`TVLT1`):**
  - O índice remoto (`televault-index.bin`) é cifrado com `AES-256-GCM` usando chave derivada via HKDF-SHA256 (`televault:index:v1`) e salt por backup.
- **Exportação e Importação de Chave (`TVKEY1`):**
  - Suporta exportação direta ou protegida por senha de transporte (`scrypt` + `AES-256-GCM` com AAD `televault:keyexport:v1`).
  - No modo cifrado, tanto a `masterKey` quanto os metadados do cofre (`vault`) ficam protegidos dentro do payload cifrado.
- **Montagem no Windows (`rclone` WebDAV + WinFsp):**
  - Servidor WebDAV loopback em `127.0.0.1` (`src/webdav.js`) autenticado por token efêmero por sessão.
  - Montagem via `vendor/rclone.exe` + `vendor/winfsp.msi` (`src/mount.js`), com suporte a cache de prévias (`src/previas.js`), miniaturas (`src/miniaturas.js`), canais por pasta (`src/pastas.js`) e sincronização multi-dispositivo (`src/sync.js`).
- **Hardening de Empacotamento (`Electron Fuses`):**
  - `build/afterPack.js` aplica `@electron/fuses` no executável empacotado (`RunAsNode: false`, `EnableCookieEncryption: true`, `EnableNodeOptionsEnvironmentVariable: false`, `EnableNodeCliInspectArguments: false`, `EnableEmbeddedAsarIntegrityValidation: true`, `OnlyLoadAppFromAsar: true`).

---

## Estrutura de Pastas

```text
teledrive/
├── main.js               # Processo principal Electron, DPAPI/safeStorage, tray e IPC
├── preload.js            # ContextBridge expondo window.api ao renderer (sandboxed)
├── package.json          # Dependências, scripts e configuração do electron-builder
├── src/                  # Núcleo da aplicação
│   ├── brand.js          # Configuração whitelabel
│   ├── crypto.js         # AES-256-GCM, scrypt, envelopes, TVLT1 e TVKEY1
│   ├── engine.js         # Orquestração do cofre, índice, backup e timers
│   ├── index-store.js    # Árvore de arquivos/pastas em memória e JSON local
│   ├── telegram.js       # Cliente MTProto (GramJS), upload/download e canal
│   ├── webdav.js         # Servidor WebDAV loopback com cifragem/decifragem em streaming
│   ├── mount.js          # Montagem da unidade via rclone/WinFsp
│   ├── chave-api.js      # Leitura/validação de credenciais api_id/api_hash
│   ├── pastas.js         # Mapeamento de pastas de topo para canais privados
│   ├── previas.js        # Cache local de blocos iniciais/finais
│   ├── miniaturas.js     # Pré-aquecimento de miniaturas no volume montado
│   └── sync.js           # Importação de mídias de conversas e merge em três vias
├── renderer/             # Interface Electron (HTML, CSS e JS sem Node)
├── build/                # Hooks de build (afterPack.js com Electron Fuses)
├── assets/               # Ícones e recursos visuais
├── vendor/               # Binários empacotados (rclone.exe, winfsp.msi, licença)
├── tests/                # Testes unitários e de integração (node:test)
└── docs/                 # Planos e documentação técnica
```

---

## Scripts

- `npm start`: Inicia o aplicativo Electron em modo de desenvolvimento (`electron .`).
- `npm test`: Executa a suíte de testes (`node --test tests/**/*.test.js`).
- `npm run test:rclone`: Executa a suíte de testes incluindo o smoke test de montagem/leitura com `TELEDRIVE_TEST_RCLONE=vendor/rclone.exe`.
- `npm run check`: Executa verificação de sintaxe (`node --check`) em `main.js`, `preload.js`, `src/*.js`, `renderer/app.js` e `tests/*.js`.
- `npm run pack`: Gera o diretório empacotado sem instalador (`electron-builder --dir`) aplicando `afterPack.js`.
- `npm run dist`: Gera os artefatos de distribuição para Windows x64 (`nsis` e `portable`).
