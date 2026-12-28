# Credenciais do Telegram no app Android (modo real × demo)

O app Android fala com o Telegram pelo TDLib (`org.drinkless.tdlib`, binding
`ca.denisab85:tdlib`, `.so` em `apps/android/app/src/main/jniLibs`). O
`api_id`/`api_hash` **não ficam no repositório** — são lidos no build e
injetados em `BuildConfig`.

Sem credenciais o app abre em **modo demo** (login demonstrativo, dados de
exemplo, sem rede). Com credenciais o `LoginViewModel` usa o
`TDLibTelegramPort` real.

## Como configurar (escolha uma)

| Forma | Exemplo | Observação |
|---|---|---|
| `local.properties` | `apps/android/local.properties` → `TELEGRAM_API_ID=...` / `TELEGRAM_API_HASH=...` | arquivo **gitignored**; modelo em `apps/android/local.properties.example` |
| Variáveis de ambiente | `TELEGRAM_API_ID=123 TELEGRAM_API_HASH=abc ./gradlew :app:assembleDebug` | útil em CI (secrets) |
| `-P` na linha de comando | `./gradlew :app:assembleDebug -PtelegramApiId=123 -PtelegramApiHash=abc` | precedência máxima |

Precedência: **`-P` > ambiente > `local.properties`**.

O valor do hash é escapado antes de virar literal Java
(`escapeForBuildConfigLiteral` em `apps/android/app/build.gradle.kts`), então
aspas, barras e caracteres de controle não quebram o `BuildConfig`.

### Conferir o que foi injetado (sem imprimir o segredo)

Confira apenas o **api_id** e se o **hash está preenchido** — nunca imprima o
valor do hash:

```bash
BC=app/build/generated/source/buildConfig/debug/com/televault/app/BuildConfig.java
grep -o 'TELEGRAM_API_ID = [0-9]*' "$BC"        # api_id (público)
grep -q 'TELEGRAM_API_HASH = ""' "$BC" && echo "hash VAZIO (demo)" || echo "hash preenchido"
```

`TELEGRAM_API_ID = 0` (e hash vazio) significa modo demo. Não cole a linha
completa do hash em terminal compartilhado, issue ou log de CI.

## Fluxo real (com credenciais)

1. `TelegramPortFactory.create(context)` resolve
   `TelegramCredentials.resolve(BuildConfig.TELEGRAM_API_ID, BuildConfig.TELEGRAM_API_HASH)`.
   Credencial inválida (id ≤ 0 ou hash vazio) → `null` (demo). Válida → instancia
   `TDLibTelegramPort` com os diretórios `files/tdlib/{database,files}`.
2. Abertura do cliente: `Client.create(...)` carrega `libtdjni.so` e envia
   `SetTdlibParameters` (api_id/api_hash, banco local persistente).
3. **Sessão persistida**: num restart com o cliente já autorizado,
   `LoginViewModel.restoreSessionIfAuthorized()` chama `me()` em até 4 tentativas
   (1,5 s) e entra direto no cofre — sem novo código.
4. Login novo: telefone → `SetAuthenticationPhoneNumber` →
   `AuthorizationStateWaitCode` → `CheckAuthenticationCode` →
   `AuthorizationStateWaitPassword` (2FA) → `CheckAuthenticationPassword` →
   `AuthorizationStateReady`. `me()` devolve `TgUser`.
5. Sincronização: `ensureChannel()` (cria/encontra o canal "TeleVault Storage"
   com título + mark + creator), `findLatestIndex`/`backupIndex`,
   `downloadFile`/`uploadPart`/`sendMedia`, `createFolderChannel`, `listDialogs`.

## Testar no aparelho

```bash
cd apps/android
# 1) build com credenciais (ou exporte as variáveis)
./gradlew :app:assembleDebug -PtelegramApiId=SEU_ID -PtelegramApiHash=SEU_HASH
adb install -r app/build/outputs/apk/debug/app-debug.apk
# 2) abra o app: a tela de login deixa de ser demonstrativa e envia o código real
adb logcat -s TelegramPortFactory TDLibTelegramPort
```

Sem credenciais, o roteiro de verificação é o modo demo: `Entrar no modo
demonstração` continua abrindo o cofre, e o logcat mostra
`Credenciais Telegram ausentes (API_ID=0 ou hash vazio) — modo demo`.

## Segurança

- `apps/android/local.properties` está no `.gitignore` — nunca commite.
- O hash fica no `BuildConfig` (string do APK). **Atenção:** em clientes
  Telegram o `api_hash` embarcado NÃO é segredo forte — qualquer APK pode ser
  inspecionado e extraído; ele serve para identificar a aplicação, não para
  autenticar o usuário (a autenticação é a sessão/2FA da conta). Ainda assim,
  mantenha-o fora do Git para evitar abuso do seu `api_id` e para permitir
  revogação; para produção, migrar para Keystore/armazenamento seguro e
  considerar o `api_id` publicado como público.
- O TDLib persiste a sessão em `files/tdlib/database` (banco local do app);
  o logout (`Sair da conta Telegram`) encerra a sessão, fecha o cliente e
  bloqueia o cofre local (`VaultSessionRegistry.lockAndClear()`).
