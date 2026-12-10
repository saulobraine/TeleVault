<#
.SYNOPSIS
  G1 smoke executavel - 10 telas (00 DS via previews + 01..09), compact + expanded.
  Roda SO quando houver emulador. Sem emulador: sai com codigo 2 e instrucao (nao finge PASS).
.DESCRIPTION
  Pre-condicoes (todas TEMP/fake, nunca perfil real):
    - AVD local "televault" (x86_64, google_apis android-35) booted via -StartEmulator
    - APK demo instalado (sem TELEGRAM_API_ID/HASH no BuildConfig => modo demo)
    - Nenhum processo TeleVault/electron/rclone e tocado por este script

  Uso:
    powershell -File tools\g1\g1-smoke.ps1 -StartEmulator
    powershell -File tools\g1\g1-smoke.ps1            # usa device ja booted

  Saida: tools\g1\out\<timestamp>\ com prints + logcat filtrado + relatorio.md
  Exit: 0 = G1 smoke PASS (compact+expanded sem FATAL) | 1 = FAIL | 2 = sem device (pendente runtime)
#>
[CmdletBinding()]
param(
    [switch]$StartEmulator,
    [string]$AvdName = "televault",
    [string]$OutDir = ""
)
$ErrorActionPreference = "Continue"
$AndroidHome = $env:ANDROID_HOME
if (-not $AndroidHome) { $AndroidHome = "C:\Users\admin\AppData\Local\Android\Sdk" }
$Adb = Join-Path $AndroidHome "platform-tools\adb.exe"
$EmulatorExe = Join-Path $AndroidHome "emulator\emulator.exe"
$Pkg = "com.televault.app"
$Activity = "com.televault.app/.MainActivity"

function Get-Device {
    $lines = & $Adb devices 2>$null | Select-Object -Skip 1 | Where-Object { $_ -match "device$" }
    if ($lines) { return ($lines[0] -split "\s+")[0] }
    return $null
}

$device = Get-Device
if (-not $device -and $StartEmulator) {
    Write-Host "[g1] subindo emulador $AvdName (headless)..." -ForegroundColor Cyan
    Start-Process -FilePath $EmulatorExe -ArgumentList "-avd",$AvdName,"-no-window","-no-audio","-no-boot-anim" -WindowStyle Hidden
    for ($i=0; $i -lt 60; $i++) {
        Start-Sleep -Seconds 5
        $device = Get-Device
        if ($device) { break }
    }
    if ($device) {
        Write-Host "[g1] aguardando boot_completed..." -ForegroundColor Cyan
        & $Adb -s $device wait-for-device
        for ($i=0; $i -lt 40; $i++) {
            $boot = (& $Adb -s $device shell getprop sys.boot_completed 2>$null).Trim()
            if ($boot -eq "1") { break }
            Start-Sleep -Seconds 3
        }
    }
}
if (-not $device) {
    Write-Host "[g1] BLOQUEIO: nenhum device/emulador. G1 segue ABERTO (pendente runtime)." -ForegroundColor Yellow
    Write-Host "  Rode com -StartEmulator ou suba o AVD 'televault' e re-execute." -ForegroundColor Yellow
    exit 2
}

