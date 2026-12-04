# Plano Técnico — TeleVault / TeleDrive para Android

Documento de engenharia para portar o TeleVault (aplicativo Electron/Windows descrito em
`README.md`, `package.json` e `src/`) para Android, preservando **integralmente** o modelo
criptográfico zero-knowledge, o streaming por Range direto do MTProto, o índice remoto
cifrado (`TVLT1`) e o comportamento de "unidade de disco" hoje montado como `T:` via
WebDAV loopback + rclone/WinFsp.

Este documento é **apenas planejamento**. Não contém código de aplicativo e não altera
nenhum arquivo existente.

---

## 1. Visão geral e objetivos

### 1.1 O que o produto é hoje (comportamento real extraído do código)

O TeleVault transforma um **canal privado do Telegram** em unidade de disco no Windows:

- `src/telegram/**` — cliente MTProto (GramJS `telegram@2.26.22`) responsável por login
  (código SMS, senha 2FA via SRP, QR), criação/descoberta do canal de armazenamento
  (`title = "TeleVault Storage"`, `about` contendo a marca `#televault-v1`), leitura por
  `upload.GetFile` em blocos de 1 MiB (`CHUNK_SIZE = ENC_BLOCK_SIZE`), upload em partes
  de 512 KiB (`UPLOAD_PART_SIZE`) com concorrência adaptativa (`UPLOAD_CONCURRENCY = 2`,
  gate global único para evitar `AUTH_KEY_DUPLICATED`), cache de mensagens (TTL 30 min),
  cache de prévias e pré-aquecimento de miniaturas (`PREWARM_MAX_FILES = 300`, 3 workers).
- `src/crypto/**` — núcleo criptográfico nativo (`node:crypto`), **sem dependências
  externas**: AES-256-GCM por bloco de 1 MiB (`ENC_BLOCK_SIZE = 1_048_576 B`), scrypt
  para a chave mestra (`N=32768, r=8, p=1, salt=32B`), envelope por arquivo
  (`FileKeyEnvelope`), índice cifrado `TVLT1` (`INDEX_MAGIC = "TVLT1"`), export/import
  `TVKEY1` (`VAULT_KEY_FORMAT = "TVKEY1"`).
- `src/index-store/**` — árvore de caminhos (`path → part(s) de mensagem do Telegram`) em
  memória + JSON local (`indice.json`) e base de merge (`indice-base.json`). Nodes com
  `fileId`, `wrappedKey`, `parts[]` (`msgId`, `size`, `encSize`, `chat`, `thumb`, `dono`).
- `src/webdav.ts` — servidor WebDAV loopback `127.0.0.1:48721` com token efêmero
  (`config.webdavToken`) que cifra em streaming no PUT (blocos 1 MiB → parts → upload) e
  serve Range decifrado no GET. Proteção por token Bearer.
- `src/mount.ts` — montagem como letra `T:` via rclone + WinFsp (primário, VFS cache
  full) ou `net use` (fallback nativo, limite de 50 MB/arquivo).
- `src/engine.ts` + `src/engine/**` — fachada que orquestra conexão, cofre, índice, WebDAV,
  montagem, backup do índice no Telegram (mensagem fixada, arquivo `televault-index.bin`),
  timers de sincronização, auditoria e integridade.
- `src/sync.ts` + `src/engine/index-sync-coordinator.ts` + `src/folders.ts` — importação
  de mídias de conversas para `/Telegram/<Conversa>/<Categoria>`, merge em três vias
  (base/local/remoto) e canais privados dedicados por pasta (marca `#televault-folder`).
- `src/previews.ts` — cache local dos primeiros 1 MiB (e último chunk para vídeos/PDF/ZIP),
  limite 1 GiB, arquivo `sha1(key@offset).bin`, LRU 85%.
- `src/thumbnails.ts` — pré-aquecimento de miniaturas de shell do Windows via COM em um
  worker PowerShell **fora de processo** (específico do Windows).
- `src/audit.ts` + `src/engine/audit-service.ts` — cadeia SHA-256 + HMAC-SHA256 e árvore
  de Merkle (`TVAUDIT1`), ring buffer de 2000 eventos, verificação por evento/tudo.
- `src/main/**` — persistência de `masterKey`/segredos com **DPAPI / `safeStorage`**.
- `src/brand.ts` — configuração centralizada de whitelabel: `appName: "TeleVault"`,
  `appId: "com.televault.app"`, `channelTitle: "TeleVault Storage"`,
  `channelMark: "#televault-v1"`, `envPrefix: "TELEVAULT"`,
  `legacyEnvPrefix: "TELEDISCO"`.

### 1.2 Objetivos do app Android

1. **Paridade funcional** com o desktop (itens da seção 4), com o mesmo formato de bloco,
   mesmo índice remoto e mesmos formatos portáveis (`TVLT1`, `TVKEY1`) — arquivos feitos
   no Windows devem ser legíveis no Android e vice-versa, **sem migração de dados**.
2. **Zero-knowledge**: nenhum plaintext, chave mestra ou fileKey em repouso fora do cofre
   local; metadados de arquivos só existem cifrados no Telegram e no índice local cifrado.
3. **"Unidade" no Android** equivalente ao `T:`: um `DocumentsProvider` (Storage Access
   Framework) que aparece no app **Arquivos** e em qualquer seletor de arquivos do sistema.
4. **Streaming e Range sob demanda** direto do MTProto, sem baixar o arquivo inteiro.
5. **Sincronização em background** robusta (WorkManager), respeitando Doze/App Standby.
6. **Auditoria verificável** com a mesma cadeia SHA-256/HMAC-Merkle.

### 1.3 Não-objetivos (nesta versão)

- Montar um filesystem FUSE/daemon com letra de unidade (impossível sem root no Android).
- Reproduzir `rclone`/`WinFsp` (não existem no Android).
- Miniaturas de shell do Windows (substituídas por decode próprio/MediaStore — seção 4).

---

## 2. Arquitetura proposta

Camadas isoladas, com a Regra de Dependência apontando para o domínio. O **núcleo
criptográfico e o formato de dados são idênticos ao desktop**, apenas reescritos em Kotlin.

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ CAMADA UI (Jetpack Compose)                                                    │
│  LoginScreen  · VaultScreen  · DriveScreen  · SyncScreen  · TransfersScreen    │
│  AuditScreen · LogsScreen    · SettingsScreen · PreviewScreen                  │
│  (ViewModels + UiState/Flow; QR via ZXing; biometria via BiometricPrompt)      │
└───────────────▲──────────────────────────────────────────────────────────────┘
                │ Intents / Flow<UiState>
