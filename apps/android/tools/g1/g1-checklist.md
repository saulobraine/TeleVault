# Pacote de aceite G1 — checklist executável (sem emulador ainda)

> **Status: G1 ABERTO.** Este pacote NÃO fecha G1. Ele deixa tudo pronto para
> quando houver emulador: o que roda hoje (JVM/lint/estático) já está verde;
> o que exige runtime está enumerado com comando exato, evidência esperada
> e critério PASS/FAIL — para o operador só executar e anexar evidências.
>
> Restrições desta rodada: TEMP+fakes only; nunca perfil/rede/Telegram reais;
> nunca matar TeleVault/electron/rclone; sem commit/push/PR (push só via GitOps).

## 0. Pré-condições do ambiente (conferidas 09/12/2026)

| Item | Valor |
|---|---|
| AVD | `televault` (x86_64, medium_phone, google_apis android-35) em `$USERPROFILE\.android\avd\` |
| Device | nenhum booted (`adb devices` vazio) — por isso G1 não fecha hoje |
| APK | `app/build/outputs/apk/debug/app-debug.apk` (demo: `TELEGRAM_API_ID=0`, hash vazio no `local.properties` — só `sdk.dir`) |
| Prints de referência | `prints/tv-01-login.png` … `tv-09-preview.png` (+ variantes 2fa/pais/qr/trocar-senha/expandido/info/menu/logs/video) — validados no SM-A156E Android 15 |
| JDK/SDK | JDK 17 Temurin + SDK local (`JAVA_HOME`/`ANDROID_HOME` já setados) |
| Gradle | wrapper 8.11.1 restaurado (`gradlew.bat`); builds `--offline` (cache quente) |

Subir o emulador (só quando autorizado — consome CPU/memória do host):

```powershell
$env:ANDROID_HOME="$env:LOCALAPPDATA\Android\Sdk"
& "$env:ANDROID_HOME\emulator\emulator.exe" -avd televault -no-window -no-audio -no-boot-anim
# ou pelo smoke: powershell -File tools\g1\g1-smoke.ps1 -StartEmulator
```

## 1. O que JÁ está verde sem runtime (evidência desta rodada)

| Gate | Comando | Resultado |
|---|---|---|
| JVM unit tests | `./gradlew.bat :app:testDebugUnitTest --offline` | **BUILD SUCCESSFUL** — 45 testes, 0 falhas (Interop 6, IndexStore 6, Vault 5+4, QR 7, AuditPeriod 3, AdaptiveNav 3, TransfersSwipe 3, LoginWiring 4, TypographyFallback 4) |
| Assemble APK | `./gradlew.bat :app:assembleDebug --offline` | **BUILD SUCCESSFUL** — APK 59 MB |
| Lint (a rodar — §3) | `./gradlew.bat :app:lintDebug --offline` | ver §3 (resultado anexado ao relatório) |
| `.so` no APK | `unzip -l app-debug.apk \| grep libtdjni` | `lib/x86_64/libtdjni.so` 23230680 + `lib/arm64-v8a/libtdjni.so` 20883528 (+ ssl/crypto) |
| Fontes no APK | `unzip -l app-debug.apk \| grep -E "roboto\|jetbrains"` | `res/font/roboto_regular.ttf`, `roboto_medium.ttf`, `jetbrains_mono_regular.ttf`, `assets/LICENSE-roboto.txt` |
| Tokens C3 | grep `ScreenPadding` (20 usos) + `TypographyFallbackTest` | raízes no token; Login 24dp = exceção spec01:26 documentada |
| Hardcoded (G2 estático) | grep `Color(0x` fora de `ui/theme` | ver §3 — qualquer ocorrência fora do tema é FAIL G2 |

## 2. Smoke runtime — as 10 telas × compact + expanded (G1 propriamente)

Script: `tools\g1\g1-smoke.ps1` (install demo APK → navega via taps/deeplinks
`televault://` → prints + hierarquia UIAutomator + logcat filtrado).

| Passo | Tela | Como chegar (demo, sem rede) | Print esperado |
|---|---|---|---|
| S01 | 00 Design System | previews Compose (`TeleVaultChromePreviews`) — sem rota; validar via `:app:assembleDebug` + abrir catálogo se exposto | swatches light/dark + escala |
| S02 | 01 Login | launch `MainActivity` (raiz) | `tv-01-login.png` |
| S03 | 02 Vault | tap "Entrar no modo demonstração" → Vault | `tv-02-vault.png` |
| S04 | 03 Drive | Vault→Unlocked→Drive (ou `televault://drive`) | `tv-03-drive.png` |
| S05 | 04 Sync | bottom nav Sync (ou `televault://sync`) | `tv-04-sync.png` |
| S06 | 05 Transfers | bottom nav Envios (ou `televault://transfers`) | `tv-05-transfers.png` |
| S07 | 06 Audit | bottom nav Auditoria (ou `televault://audit`) | `tv-06-audit.png` |
| S08 | 07 Logs | Settings→Logs (ou `televault://logs`) | `tv-07-logs.png` |
| S09 | 08 Settings | bottom nav Ajustes (ou `televault://settings`) | `tv-08-settings.png` |
| S10 | 09 Preview | Drive→arquivo (ou `televault://preview/{msgId}?part=0&name=&mime=`) | `tv-09-preview.png` |

Compact: portrait default (medium_phone ~411dp). Expanded: landscape
forçado no smoke (`user_rotation=1`) aproxima ≥840dp em phone; o AVD
tablet é o expanded fiel (ver §5). Rotação restaura ao fim.

Critério PASS (G1): as 9 rotas abrem sem crash nos 2 modos + logcat sem
`FATAL EXCEPTION`/`AndroidRuntime` do pacote. O smoke grava
`relatorio.md` com PASS/FAIL por passo — anexar esse relatório + prints
+ `logcat.txt` como evidência. **Qualquer FAIL = G1 FAIL** (não declarar
fechamento com FAIL parcial).

## 3. Estático que roda hoje (sem emulador) — comandos exatos

```powershell
cd apps\android
.\gradlew.bat :app:testDebugUnitTest :app:lintDebug --offline
# G2: cor hardcoded fora do tema (esperado: zero em ui/ exceto ui/theme)
Select-String -Path app\src\main\java\com\televault\ui\*\*.kt -Pattern "Color\(0x"
# G3: literais de tela restantes categorizados (ícone/spacedBy interno != screen-pad)
Select-String -Path app\src\main\java\com\televault\ui\*\*.kt -Pattern "16\.dp"
```

Interpretação:
- **G2**: qualquer `Color(0x…)` em tela (fora de `ui/theme`) = FAIL. Hoje os
  únicos devem estar em `Color.kt`/`Theme.kt`.
- **G3**: `16.dp` restante só pode ser ícone (`size(16.dp)`), gap interno
  (`spacedBy`) ou exceção documentada (Login 24dp via `Space6`). Raiz de tela
  com literal = FAIL.
- Lint: tratar warnings como evidência (anexar `lint-results-debug.html/.txt`);
  erros = FAIL bloqueante.

## 4. TalkBack, contraste AA, fontScale — procedimentos (runtime)

### TalkBack (G5/G6/A11Y)
1. Ligar: `adb shell settings put secure enabled_accessibility_services com.google.android.marvin.talkback/.TalkBackService` (ou toque longo nos 2 dedos no gesto do sistema).
2. Roteiro mínimo (transcrever o que é anunciado): Login (botão enviar desabilitado → nome+estado), Vault (switch biometria ligado/desligado), Drive (grid item nome+tipo+tamanho), Sync (progresso %), Transfers (aba selecionada), Logs (nível OK/INFO/WARN/ERR).
3. PASS: nenhum "botão sem nome"; foco segue ordem visual; alvos ≥48dp (medir no dump UIAutomator: `bounds` ≥ 48dp em qualquer eixo).

### Contraste medido (G7 — nunca estimado)
1. Amostrar pares críticos do DS (primário/onPrimary, onSurface/background,
   onSurfaceVariant/surfaceVariant, error/errorContainer) com medidor sobre
   os prints do smoke (ou color-picker no print hi-dpi).
2. PASS: texto normal ≥4.5:1; texto grande (≥24sp ou ≥18.66sp bold) ≥3:1;
   UI/ícone/borda ≥3:1. Registrar valor medido por par (tabela no relatório).
   Pares a medir primeiro: `#22E1FF` sobre `#0A0E15` (primário), branco@92%
   sobre `#181C23` (onSurface), branco@60% sobre `#0A0E15` (secundário — suspeito).

### FontScale (G11)
```powershell
adb shell settings put system font_scale 1.3   # repetir prints S02/S04/S10
adb shell settings put system font_scale 2.0   # repetir prints S02/S04/S10
adb shell settings put system font_scale 1.0   # restaurar
```
PASS: sem clipping/sobreposição nas 3 telas nos 2 scales (linhas crescem).

## 5. Diff pixel vs prints tv-01..09

1. Recapturar nos mesmos estados do smoke (demo, dark) em compact:
   `01-login`, `02-vault`, `03-drive`, `04-sync`, `05-transfers`,
   `06-audit`, `07-logs`, `08-settings`, `09-preview`.
2. Comparar com `prints/tv-*.png` (SM-A156E Android 15) — atenção: device
   de referência ≠ AVD medium_phone (densidade/tamanho diferem). Diff
   estrutural (hierarquia + presença de elementos) é o critério; diff
   pixel-a-pixel 1:1 só vale no mesmo device/densidade.
3. FontScale 1.3/2.0: repetir §4 e anexar prints.
4. Registrar desvios com ID do checklist (`01-04`, `A11Y-02`…) + prioridade.
   **Aprovação: só com G1..G12 PASS e nenhum P0** (checklist §5).
   C1..C5 decididos (§Decisões) removem o "fonte ambígua" — o teto vira
   aprovação plena se G1..G12 passarem.

## 6. Ordem de execução quando houver emulador

1. `./gradlew.bat :app:testDebugUnitTest :app:lintDebug :app:assembleDebug --offline`
2. `powershell -File tools\g1\g1-smoke.ps1 -StartEmulator` (sobe, instala, navega, prints, logcat)
3. TalkBack (§4) → contraste (§4) → fontScale (§4) → diff pixel (§5)
4. Anexar `tools\g1\out\<ts>\relatorio.md` + prints + logcat + transcrições
5. Só então marcar G1..G12 no checklist `Checklist de Aceitacao - Telas Android`

> **G1 continua ABERTO até o passo 4.** Este pacote existe para a execução
> ser mecânica quando o emulador estiver disponível — não declara fechamento.