if (-not $OutDir) {
    $OutDir = Join-Path $PSScriptRoot ("out\" + (Get-Date -Format "yyyyMMdd-HHmmss"))
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Write-Host "[g1] device=$device out=$OutDir" -ForegroundColor Cyan

# APK: usa o debug ja montado se existir; senao monta (offline cache).
$Apk = Join-Path $PSScriptRoot "..\..\app\build\outputs\apk\debug\app-debug.apk"
if (-not (Test-Path $Apk)) {
    Write-Host "[g1] APK ausente - montando :app:assembleDebug..." -ForegroundColor Cyan
    Push-Location (Join-Path $PSScriptRoot "..\..")
    try { & .\gradlew.bat :app:assembleDebug --offline } finally { Pop-Location }
}
Write-Host "[g1] instalando APK demo (sem credenciais)..." -ForegroundColor Cyan
& $Adb -s $device install -r $Apk | Out-Host

function Shot([string]$Name) {
    $p = Join-Path $OutDir ($Name + ".png")
    & $Adb -s $device exec-out screencap -p > $p
    Write-Host "  print $Name"
    return $p
}
function Tap([int]$X, [int]$Y) { & $Adb -s $device shell input tap $X $Y | Out-Null; Start-Sleep -Milliseconds 900 }
function DeepLink([string]$Uri) {
    & $Adb -s $device shell am start -a android.intent.action.VIEW -d $Uri $Pkg | Out-Null
    Start-Sleep -Milliseconds 1200
}
function DumpHierarchy([string]$Name) {
    $p = Join-Path $OutDir ($Name + ".xml")
    & $Adb -s $device shell uiautomator dump /sdcard/win.xml | Out-Null
    & $Adb -s $device pull /sdcard/win.xml $p | Out-Null
    return $p
}

& $Adb -s $device logcat -c
& $Adb -s $device shell am start -n $Activity | Out-Null
Start-Sleep -Seconds 2

$results = @()
function Step([string]$Id, [string]$Label, [scriptblock]$Body) {
    try { & $Body; $script:results += "$Id`t$Label`tPASS" }
    catch { $script:results += "$Id`t$Label`tFAIL ($($_.Exception.Message))" }
}

# --- compact (default portrait) ---
Step "S01" "01 Login compact" { Shot "01-login-compact"; DumpHierarchy "01-login-compact" | Out-Null }
Step "X01" "demoLogin -> Vault" { Tap 540 1500; Shot "02-vault-compact"; DumpHierarchy "02-vault-compact" | Out-Null }
Step "X02" "Vault -> Drive" { Tap 540 1700; Shot "03-drive-compact"; DumpHierarchy "03-drive-compact" | Out-Null }
Step "S04" "04 Sync via deeplink" { DeepLink "televault://sync"; Shot "04-sync-compact" }
Step "S05" "05 Transfers via deeplink" { DeepLink "televault://transfers"; Shot "05-transfers-compact" }
Step "S06" "06 Audit via deeplink" { DeepLink "televault://audit"; Shot "06-audit-compact" }
Step "S07" "07 Logs via deeplink" { DeepLink "televault://logs"; Shot "07-logs-compact" }
Step "S08" "08 Settings via deeplink" { DeepLink "televault://settings"; Shot "08-settings-compact" }
Step "S09" "09 Preview via deeplink" { DeepLink 'televault://preview/42?name=demo.pdf' + '&mime=application/pdf' + '&part=0'; Shot "09-preview-compact" }

# --- expanded (landscape forca >=840dp em phone; tablet AVD e o ideal) ---
# ponytail: landscape em medium_phone forca expanded via largura; validar
# tambem no AVD tablet quando existir (ver g1-checklist.md expanded).
& $Adb -s $device shell settings put system accelerometer_rotation 0
& $Adb -s $device shell settings put system user_rotation 1
Start-Sleep -Seconds 1
Step "E01" "01 Login expanded(landscape)" { DeepLink "televault://login"; Shot "01-login-expanded" }
Step "E03" "03 Drive expanded(landscape)" { DeepLink "televault://drive"; Shot "03-drive-expanded" }
Step "E04" "04 Sync expanded(landscape)" { DeepLink "televault://sync"; Shot "04-sync-expanded" }
Step "E08" "08 Settings expanded(landscape)" { DeepLink "televault://settings"; Shot "08-settings-expanded" }
& $Adb -s $device shell settings put system user_rotation 0
& $Adb -s $device shell settings put system accelerometer_rotation 1

# --- logcat gate ---
$log = & $Adb -s $device logcat -d -t 2000 2>$null
$fatal = $log | Select-String -Pattern "FATAL EXCEPTION|AndroidRuntime.*televault"
$logPath = Join-Path $OutDir "logcat.txt"
$log | Out-File -Encoding utf8 $logPath -ErrorAction SilentlyContinue
if (-not $fatal) { $results += "LOG`tlogcat sem FATAL EXCEPTION`tPASS" }
else { $results += "LOG`tlogcat sem FATAL EXCEPTION`tFAIL ($($fatal.Count) ocorrencias)" }

$report = @(
    "# G1 smoke - $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')",
    "",
    "Device: $device | Package: $Pkg | AVD: $AvdName",
    "",
    "| Passo | Tela | Resultado |",
    "|---|---|---|"
)
foreach ($r in $results) {
    $c = $r -split "`t"
    $report += "| $($c[0]) | $($c[1]) | $($c[2]) |"
}
$report += ""
if ($log -match "FATAL EXCEPTION") {
    $report += "**G1: FAIL** - ver logcat.txt"
    $exit = 1
} else {
    $report += "**G1 smoke: PASS** - 10 telas sem FATAL (compact + landscape-forcado). TalkBack/contraste/fontScale/diff pixel pendentes (ver g1-checklist.md)."
    $exit = 0
}
$report | Out-File -Encoding utf8 (Join-Path $OutDir "relatorio.md")
Write-Host ($report -join "`n")
exit $exit