┌───────────────┴──────────────────────────────────────────────────────────────┐
│ CAMADA DOMÍNIO (Kotlin puro, sem Android)                                      │
│  Casos de uso: LoginWithQr, LoginWithCode, UnlockVault, ChangeVaultPassword,   │
│  ExportVaultKey, ImportVaultKey, StreamFileRange, PutFile, SyncNow,            │
│  MergeIndices3Way, ImportChatMedia, VerifyIntegrity, VerifyAuditChain          │
│  Modelos: Node, NodePart, VaultMeta, WrappedKey, BlockDescriptor, TransferRow  │
│  Interfaces (portas): VaultCryptoPort, TelegramPort, IndexPort, DrivePort,     │
│                       AuditPort, SecretStorePort, ClockPort                     │
└───────────────▲──────────────────────────────────────────────────────────────┘
                │ implementa portas
┌───────────────┴──────────────────────────────────────────────────────────────┐
│ CAMADA DADOS / REPOSITÓRIOS                                                    │
│  VaultRepository · IndexRepository (Room/SQLCipher) · SyncRepository           │
│  TransferRepository · AuditRepository · SettingsRepository (DataStore)         │
│  SecretStore (Android Keystore + EncryptedSharedPreferences / SQLCipher key)   │
└───────▲───────────────▲───────────────▲──────────────────────────────────────┘
        │               │               │
┌───────┴──────┐ ┌──────┴──────┐ ┌──────┴───────────────────────────────────────┐
│ CRYPTO       │ │ MTPROTO     │ │ STORAGE / "UNIDADE"                           │
│ (port de     │ │ (Transporte)│ │ DriveServer (in-process)                      │
│  crypto.ts)  │ │             │ │  ├─ TVDocumentsProvider (SAF, "T:")           │
│ VaultCrypto  │ │ TelegramGate│ │  ├─ RangeReader (Range → blocos → decrypt)    │
│ MasterKey    │ │ way         │ │  ├─ PutPipeline (stream → 1MiB → parts)       │
│ FileKeyEnvel │ │  ├ TDLib    │ │  ├─ PreviewCache (sha1 key@offset, 1 GiB)     │
│ BlockCipher  │ │  POST/GET   │ │  ├─ ThumbnailProvider (MediaStore/decode)     │
│ IndexPayload │ │  up.GetFile │ │  └─ TempStore (*.part antes do upload)        │
│ TVKEY1       │ │  saveFile   │ │                                               │
│ BlockRangMap │ │  dataChange │ │ WorkManager: SyncWorker, UploadWorker,        │
│              │ │  UpdateLogin │ │              BackupIndexWorker, ReconnectWorker│
└──────────────┘ └─────────────┘ └───────────────────────────────────────────────┘
        │               │               │
        └───────────────┴───────────────┴──► TELEGRAM (canal privado + canais de pasta)
```

### 2.1 Princípios

- **Porta única de transporte.** Todo o app fala com o Telegram via `TelegramPort`
  (`getChunk(msgId, offset, limit)`, `uploadPart`, `sendMedia`, `messagesExist`,
  `scanMedia`, `exportLoginToken`, ...). Isso permite trocar a implementação (TDLib ↔
  MTProto puro) sem tocar em cripto, índice ou drive.
- **O `DriveServer` interno substitui o WebDAV loopback.** Em vez de HTTP em
  `127.0.0.1`, o `TVDocumentsProvider` chama os mesmos operadores (`readRange`, `putFile`,
  `list`, `get`, `move`, `remove`) diretamente em memória, devolvendo
  `ParcelFileDescriptor` por `createPipe`/`createRelayPipe`.
- **Cripto é comportamento, não plataforma.** Reproduzir byte a byte o AAD, os tamanhos de
  bloco e o layout `TVLT1`/`TVKEY1` é requisito de interoperabilidade — não otimizar.
- **Nada de segredo persistido em claro.** `masterKey`, fileKeys e `StringSession` ficam em
  memória; se "lembrar", são embrulhados pelo Android Keystore (substitui DPAPI/`safeStorage`).

---

## 3. Stack recomendada e justificativa

| Área | Escolha | Por quê |
| :--- | :--- | :--- |
| Linguagem | **Kotlin 2.x** | Coroutines, Flow, null-safety; alinhado a Compose. |
| UI | **Jetpack Compose + Material 3** | Substitui `renderer/` HTML; telas de cofre/drive/sync/logs. |
| Navegação | **Navigation-Compose** | Fluxos login→unlock→drive. |
| Concorrência | **Coroutines + Flow**, `Dispatchers.Default`/`IO` | Equivalente aos streams/`Promise` do Node; backpressure com canais. |
| Persistência local | **Room sobre SQLCipher** (`net.zetetic:sqlcipher-android`) | Índice/partes consultáveis; banco inteiro cifrado; a chave do SQLCipher vive no Keystore. |
| Cache de prévias | **Arquivos em `filesDir/previas`** (espelha `previews.ts`) | Primeiro/último chunk; LRU 1 GiB; sem necessidade de SQL. |
| KV de configuração | **Jetpack DataStore (Proto/Preferences)** | Substitui `config` do Electron. |
| Segredos | **Android Keystore** (+ `EncryptedSharedPreferences` ou wrap da chave SQLCipher) | Substitui DPAPI/`safeStorage`. Suporte a StrongBox quando disponível. |
| Injeção de dependência | **Hilt** | ViewModels, repositórios, workers (`HiltWorker`). |
| MTProto | **TDLib (tdlib/td) via bindings Kotlin/JNI** — recomendado (ver 3.1) | Cobre auth-key, DC migration, `FILE_REFERENCE`, `FLOOD_WAIT`, QR e updates. |
| Alternativa MTProto | **Library MTProto pura em Kotlin** (TL gerado do schema oficial) | Mantida como porta (`TelegramPort`); escolher na Fase 0 se APK/zero-KB importar mais que risco. |
| Cripto | **JCA/JCE do Android (AES-GCM, HmacSHA256, PBKDF2/HKDF)** + **scrypt** via Conscrypt/BouncyCastle | `node:crypto` → JCA. AES-GCM e HMAC são nativos; scrypt precisa de BouncyCastle/Conscrypt (ou `tink` para AEAD). **Não** usar `Cipher` com GCM em hardware se o modo não suportar AAD (suporta). |
| Reserva de crypto | **Google Tink (Android)** opcional | Para AEAD/HKDF auditadas; mas o layout precisa casar 1:1, então preferir JCA direto. |
| QR | **ZXing (`journeyapps:zxing-android-embedded`)** ou `camera` + `mlkit` | Render/captura do `tg://login?token=...`. |
| Agenda de fundo | **WorkManager** | Substitui `setInterval`/timers; sobrevive a Doze (com ressalvas, seção 8). |
| Tarefas longas | **Foreground Service** (`dataSync`) | Uploads/downloads grandes e reconciliação; notificação persistente. |
| "Unidade" | **`DocumentsProvider` (SAF)** | Equivale ao disco `T:`; aparece no app Arquivos e seletores. |
| Mídia | **MediaStore** (leitura) | Importação de fotos/vídeos/áudio do dispositivo para o cofre. |
| Logs | **Timber / logcat + arquivo rotativo** | Substitui `logLines` (ring de 300 no desktop). |
| Testes | **JUnit + Robolectric + `org.jetbrains.kotlinx:kotlinx-coroutines-test`** | Reproduzir `tests/**` (vetores de cripto, merge, etc.). |
| Build | **Gradle KTS + version catalog**; ABI splits por arquitetura | Reduz APK se TDLib nativo entrar. |

