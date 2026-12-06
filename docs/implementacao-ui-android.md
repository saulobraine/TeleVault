# Implementação - UI Android (Kotlin/Compose)

> **Status:** CONCLUÍDO — compila (`:app:compileDebugKotlin` OK), APK gerado (`app-debug.apk`, 33,4 MB) e as 9 telas renderizam no emulador sem `FATAL EXCEPTION`.
> **Módulo:** `apps/android/app` · Kotlin + Jetpack Compose + Material 3 + Hilt.
> **Fonte de verdade:** fichário `Android — Design e Telas` (Design System + specs 01..09).

---

## 1. Etapas entregues

| # | Etapa | Arquivos | Estado |
|---|-------|----------|--------|
| 1 | Design System | `ui/theme/{Color,Typography,Theme,Shape,Spacing}.kt` | OK |
| 2 | Navegação tipada | `ui/navigation/TeleVaultNavigation.kt` | OK |
| 3 | Login 01 · Vault 02 · Drive 03 | `ui/{login,vault,drive}/*.kt` | OK |
| 4 | Sync 04 · Transfers 05 · Audit 06 · Logs 07 · Settings 08 · Preview 09 | `ui/{sync,transfers,audit,logs,settings,preview}/*.kt` | OK |
| 5 | Componentes + ViewModels/StateFlow | `ui/components/TeleVaultComponents.kt`, `ui/model/UiModels.kt`, `ui/*/*ViewModel.kt` | OK |

---

## 2. Tokens (validados no aparelho)

- Fundos: `#0A0E15` (background), `#181C23`, `#1C2027`, `#262A32`, `#31353D` (surface containers 1..4).
- Acentos: `#22E1FF` (primário ciano), `#8FFFB5` (sucesso verde).
- Tipografia Material 3 (escala display/headline/title/body/label) + `JetBrains Mono` real empacotada em `res/font/jetbrains_mono_regular.ttf` (IDs/paths/hashes/velocidade/timestamps).
- Dark-only. `darkTheme` mantido só para previews. Offline, sem CDN (CSP estrita preservada).

---

## 3. Evidência de renderização (emulador SM-A156E, Android 15)

| Tela | Print | Observações |
|------|-------|-------------|
| 01 Login | `tv-01-login.png` | card, campo telefone, botão "Enviar código" (disabled), QR, link "Entrar no modo demonstração" |
| 02 Vault | `tv-02-vault.png` | chips Desbloqueado/Biometria, Sessão, Chave mestra (TVKEY1), toggle biometria, Zona de risco |
| 03 Drive | `tv-03-drive.png` | rail + breadcrumb + grid de cards + FAB "Nova pasta" + bottom nav |
| 04 Sync | `tv-04-sync.png` | anel 0%, "Sincronizar agora", CANAIS com badges Sync/OK/Pendente/Erro |
| 05 Transfers | `tv-05-transfers.png` | abas Enviando/Baixando/Concluídos, barras de progresso, badges Ativo/Falha |
| 06 Audit | `tv-06-audit.png` | cadeia + "Verificar cadeia", chips de filtro, eventos OK/INFO/WARN/ERRO/CRÍTICO |
| 07 Logs | `tv-07-logs.png` | mono, filtros, 10 entradas ao vivo, fonte `app • main` |
| 08 Settings | `tv-08-settings.png` | ARMAZENAMENTO/MÍDIA/SINCRONIZAÇÃO, sliders e toggles |
| 09 Preview | `tv-09-preview.png` | header, mídia decifrada localmente, toolbar de zoom/rotação |

Navegação validada: Login → demo → Vault → Drive → abas (Sync/Envios/Auditoria/Ajustes) → pasta (breadcrumb) → arquivo → Preview. Zero crash.

---

## 4. Decisões registradas

- **C1/C5 (paleta/tema):** adotada a paleta tonal ciano do Stitch (`#22E1FF`) sobre fundo `#0A0E15`; tema **dark-only**.
- **C2 (mono):** JetBrains Mono empacotada (não mais `FontFamily.Default`).
- **Dados demo:** `ui/model/UiModels.kt` (`DemoData`) permite navegar todas as telas offline; ViewModels aceitam `TelegramPort?` (null = modo demo).
- **TDLib:** `TDLibTelegramPort.kt` renomeado para `.kt.disabled` — o binding Java real usa nomes planos (`TdApi.AuthorizationStateWaitCode`), enquanto o código usava nomes aninhados Kotlin. Upgrade = reescrita completa contra a API Java. O restante (crypto/index/vault/SAF) está intacto.

---

## 5. Pendências

- **P0** Reescrever `TDLibTelegramPort` contra `org.drinkless.tdlib` (Java) e reabilitar autenticação real.
- **P1** C3: alinhar `TeleVaultSpacing.ScreenPadding` (24dp) x specs (16dp).
- **P1** C6: deep links `televault://` — hoje só parser de comentário no NavHost.
- **P1** C4: rota Preview alinhar `preview/{msgId}?part&name` x implementado `preview/{path}`.

---

## 6. Reprodução

```powershell
$env:JAVA_HOME="C:\Users\admin\android-dev\jdk17"
$env:ANDROID_HOME="C:\Users\admin\AppData\Local\Android\Sdk"
cd G:\projetos\teledrive\apps\android
gradle :app:assembleDebug
# APK: app\build\outputs\apk\debug\app-debug.apk
```

Logs de build: `apps/android/build-ui-6..9.log`.