### 3.1 TDLib vs MTProto puro (comparação e recomendação)

| Critério | TDLib | MTProto puro em Kotlin |
| :--- | :--- | :--- |
| Esforço inicial | Baixo (JNI pronto) | Alto (auth key, DH, TL, updates) |
| Robustez de DC/`FILE_REFERENCE`/`FLOOD_WAIT` | Alta (batalha-testado) | Precisa implementar (o desktop já faz parte disso) |
| QR login | `requestQrCodeAuthentication` + `authorizationStateWaitOtherDeviceConfirmation` (link `tg://login?token=...`) | Replica exatamente `auth.ExportLoginToken`/`ImportLoginToken` (telegram.ts) |
| Acesso a Range `upload.GetFile` | `downloadFile(offset, limit)` grava fatia em disco; depois ler | Acesso direto a bytes, como `_getChunk` |
| Zero-knowledge / pegada local | Mantém SQLite próprio; desligar com `use_message_database=false`, `use_chat_info_database=false`, `database_encryption_key` | Nenhuma base adicional — igual ao desktop |
| Tamanho do app | +~40–100 MB (libs nativas por ABI) | Pequeno |
| 2FA SRP | Tratado por TDLib | Reimplementar `computeCheck` (ou lib SRP) |

**Recomendação:** adotar **TDLib** como implementação inicial de `TelegramPort`, pelo risco
elevado de reimplementar MTProto com fidelidade (migração de DC, refresh de file reference,
flood, updates de QR). Mitigar o ponto de zero-knowledge configurando TDLib para **não
persistir metadados úteis** (`use_message_database=false`, `use_chat_info_database=false`,
`use_file_database=false` com cache gerenciado por nós) e guardando o RESTRICTED/
`database_encryption_key` no Keystore. Manter `TelegramPort` fino o suficiente para uma
segunda implementação **MTProto pura** caso APK ou política de privacidade exijam.

---

## 4. Mapa de funcionalidades desktop → Android

Cada linha referencia o artefato real do desktop e o componente Android correspondente.

| # | Funcionalidade (arquivo desktop) | Android — componente/classe | Observação/permissão |
| :-- | :--- | :--- | :--- |
| 4.1 | Credenciais `api_id`/`api_hash` (`brand.ts` env `TELEVAULT_API_ID/HASH`) | `SettingsRepository` + `ApiCredentialsStore` (validação `^\d+$` / `^[a-f0-9]{32}$`) guardado em `EncryptedSharedPreferences` | — |
| 4.2 | Login por código SMS (`sendCode`/`signIn`) | `LoginViewModel` → `TelegramPort.sendCode/signIn` (`authorizationStateWaitCode`) | `INTERNET` |
| 4.3 | Login 2FA SRP (`checkPassword` → `computeCheck` + `auth.CheckPassword`) | `TwoFactorScreen` → TDLib `checkPassword` (ou lib SRP se MTProto puro) | — |
| 4.4 | Login por QR (`qrLogin`, `ExportLoginToken`, `LoginTokenMigrateTo`) | `QrLoginScreen` + ZXing; TDLib `requestQrCodeAuthentication` | `CAMERA` (opcional; exibir QR do Telegram Web não exige câmera) |
| 4.5 | Sessão `StringSession` persistida (`config.session`, DPAPI) | `SecretStore` (Keystore) — TDLib persiste sessão própria cifrada | — |
| 4.6 | Canal de armazenamento (`ensureChannel`: title `TeleVault Storage`, marca `#televault-v1`) | `TelegramPort.ensureChannel` (mesma lógica descoberta/criação) | ids da API do seed `telegram-api` |
| 4.7 | Chave mestra scrypt `N=32768,r=8,p=1,salt=32B` (`MasterKeyManager`) | `MasterKey` em `crypto/` (scrypt via BouncyCastle/Conscrypt) | CPU/mem; rodar em `Dispatchers.Default` |
| 4.8 | `keyCheck` AES-256-GCM (`televault:keycheck:v1`) | `MasterKey.verify` | — |
| 4.9 | Envelope por arquivo, AAD `televault:fk:<fileId>` (`FileKeyEnvelope`) | `FileKeyEnvelope.wrap/unwrap` | — |
| 4.10 | Bloco AES-256-GCM 1 MiB, AAD `len|fileId|partIndex|blockIndex|plainLen` (`BlockCipher`) | `BlockCipher.encrypt/decrypt` | idêntico byte a byte |
| 4.11 | Mapeamento Range→blocos (`BlockRangeMapper`) | `BlockRangeMapper.mapPlainRange/plainToEncryptedOffset/encryptedSizeForPlain` | usado pelo RangeReader |
| 4.12 | Encryptor de streaming (`BlockChunkEncryptor`/`ChunkEncryptor`) | `BlockChunkEncryptor` (Kotlin, `Flow`/`OutputStream`) | usado no PUT/import |
| 4.13 | Índice cifrado `TVLT1` HKDF-SHA256 (`IndexPayloadCipher`) | `IndexPayloadCipher` | intercambiável com Windows |
| 4.14 | Índice local `indice.json` + base `indice-base.json` (`index-store/**`) | `IndexRepository` (Room) + linha/arquivo base serializado | merge em 3 vias usa o mesmo JSON |
| 4.15 | Export/Import `TVKEY1` com senha opcional (`VaultKeyExporter`) | `VaultKeyExporter` + `ActivityResultContracts.CreateDocument/OpenDocument` | arquivo `.tvkey.json` via SAF |
| 4.16 | Cofre: configurar/desbloquear/bloquear/trocar senha/`vaultEpoch` (`vault-manager.ts`) | `VaultRepository` + `VaultViewModel`; `vaultEpoch` como `AtomicLong` | biometria: `USE_BIOMETRIC` |
| 4.17 | WebDAV loopback `127.0.0.1:48721` com token (`webdav.ts`) | **substituído** por `DriveServer` in-process (sem HTTP/token) | — |
| 4.18 | Montagem `T:` via rclone/WinFsp (`mount.ts`) | **substituído** por `TVDocumentsProvider` (SAF) registrado no Manifest | sem permissão de armazenamento |
| 4.19 | `upload.GetFile` por Range (`_getChunk`, `readRange`) | `TelegramPort.getChunk` + `RangeReader` (`upload.GetFile` ou TDLib `downloadFile`) | `INTERNET`, `ACCESS_NETWORK_STATE` |
| 4.20 | Upload em partes 512 KiB / concorrência adaptativa 2 / `SaveBigFilePart` (`upload.ts`) | `PutPipeline` + `TelegramPort.uploadPart`, `sendMedia` | Foreground Service |
| 4.21 | `PART_SIZE_BLOCKS=1800` (parte de mensagem < 2 GB) | `PartSizer` (mesma constante `1_887_436_800 B`) | limite do Telegram |
| 4.22 | Backup do índice: `televault-index.bin` cifrado + fixado + caption `kdf:` (`backupIndex`) | `BackupIndexWorker` + `TelegramPort.backupIndex` | WorkManager |
| 4.23 | Cache de prévias 1º/último chunk, LRU 1 GiB (`previews.ts`) | `PreviewCache` em `filesDir/previas` | — |
| 4.24 | Miniaturas de shell Windows (`thumbnails.ts`, COM/PowerShell) | **substituído** por `ThumbnailProvider`: (a) decode dos bytes já decifrados; (b) `MediaStore.Images.Thumbnails`; (c) `DocumentsProvider.openDocumentThumbnail` | sem permissão se usar bytes do cofre |
| 4.25 | Pastas→canais privados (`folders.ts`: criar/renomear/encaminhar/detectar/importar/verificar apagados/reativar) | `FolderChannelManager` (mesmos hooks em `DriveServer`) | marca `#televault-folder` |
| 4.26 | Sync de conversas para `/Telegram/<Conversa>/<Categoria>` (`sync.ts`) | `ChatMediaImporter` | categorias idênticas (Fotos/Vídeos/...) |
| 4.27 | Merge em 3 vias base/local/remoto (`mergeIndices`) | `IndexMerger` (Kotlin, port direto) | garantir diff estável p/ testes |
| 4.28 | Listar mídias faltantes (`listMissingMedia`) | `SyncViewModel.listMissing` | — |
| 4.29 | Detecção de mudanças entre dispositivos (`fetchChanges`) | `ReconnectWorker`/`SyncWorker` | WorkManager |
| 4.30 | Histórico de transferências (ring 200, `_transferHistory`) | `TransferRepository` (Room) + `TransfersScreen` | — |
| 4.31 | Auditoria cadeia SHA-256 + HMAC + Merkle (`audit.ts`, `audit-service.ts`) | `AuditLog` (Kotlin, mesmo `TVAUDIT1`/canonicalPayload) | `KEY_DERIVATION`/`MTPROTO`/`MERKLE` etc. |
| 4.32 | Verificação de integridade local/remota (`integrity-checker.ts`) | `IntegrityChecker` | valida `encSize == encryptedSizeForPlain(size)` |
| 4.33 | Logs em tempo real (`logLines` ring 300) | `LogRepository` + `LogsScreen` (Timber) | — |
| 4.34 | Opções: cache size, transferências simultâneas, miniaturas, auto-sync (`options-manager.ts`) | `SettingsScreen` + DataStore | — |
| 4.35 | Timers: busca 60 s, sync auto 15 min, ciclo pastas 2 min (`_iniciarTimers`) | `PeriodicWorkRequest` (mín. 15 min) + ciclo sob demanda | Doze — seção 8 |
| 4.36 | `logout`/`shutdown` (limpa chaves, apaga índice local) | `LogoutUseCase` | — |
| 4.37 | Rede lenta/flood/retry (`_handleChunkError`, backoff adaptativo) | Tratado pelo TDLib **ou** `RetryPolicy` em `TelegramPort` | — |
| 4.38 | `FAKE_TOTAL_BYTES = 1 PB` (cota "infinita") | `DocumentsProvider.queryRoots`/`getDocumentMetadata` retorna cota estimada do índice | Android não exibe quota de forma confiável |

---

## 5. Permissões Android e política de privacidade/segurança

### 5.1 Permissões no `AndroidManifest.xml`

| Permissão | Motivo | Obrigatória |
| :--- | :--- | :--- |
| `INTERNET` | MTProto para o Telegram. | Sim |
| `ACCESS_NETWORK_STATE` | WorkManager/constraints e detecção de offline. | Sim |
| `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_DATA_SYNC` | Uploads/downloads grandes em primeiro plano. | Sim |
| `POST_NOTIFICATIONS` (API 33+) | Progresso do Foreground Service. | Recomendada |
| `WAKE_LOCK` | Manter CPU durante transferência em tela apagada. | Sim |
| `USE_BIOMETRIC` | Bloquear/desbloquear o cofre por biometria. | Opcional |
| `RECEIVE_BOOT_COMPLETED` | Reagendar WorkManager após reboot. | Opcional |
| `CAMERA` | Somente se ler QR de outro dispositivo. | Opcional |
| `READ_MEDIA_IMAGES` / `READ_MEDIA_VIDEO` / `READ_MEDIA_AUDIO` (33+) e `READ_MEDIA_VISUAL_USER_SELECTED` (34+) | Importar mídias do dispositivo para o cofre. | Opcional |

**Não solicitamos** `MANAGE_EXTERNAL_STORAGE` nem `READ/WRITE_EXTERNAL_STORAGE`: o
`DocumentsProvider` (SAF) funciona sem elas e mantém o app compatível com a política do
Google Play.

### 5.2 Princípios de segurança (política de privacidade)

1. **Zero-knowledge.** Nenhum conteúdo, nome de arquivo ou metadado é enviado em claro. O
   Telegram guarda apenas blocos opacos autenticados.
2. **Chaves em memória volátil.** `masterKey` e `fileKey` são `ByteArray` limpos (`fill(0)`)
   ao bloquear. Se "lembrar a chave", ela é cifrada pelo **Android Keystore**.
3. **Sem coleta de telemetria externa.** Auditoria/logs são locais; export é ação explícita.
4. **Biometria opcional** apenas como *gate* local; nunca substitui a senha mestra do cofre.
5. **Backup do Android desativado** para dados sensíveis: `android:allowBackup="false"` e
   `android:dataExtractionRules` excluindo `filesDir/` (cofre/índice/bancos).
6. **`FLAG_SECURE`** nas telas de login/senha para evitar screenshots/recents.
7. **Secrets não logáveis**: `LogRepository` redige `masterKey`, fileKeys, tokens e
   `StringSession`.
8. **Publicação Play**: declarar uso de `SAF`/`DocumentsProvider`, `Foreground Service`
   `dataSync`, e a natureza criptográfica do app (categoria pode exigir aviso).

---

## 6. Modelo de dados local (Room / SQLCipher)

O banco fica em `filesDir/db/televault.db` cifrado (SQLCipher), com a chave do banco
embrulhada no Android Keystore. Mapeamento dos conceitos do `index-store/**`:

### 6.1 `vault` (singleton)

| Coluna | Tipo | Descrição |
| :--- | :--- | :--- |
| `id` | INTEGER PK (=1) | — |
| `v` | INTEGER | versão do `vaultMeta` (=1) |
| `salt` | BLOB(32) | salt scrypt |
| `scrypt_n` / `scrypt_r` / `scrypt_p` | INTEGER | 32768 / 8 / 1 |
| `kc_v`,`kc_iv`,`kc_tag`,`kc_ct` | BLOB/INTEGER | `keyCheck` (AES-GCM de `televault:keycheck:v1`) |
| `updated_at` | INTEGER | `updatedAt` |

### 6.2 `node` (árvore de caminhos — espelha `IndexStore.nodes`)

| Coluna | Tipo | Descrição |
| :--- | :--- | :--- |
| `path_key` | TEXT PK | caminho normalizado em minúsculas (`keyOf`) |
| `path` | TEXT | caminho original (case preservado) |
| `parent_key` | TEXT (FK `node.path_key`) | pai |
| `type` | TEXT | `dir` \| `file` |
| `size` | INTEGER | plaintext bytes |
| `mtime` / `ctime` | INTEGER | época ms |
| `file_id` | TEXT NULL | UUID do arquivo (AAD da fileKey) |
| `wk_v`,`wk_iv`,`wk_tag`,`wk_ct` | BLOB NULL | `wrappedKey` (envelope AES-GCM) |
| `rev` | INTEGER | revisão do índice em que foi alterado |

Índice por `parent_key`. Índice único por `path_key`.

### 6.3 `node_part` (espelha `node.parts[]`)

| Coluna | Tipo | Descrição |
| :--- | :--- | :--- |
| `id` | INTEGER PK AUTOINCREMENT | — |
| `node_key` | TEXT (FK) | dono |
| `part_index` | INTEGER | ordem (0..n) |
| `msg_id` | INTEGER | mensagem no Telegram |
| `chat_type` | TEXT NULL | `channel`\|`chat`\|`self` (NULL = canal principal `tdc`) |
| `chat_id` / `chat_hash` | TEXT NULL | ref do canal de pasta |
| `size` | INTEGER | plaintext da parte |
| `enc_size` | INTEGER | `encryptedSizeForPlain(size)` |
| `thumb` | TEXT NULL | `thumbSize` da foto |
| `dono` | INTEGER NULL | bool (parte criada por nós) |

### 6.4 `folder_channel` (espelha `index.meta.pastas`)

`key` TEXT PK, `path`, `title`, `channel_id`, `channel_hash`, `last_id`, `off` INTEGER,
`apagado` INTEGER, `at` INTEGER.

### 6.5 `sync_chat` (espelha `index.meta.sync.chats`)

`key` TEXT PK, `title`, `kind`, `ref_type`, `ref_id`, `ref_hash`, `on` INTEGER,
`last_id`, `at`.

### 6.6 `transfer`

`id` TEXT PK, `direction` (`upload`/`download`), `type` (`enviando`/`baixando`/`concluído`),
`name`, `path`, `done`, `total`, `started`, `finished_at`, `paused`.

### 6.7 `audit_event` (espelha `audit.ts`)

`id` INTEGER PK, `ts`, `level` (`OK/INFO/WARN/ERR`), `category`
(`CRYPTO/MTPROTO/MERKLE/KEY_DERIVATION/WIN_FSP` → adicionar `ANDROID` se necessário),
`message`, `algo`, `cipher`, `chunk_id`, `chunk_size`, `sha256`, `nonce`, `mac`, `channel`,
`event_hash`, `prev_hash`, `hmac`.

### 6.8 `preview_cache` (metadados; arquivos ficam em `filesDir/previas`)

`cache_key` TEXT, `offset` INTEGER, `file_name` TEXT (sha1), `size`, `last_used_at`; PK
composta (`cache_key`,`offset`). LRU 1 GiB com teto de 85% (igual `previews.ts`).

### 6.9 `settings` (DataStore, não Room)

`cache_size_gb`, `transfers_simultaneas`, `miniaturas`, `sync_auto`, `pastas_canais`,
`last_backup_msg_id`, `letter` (rótulo exibido), `webdav_token` (não mais necessário, mas
preservar para compatibilidade de config), `device_model`.

### 6.10 Chaves de segurança

- `db_key`: 32 bytes gerados no Keystore (SQLCipher).
- `remembered_master_key`: `masterKey` embrulhada por chave do Keystore (equivalente ao
  DPAPI/`safeStorage`), invalidada no `clearKeys`/logout.

---

## 7. Fluxos-chave passo a passo

### 7.1 Login por QR

1. Usuário toca **Entrar com QR**. `LoginViewModel` cria `TelegramPort` e conecta.
2. Chamar `requestQrCodeAuthentication` (TDLib) — ou, na porta MTProto pura, replicar
   `auth.ExportLoginToken` (`telegram.ts#_exportLoginToken`).
3. Receber o link `tg://login?token=<base64url>` e `expires`; renderizar em QR (ZXing).
4. Loop de espera (TDLib: `authorizationStateWaitOtherDeviceConfirmation`; pura:
   `UpdateLoginToken` + reeexportar):
   - `LoginTokenMigrateTo` → trocar DC e `ImportLoginToken`.
   - `LoginTokenSuccess` → concluir.
   - Estouro do token → reexportar e re-renderizar o QR.
5. Se surgir `SESSION_PASSWORD_NEEDED` / `authorizationStateWaitPassword` → ir para 2FA.
6. 2FA: obter `account.GetPassword` e enviar `auth.CheckPassword` (SRP). TDLib faz via
   `checkPassword(password)`.
7. Sucesso → `me()`; `ensureChannel` (descobrir/criar canal `TeleVault Storage` com marca
   `#televault-v1`); persistir sessão no `SecretStore`; carregar índice (7.3); agendar sync.
8. Cancelamento: botão interrompe o loop (equivalente a `cancelQr`).

### 7.2 Desbloqueio do cofre

1. `VaultViewModel` mostra estado (`sem-cofre`/`bloqueado`/`desbloqueado`), igual a
   `VaultManager.status()`.
2. **Configurar (sem-cofre):** gerar salt 32 B; `scrypt(password, salt, {N:32768,r:8,p:1})`
   em `Dispatchers.Default` (pode levar 1–3 s no aparelho); criar `keyCheck`; gravar
   `vault` local e no `index.meta.vault`; disparar backup do índice.
3. **Desbloquear:** derivar `candidate`; verificar `keyCheck`; em erro → "Senha mestra
   incorreta". Ao desbloquear, incrementar `vaultEpoch` só no *lock* (português do desktop:
   `clearKeys` incrementa `vaultEpoch`).
4. **Desbloqueio de índice remoto bloqueado:** se o índice do Telegram estiver cifrado e não
   houver chave, derivar `candidate` a partir do `kdf` da caption (`salt`+`scryptParams`),
   `decryptIndexPayload`, validar `meta.vault.keyCheck`, restaurar índice. (Igual
   `_unlockRemoteLocked`.)
5. **Trocar senha:** derivar `oldKey`, validar, gerar novo salt/params, **re-embrulhar todas
   as `wrappedKey`** com a nova chave, trocar `vaultMeta`, `saveNow`, backup. Rollback em
   falha (espelha `_commitRekey`). Bloquear se houver transferência ativa.
6. **Exportar/Importar `TVKEY1`:** `ActivityResultContracts.CreateDocument`/`OpenDocument`;
   export opcionalmente cifrado por senha de transporte (AAD `televault:keyexport:v1`);
   import valida `format == "TVKEY1"` e, se houver `keyCheck`, confere a chave. Limite 1 MiB.
7. **Bloquear:** limpar chaves (`fill(0)`), remover `remembered`, fechar streams do
   `DocumentsProvider` abertos, incrementar `vaultEpoch` (invalida leituras em andamento →
   `ELOCKED`/423).

### 7.3 Montar a "unidade" (equivalente ao `T:`)

No Android não existe "montar". A unidade é o `DocumentsProvider` habilitado:

1. App conectado (7.1) **e** cofre desbloqueado (7.2) ⇒ `DriveServer` público internamente.
2. `TVDocumentsProvider` já está registrado no Manifest
   (`android:authorities="com.televault.app.documents"`). No app **Arquivos**, aparece o
   root "TeleVault".
3. `queryRoots()` devolve o root com `FLAG_SUPPORTS_CREATE`, `FLAG_SUPPORTS_DELETE`,
   `FLAG_SUPPORTS_RENAME`; cota estimada a partir de `stats()` do índice (substituto do
   `FAKE_TOTAL_BYTES`).
4. `queryChildDocuments(path)`/`queryDocument(path)` mapeiam `IndexRepository.list/get`
   para `MatrixCursor` (nome, mime, tamanho, mtime, `documentId = path`).
5. Se cofre bloqueado, o provider retorna lista vazia/erro e o `DriveScreen` pede desbloqueio
   (no desktop, o WebDAV responde 423 "Cofre bloqueado").
6. Criar pasta em Arquivos → `createDocument` com MIME dir → `IndexRepository.mkdirp` +
   hooks de canal de pasta (`onFolderCreated`).
7. Renomear/mover/apagar → `move`/`remove` do `DriveServer` (mesmos `IndexStore.move/remove`
   e limpeza de órfãos `_deleteOrphans`).

### 7.4 Abrir/stream de um arquivo (Range sob demanda)

1. App externo (player, visualizador) chama `DocumentsProvider.openDocument(path, "r")`.
2. Provider cria um `ParcelFileDescriptor` de escrita + um pipe; devolve a ponta de leitura.
3. Thread/corrotina `RangeReader`:
   a. `node = IndexRepository.get(path)`; obter `fileKey = unwrapFileKey(masterKey, node.wrappedKey, node.fileId)`.
   b. Percorrer `node.parts`; para cada parte intersectando o Range, `BlockRangeMapper.mapPlainRange(start,end,totalPlain)`.
   c. Para cada bloco: `encOffset`, `encLength` (último bloco = `rem + 28`); buscar bytes
      via `TelegramPort.getChunk(msgId, encOffset, limit=1 MiB)` (`upload.GetFile` ou
      `downloadFile(offset,limit)`); chamar `BlockCipher.decryptBlock(fileKey, buf, {fileId,partIndex,blockIndex})`.
   d. Aplicar `sliceStart/sliceEnd` e escrever no pipe com backpressure.
   e. Antes de cada bloco, checar `vaultEpoch`/`masterKey`; se mudou → abortar (equivalente a
      "Cofre bloqueado durante leitura").
   f. Em erro de autenticação do bloco, invalidar a entrada de `PreviewCache` e reler uma vez
      (igual `decryptBlockWithRetry`).
4. `openDocumentThumbnail` usa `ThumbnailProvider` (decode do 1º bloco já decifrado ou
   `MediaStore`).
5. `openDocument` no modo `"w"` (escrita): o provider recebe stream, grava em
   `TempStore/<uuid>.<partIndex>.part`, aplica `BlockChunkEncryptor` (1 MiB), e ao finalizar
   faz `TelegramPort.uploadPart` + `sendMedia`, atualizando `node`/`node_part` e apagando
   órfãos. Espelha exatamente o `PUT` do `webdav.ts`.

### 7.5 Sincronizar

1. Gatilhos: manual (botão), `PeriodicWorkRequest` (15 min), "ao conectar", boot.
2. `SyncWorker` (serializado por `Mutex`, como `_serial`):
   a. `fetchChanges`: procurar o índice mais recente no Telegram
      (`_findLatestIndexMessage`, busca por `televault-index.bin`/`.json`); se `locked` →
      marcar e pedir desbloqueio; senão `IndexMerger` 3 vias (`mergeIndices`) → aplicar e
      `writeBase`.
   b. Se `pastasCanais`: `FolderChannelManager.processarPendentes → detectar → importar`
      (e `verificarApagados` no ciclo completo).
   c. `ChatMediaImporter`: para cada `sync_chat.on`, varrer mídias (`scanMedia`), classificar
      (`classifyCategory`), inserir em `/Telegram/<Conversa>/<Categoria>` sem re-upload.
   d. `listMissingMedia` quando pedido.
   e. `backupNow` (se houver mudança): `encryptIndexPayload` → upload `televault-index.bin`
      → fixar mensagem + caption `kdf:` → apagar backup anterior.
3. Progresso reportado via `Flow` para `SyncScreen` (espelha `syncProgress`).
4. Cancelamento/desligamento respeitado antes de cada lote (equivalente a `isStopping`).

---

## 8. Sincronização em background (WorkManager, limites do Android)

### 8.1 Workers

| Worker | Periodicidade | Constraints | Foreground |
| :--- | :--- | :--- | :--- |
| `SyncWorker` | `PeriodicWorkRequest` 15 min (mínimo do Android) | `NetworkType.CONNECTED` | Não (rápido) |
| `ReconnectWorker` | único, backoff exponencial (5 s→30 s; igual `_attemptReconnectStep`) | rede | Não |
| `BackupIndexWorker` | único, `OneTimeWorkRequest` após alteração (debounce ~30 s; `_scheduleBackup`) | rede + cofre desbloqueado | Não |
| `TransferWorker` | único (fila) | rede | **Sim** (`dataSync`) |
| `FolderCycleWorker` | quando `pastasCanais=true`; mínimo 15 min (desktop usa 2 min) | rede | Não |

`enqueueUniqueWork` com `ExistingWorkPolicy.KEEP/REPLACE` evita concorrência (equivalente ao
`syncPromise`/`_serial`).

### 8.2 Limites reais do Android e como contornar

- **Doze / App Standby** suspendem rede e CPU. `PeriodicWorkRequest` de 15 min pode atrasar
  horas. Mitigar: (a) `setExpedited` para trabalho urgente; (b) **Foreground Service** para
  transferências longas; (c) pedir isenção de otimização de bateria na primeira
  configuração; (d) sincronizar "ao abrir o app" e "ao conectar" (eventos que acordam).
- **Mínimo de 15 min** para periódicos (desktop usa 60 s/2 min). Aceitar periodicidade maior;
  expor "Sincronizar agora" e sincronizar no `onStart` da Activity.
- **Boot**: reagendar com `RECEIVE_BOOT_COMPLETED` (WorkManager persiste, mas revalidar).
- **Rede móvel**: oferecer opção "só Wi-Fi" via constraint `UNMETERED`.
- **WorkManager não roda com app forçado a parar** (`force-stop`): documentar na UI.
- **Cofre bloqueado**: workers de sync/backup **não** rodam sem `masterKey`
  (não persistimos a chave, por design). Só o `ReconnectWorker` (rede/sessão) roda bloqueado.
- **Limites do Telegram**: `FLOOD_WAIT`, 2 GB por arquivo, 4000 partes; respeitar backoff e
  limites de paralelismo (desktop: concorrência adaptativa 2 upload, 4 leituras paralelas).

---

## 9. Roadmap em fases

Estimativas em **semanas de um dev experiente em Android**; ajustes conforme Fase 0.

### Fase 0 — Fundação e decisão de transporte (1–2 semanas)

- Esqueleto Gradle KTS + Hilt + Compose + Navigation.
- Portar `crypto/**` → `crypto/` com **vetores de teste** do desktop (`tests/**`).
- Definir `TelegramPort`; protótipo TDLib (login código, `me`, `ensureChannel`,
  `downloadFile(offset,limit)`, `sendFile`).
- **Marco M0:** `crypto` passa nos mesmos vetores; TDLib baixa uma parte cifrada de teste.

### Fase 1 — Cofre e índice local (2–3 semanas)

- `VaultRepository` (scrypt, keyCheck, unlock/lock/change/export/import `TVKEY1`), Keystore.
- Room/SQLCipher (`node`, `node_part`, `vault`), `IndexRepository`, `IndexMerger`.
- `AuditLog` (cadeia+HMAC+Merkle) e `IntegrityChecker`.
- **Marco M1:** importar um `TVKEY1` feito no Windows e ler o índice remoto `TVLT1`.

### Fase 2 — "Unidade" SAF + streaming (3–4 semanas)

- `TVDocumentsProvider` (`queryRoots/Child/Document/openDocument/openDocThumbnail`).
- `DriveServer` + `RangeReader` + `BlockRangeMapper`/`BlockCipher`.
- `PutPipeline` (stream→blocos→parts) com `upload.GetFile`/`sendMedia`.
- `PreviewCache` e `ThumbnailProvider`.
- **Marco M2:** abrir um vídeo do cofre em um player externo com seek (Range) **sem**
  baixar o arquivo inteiro; copiar um arquivo para o cofre aparece no Windows.

### Fase 3 — Sincronização e background (2–3 semanas)

- WorkManager (seções 7.5 e 8), `ChatMediaImporter`, `FolderChannelManager`,
  backup do índice no canal, `listMissingMedia`.
- Foreground Service de transferência + notificações.
- **Marco M3:** dois aparelhos (ou Android+Windows) convergem via merge 3 vias.

### Fase 4 — UI, auditoria e polimento (2–3 semanas)

- Telas completas (login/cofre/drive/sync/transferências/auditoria/logs/opções).
- Biometria, `FLAG_SECURE`, tratamento de erros (`ELOCKED`, `ENOENT`, flood), logs redigidos.
- **Marco M4:** beta fechado na Play (internal testing).

### Fase 5 — Hardening e release (1–2 semanas)

- Revisão de segurança (Keystore, no-backup, R8/ProGuard), testes de interoperabilidade
  cruzada, acessibilidade, tamanho de APK (ABI splits), política de privacidade.
- **Marco M5:** v1.0 na Play.

**Total estimado:** ~11–17 semanas (paralelizável com 2 devs → ~7–10 semanas).

---

## 10. Riscos e mitigações

| Risco | Impacto | Mitigação |
| :--- | :--- | :--- |
| Não é possível montar letra de unidade real | Alto (UX difere do `T:`) | `DocumentsProvider` (SAF) + tela "Drive" própria; explicar que funciona em qualquer app que use o seletor; testar com MX Player/VLC/Files. |
| Apps que ignoram SAF | Médio | Oferecer "Exportar/Baixar" dentro do app; compartilhar via `FileProvider` para players sem SAF. |
| `DocumentsProvider` não suporta escrita aleatória/lock | Médio | Escrita via temp `.part` + upload (igual WebDAV); sem locks (Windows usa `LOCK` mas rclone não dependia). |
| Doze atrasa sync | Alto | Foreground Service p/ transferências, `setExpedited`, isenção de bateria, sync no app-open. |
| TDLib aumenta APK e persiste dados | Médio | `use_message_database=false`, `use_file_database=false`, `database_encryption_key` no Keystore, ABI splits. |
| Reimplementar MTProto (se escolhido) | Alto | Ficar em TDLib; só migrar para pura com testes de auth key/DC/file reference. |
| `scrypt N=32768` lento no aparelho | Médio | Executar fora da main thread; cachear chave em memória; ajustar `maxmem` (64 MiB mín. no desktop). |
| Streaming sem seek (pipe não-buscável) | Médio | Criar `ParcelFileDescriptor` buscável quando possível ou servir via `StorageManager`/relay; para players exigentes, usar `FileProvider` de arquivo físico. |
| Miniaturas Windows (COM) não existem | Baixo | Decodificar o 1º bloco já decifrado; `MediaStore` p/ itens locais. |
| Limites do Telegram (2 GB, flood, 4000 partes) | Médio | Reusar `PART_SIZE_BLOCKS=1800` e backoff; streaming por Range evita baixar tudo. |
| Perda de dados por bloqueio durante escrita | Alto | `vaultEpoch` invalida operações e faz rollback de partes já enviadas (`_rollbackUploadedParts`); nunca gravar índice sem chave. |
| Migração de formato divergente | Alto | Congelar `TVLT1`/`TVKEY1`/AAD/bloco; suíte de vetores cruzada Windows↔Android no CI. |
| Política do Google Play (armazenamento/cripto) | Médio | Sem `MANAGE_EXTERNAL_STORAGE`; declarar DocumentProvider, Foreground `dataSync` e criptografia; `allowBackup=false`. |
| Chave mestra "lembrada" comprometida | Médio | Keystore (+StrongBox quando disponível), biometria opcional, invalidação no logout. |
| `getDocumentMetadata`/cota imprecisa | Baixo | Estimar do índice (`stats().bytes`); não depender de quota do sistema. |

### 10.1 O que NÃO é viável no Android (e o contorno)

1. **Letra de unidade / FUSE sem root** → contorno: `DocumentsProvider` (SAF) + tela própria.
2. **rclone + WinFsp + cache VFS (`vfs-cache-mode=full`)** → contorno: `PreviewCache`
   (1º/último chunk) + cache de Range LRU; sem montagem de rede.
3. **`net use` / WebClient (fallback 50 MB)** → contorno: não aplicável; DocumentProvider cobre.
4. **Miniaturas de shell (COM/`IShellItemImageFactory`)** → contorno: decode próprio +
   `MediaStore`.
5. **DPAPI/`safeStorage`** → contorno: Android Keystore.
6. **DPAPI no Linux/macOS** (fora de escopo) → contorno: Keystore/iCloud/Keyring, se um dia.
7. **Timers de 60 s/2 min** → contorno: WorkManager (mín. 15 min) + eventos de app/boot.
8. **Cota de 1 PB exibida como "ilimitada"** → contorno: cota estimada ou omitida pelo SAF.
9. **HTTPS/WebDAV loopback como API externa** → contorno: API in-process (`DriveServer`);
   expor "servidor local" só se necessário e com token efêmero por sessão.

---

## Anexo A — Constantes que NÃO podem mudar (interoperabilidade)

```text
ENC_BLOCK_SIZE      = 1_048_576 B   (1 MiB)
IV_SIZE             = 12 B
TAG_SIZE            = 16 B
OVERHEAD            = 28 B
PLAIN_BLOCK_SIZE    = 1_048_548 B   (ENC_BLOCK_SIZE - OVERHEAD)
KEY_SIZE            = 32 B
SALT_SIZE           = 32 B
scrypt              = N 32768, r 8, p 1
Bloco AAD           = u32BE(len(fileId)) ‖ fileId ‖ u32BE(partIndex) ‖ u32BE(blockIndex) ‖ u32BE(plainLen)
keyCheck            = AES-256-GCM("televault:keycheck:v1"), AAD "televault:keycheck"
fileKey envelope    = AES-256-GCM(fileKey), AAD "televault:fk:<fileId>"
Índice cifrado      = "TVLT1" ‖ salt ‖ iv ‖ ct ‖ tag ; indexKey = HKDF-SHA256(mk, salt, "televault:index:v1", 32)
                       AAD = "TVLT1" ‖ salt  ; payload = JSON { app, version:1, rev, savedAt, nodes[], meta }
TVKEY1              = JSON { format:"TVKEY1", encrypted, createdAt, ... } ; AAD "televault:keyexport:v1" (se cifrado)
PART_SIZE_BLOCKS    = 1800   (≈ 1,887,436,800 B cifrados por mensagem)
Upload part         = 512 KiB, concorrência adaptativa 2, SaveBigFilePart se > 10 MiB
Leitura             = upload.GetFile offset/limit = 1 MiB, precise=false, cdnSupported=false
Canal principal     = título "TeleVault Storage", about com "#televault-v1"
Canal de pasta      = about com "#televault-folder"
Backup do índice    = "televault-index.bin" fixado, caption inclui "kdf:<base64url({s,p})>"
Auditoria           = TVAUDIT1 ; hash = SHA-256(canonicalPayload) ; HMAC-SHA256 ; Merkle (leaf 0x00, node 0x01)
Ring buffer         = 2000 eventos ; logs = 300 linhas ; histórico transferências = 200
```

---

## Anexo B — Estrutura de módulos proposta

```text
app/
├── ui/            (Compose: login, vault, drive, sync, transfers, audit, logs, settings)
├── domain/        (casos de uso, modelos, portas)
├── data/          (repositórios, Room/SQLCipher, DataStore, Keystore)
├── crypto/        (VaultCrypto, MasterKey, FileKeyEnvelope, BlockCipher,
│                   BlockRangeMapper, BlockChunkEncryptor, IndexPayloadCipher, VaultKeyExporter)
├── telegram/      (TelegramPort, TDLibTelegramPort, [MtprotoTelegramPort])
├── drive/         (DriveServer, RangeReader, PutPipeline, PreviewCache,
│                   ThumbnailProvider, TVDocumentsProvider)
├── sync/          (SyncWorker, BackupIndexWorker, ReconnectWorker, TransferWorker,
│                   FolderChannelManager, ChatMediaImporter, IndexMerger)
├── audit/         (AuditLog, IntegrityChecker)
└── core/          (SecretStore, LogRepository, Clock, constants)
```

---

*Plano derivado do comportamento real de `package.json` e `src/`
(`brand.ts`, `crypto/**`, `telegram/**`, `webdav.ts`, `mount.ts`, `engine.ts`,
`engine/vault-manager.ts`, `index-store/**`, `thumbnails.ts`, `previews.ts`, `audit.ts`,
`sync.ts`, `folders.ts`, `options-manager.ts`, `engine/**`).*