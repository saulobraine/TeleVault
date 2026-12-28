package com.televault.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.SectionHeader
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultAdaptiveScaffold
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultDivider
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.ToggleRow
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * 08 — SettingsScreen. Spec: 08-SettingsScreen Spec + deltas §9.
 *
 * 7 seções da spec, na ordem do frame: ARMAZENAMENTO · TRANSFERÊNCIAS ·
 * MINIATURAS · SINCRONIZAÇÃO · PASTAS · SEGURANÇA · SOBRE.
 */
/**
 * ViewModel default com o scheduler de sync ligado (Fase 3.4): qualquer
 * mudança nas opções de sincronização (auto-sync/intervalo/só Wi-Fi/segundo
 * plano) reagenda o WorkManager na hora.
 */
@Composable
private fun defaultSettingsViewModel(): SettingsViewModel {
    val appContext = androidx.compose.ui.platform.LocalContext.current.applicationContext
    return viewModel(
        factory = object : androidx.lifecycle.ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
                SettingsViewModel(
                    onSyncPrefsChanged = { prefs -> com.televault.sync.SyncScheduler.apply(appContext, prefs) },
                ) as T
        },
    )
}

@Composable
fun SettingsScreen(
    onNavigate: (String) -> Unit,
    onOpenLogs: () -> Unit,
    onLockVault: () -> Unit,
    // L1: obrigatório — não herda silenciosamente o "bloquear cofre".
    onLogout: () -> Unit,
    viewModel: SettingsViewModel = defaultSettingsViewModel(),
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var info by remember { mutableStateOf<Pair<String, String>?>(null) }
    var confirmLogout by remember { mutableStateOf(false) }

    // S8/P2 (Sentinel): POST_NOTIFICATIONS é runtime no Android 13+. Pede ao
    // ligar Auto-sync/Segundo plano; negada, o sync continua rodando (o SO só
    // suprime a notificação do foreground service).
    val context = androidx.compose.ui.platform.LocalContext.current
    var notificationDenied by remember { mutableStateOf(false) }
    val notificationLauncher = androidx.activity.compose.rememberLauncherForActivityResult(
        contract = androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { granted -> notificationDenied = !granted }
    LaunchedEffect(notificationDenied) {
        if (notificationDenied) {
            notificationDenied = false
            snackbar.showSnackbar("Notificações desativadas: o sync roda, mas sem aviso na barra")
        }
    }
    val requestNotificationPermission = request@{
        val granted = androidx.core.content.ContextCompat.checkSelfPermission(
            context,
            android.Manifest.permission.POST_NOTIFICATIONS,
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (NotificationPermission.shouldRequest(android.os.Build.VERSION.SDK_INT, granted)) {
            notificationLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    TeleVaultAdaptiveScaffold(
        currentRoute = "settings",
        onNavigate = onNavigate,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = { TeleVaultTopBar(title = "Configurações", subtitle = "Cofre, rede e privacidade") },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // ---------------------------------------------------------- 1
            SectionHeader(title = "ARMAZENAMENTO")
            SubCard {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    // M5: estado float local durante o arrasto; o ViewModel só
                    // recebe commit em onValueChangeFinished (sem 60 commits/s).
                    var sliderGb by remember(settings.cacheGb) { mutableFloatStateOf(settings.cacheGb.toFloat()) }
                    val shownGb = sliderGb.roundToInt()
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Tamanho do cache", style = TeleVaultTypography.BodyMedium, modifier = Modifier.weight(1f))
                        Text(
                            "$shownGb GB",
                            style = TeleVaultTypography.MonoSmall,
                            color = TeleVaultColors.AccentCyan,
                        )
                    }
                    // Slider 1–50 GB, padrão 10 GB (deltas §9).
                    Slider(
                        value = sliderGb,
                        onValueChange = { sliderGb = it },
                        onValueChangeFinished = { viewModel.setCacheGb(sliderGb.roundToInt()) },
                        valueRange = 1f..50f,
                        steps = 0,
                        colors = SliderDefaults.colors(
                            thumbColor = TeleVaultColors.AccentCyan,
                            activeTrackColor = TeleVaultColors.AccentCyan,
                            inactiveTrackColor = TeleVaultColors.Tonal4,
                        ),
                    )
                    Text(
                        "1–50 GB · padrão 10 GB",
                        style = TeleVaultTypography.BodySmall,
                        color = TeleVaultColors.OnBackgroundSecondary,
                    )
                    TeleVaultButton(
                        text = "Limpar cache agora",
                        onClick = { scope.launch { snackbar.showSnackbar("Cache limpo") } },
                        variant = ButtonVariant.OutlineDanger,
                        fullWidth = true,
                    )
                }
            }

            // ---------------------------------------------------------- 2
            SectionHeader(title = "TRANSFERÊNCIAS")
            SubCard {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    StepperRow(
                        label = "Partes simultâneas (upload)",
                        value = settings.uploadConcurrency,
                        range = 1..10,
                        onChange = viewModel::setUploadConcurrency,
                    )
                    StepperRow(
                        label = "Downloads simultâneos",
                        value = settings.downloadConcurrency,
                        range = 1..10,
                        onChange = viewModel::setDownloadConcurrency,
                    )
                    TeleVaultDivider()
                    ToggleRow(
                        title = "Conexão dedicada para mídia",
                        checked = settings.dedicatedMediaConnection,
                        onCheckedChange = { viewModel.setDedicatedMedia(it) },
                    )
                }
            }

            // ---------------------------------------------------------- 3
            SectionHeader(title = "MINIATURAS")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Gerar miniaturas",
                        checked = settings.generateThumbnails,
                        onCheckedChange = { viewModel.setThumbnails(it) },
                    )
                    ToggleRow(
                        title = "Pré-carregar previews",
                        subtitle = "Usa mais dados",
                        checked = settings.preloadPreviews,
                        onCheckedChange = { viewModel.setPreload(it) },
                    )
                }
            }

            // ---------------------------------------------------------- 4
            // M6: revisado contra o frame 08 (deltas §9) — "Intervalo" e "Após"
            // aparecem SEMPRE visíveis, mesmo com Auto-sync / Bloqueio off.
            // Os guardas condicionais antigos divergiam do protótipo; mantidos fora.
            SectionHeader(title = "SINCRONIZAÇÃO")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Auto-sync",
                        checked = settings.autoSync,
                        onCheckedChange = { enabled ->
                            viewModel.setAutoSync(enabled)
                            if (enabled) requestNotificationPermission()
                        },
                    )
                    PresetDropdownRow(
                        label = "Intervalo",
                        value = settings.syncIntervalMinutes,
                        options = SyncIntervalOptions,
                        format = ::formatIntervalLabel,
                        onSelect = viewModel::setSyncInterval,
                    )
                    ToggleRow(
                        title = "Apenas no Wi-Fi",
                        checked = settings.syncWifiOnly,
                        onCheckedChange = { viewModel.setSyncWifiOnly(it) },
                    )
                    ToggleRow(
                        title = "Segundo plano",
                        subtitle = "Bateria otimizada",
                        checked = settings.syncInBackground,
                        onCheckedChange = { enabled ->
                            viewModel.setSyncInBackground(enabled)
                            if (enabled) requestNotificationPermission()
                        },
                    )
                }
            }

            // ---------------------------------------------------------- 5
            SectionHeader(title = "PASTAS")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Criar canais para pastas automaticamente",
                        checked = settings.autoCreateFolderChannels,
                        onCheckedChange = { viewModel.setAutoCreateFolderChannels(it) },
                    )
                    ToggleRow(
                        title = "Mostrar canais de pasta na navegação",
                        checked = settings.showFolderChannels,
                        onCheckedChange = { viewModel.setShowFolderChannels(it) },
                    )
                }
            }

            // ---------------------------------------------------------- 6
            SectionHeader(title = "SEGURANÇA")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Bloqueio automático",
                        checked = settings.autoLock,
                        onCheckedChange = { viewModel.setAutoLock(it) },
                    )
                    PresetDropdownRow(
                        label = "Após",
                        value = settings.autoLockMinutes,
                        options = AutoLockOptions,
                        format = { "$it min" },
                        onSelect = viewModel::setAutoLockMinutes,
                    )
                    ToggleRow(
                        title = "Biometria para desbloquear",
                        checked = settings.biometric,
                        onCheckedChange = { viewModel.setBiometric(it) },
                    )
                    Spacer(Modifier.height(4.dp))
                    TeleVaultButton(
                        text = "Bloquear cofre agora",
                        onClick = onLockVault,
                        variant = ButtonVariant.Outline,
                        leadingIcon = Icons.Default.LockOpen,
                        fullWidth = true,
                    )
                    // Fase 1: logout real do Telegram (troca de conta). M3: pede
                    // confirmação antes — a ação fecha o client e bloqueia o cofre.
                    TeleVaultButton(
                        text = "Sair da conta Telegram",
                        onClick = { confirmLogout = true },
                        variant = ButtonVariant.OutlineDanger,
                        fullWidth = true,
                    )
                }
            }

            // ---------------------------------------------------------- 7
            SectionHeader(title = "SOBRE")
            SubCard {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "App 1.0.0 · TDLib 1.8.8 · Esquema v3",
                        style = TeleVaultTypography.MonoSmall,
                        color = TeleVaultColors.OnBackgroundSecondary,
                    )
                    TeleVaultButton(
                        text = "Licenças open source",
                        onClick = { info = "Licenças open source" to LICENSES_TEXT },
                        variant = ButtonVariant.Outline,
                        fullWidth = true,
                    )
                    TeleVaultButton(
                        text = "Política de privacidade",
                        onClick = { info = "Política de privacidade" to PRIVACY_TEXT },
                        variant = ButtonVariant.Outline,
                        fullWidth = true,
                    )
                    TeleVaultButton(
                        text = "Reportar bug",
                        onClick = { info = "Reportar bug" to BUG_TEXT },
                        variant = ButtonVariant.Outline,
                        fullWidth = true,
                    )
                    TeleVaultButton(
                        text = "Ver logs",
                        onClick = onOpenLogs,
                        variant = ButtonVariant.Ghost,
                        fullWidth = true,
                    )
                }
            }

            Spacer(Modifier.height(24.dp))
        }
    }

    if (confirmLogout) {
        AlertDialog(
            onDismissRequest = { confirmLogout = false },
            title = { Text("Sair da conta Telegram?", style = TeleVaultTypography.TitleMedium) },
            text = {
                Text(
                    "A sessão do Telegram será encerrada, o cofre local será bloqueado e será preciso entrar de novo com telefone, código ou QR.",
                    style = TeleVaultTypography.BodySmall,
                    color = TeleVaultColors.OnBackgroundSecondary,
                )
            },
            confirmButton = {
                TextButton(onClick = { confirmLogout = false; onLogout() }) {
                    Text("Sair", style = TeleVaultTypography.LabelMedium, color = TeleVaultColors.Error)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmLogout = false }) {
                    Text("Cancelar", style = TeleVaultTypography.LabelMedium, color = TeleVaultColors.AccentCyan)
                }
            },
            containerColor = TeleVaultColors.Surface,
            shape = TeleVaultShapes.Medium,
        )
    }

    info?.let { (title, body) ->
        AlertDialog(
            onDismissRequest = { info = null },
            title = { Text(title, style = TeleVaultTypography.TitleMedium) },
            text = {
                Text(body, style = TeleVaultTypography.BodySmall, color = TeleVaultColors.OnBackgroundSecondary)
            },
            confirmButton = {
                TextButton(onClick = { info = null }) {
                    Text("Fechar", style = TeleVaultTypography.LabelMedium, color = TeleVaultColors.AccentCyan)
                }
            },
            containerColor = TeleVaultColors.Surface,
            shape = TeleVaultShapes.Medium,
        )
    }
}

/** Opções do dropdown de intervalo (deltas §9: 15min, 30min, 1h, 6h, 24h). */
internal val SyncIntervalOptions = listOf(15, 30, 60, 360, 1_440)

/** Opções do dropdown de bloqueio automático (1, 5, 15, 30 min). */
internal val AutoLockOptions = listOf(1, 5, 15, 30)

/** Rótulo do intervalo na unidade mais legível ("1 hora", "30 min"). */
internal fun formatIntervalLabel(minutes: Int): String = when {
    minutes == 60 -> "1 hora"
    minutes == 1_440 -> "24 horas"
    minutes > 60 && minutes % 60 == 0 -> "${minutes / 60} horas"
    else -> "$minutes min"
}

/**
 * Stepper 1–10 (deltas §9): quadrado 40×40dp radius 8dp bg #262A32, sinal
 * —/+ ciano, valor 16sp/600 no centro, gap 14dp.
 */
@Composable
private fun StepperRow(
    label: String,
    value: Int,
    range: IntRange,
    onChange: (Int) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text(
            label,
            style = TeleVaultTypography.BodyMedium,
            color = TeleVaultColors.OnBackground,
            modifier = Modifier.weight(1f),
        )
        StepperButton(
            icon = Icons.Default.Remove,
            description = "Diminuir $label",
            enabled = value > range.first,
            onClick = { onChange((value - 1).coerceIn(range)) },
        )
        Text(
            value.toString(),
            style = TeleVaultTypography.TitleMedium,
            color = TeleVaultColors.OnBackground,
            textAlign = TextAlign.Center,
            modifier = Modifier.width(28.dp),
        )
        StepperButton(
            icon = Icons.Default.Add,
            description = "Aumentar $label",
            enabled = value < range.last,
            onClick = { onChange((value + 1).coerceIn(range)) },
        )
    }
}

@Composable
private fun StepperButton(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    description: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    // M2: quadrado 40dp (visual do frame) com alvo de toque 48dp.
    Box(
        modifier = Modifier
            .size(48.dp)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(40.dp)
                .clip(TeleVaultShapes.Medium)
                .background(TeleVaultColors.Tonal3),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = description,
                tint = if (enabled) TeleVaultColors.AccentCyan else TeleVaultColors.OnBackgroundSecondary.copy(alpha = 0.4f),
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

/** Linha com dropdown em chip pill: "1 hora ▾" (deltas §9). */
@Composable
private fun PresetDropdownRow(
    label: String,
    value: Int,
    options: List<Int>,
    format: (Int) -> String,
    onSelect: (Int) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            label,
            style = TeleVaultTypography.BodyMedium,
            color = TeleVaultColors.OnBackground,
            modifier = Modifier.weight(1f),
        )
        Box {
            Row(
                modifier = Modifier
                    .clip(TeleVaultShapes.Full)
                    .background(TeleVaultColors.Tonal2)
                    .border(1.dp, TeleVaultColors.Outline, TeleVaultShapes.Full)
                    .clickable { open = true }
                    .heightIn(min = 48.dp)
                    .padding(horizontal = 10.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "${format(value)} ▾",
                    style = TeleVaultTypography.LabelSmall,
                    color = TeleVaultColors.OnBackground,
                    maxLines = 1,
                )
            }
            DropdownMenu(
                expanded = open,
                onDismissRequest = { open = false },
                containerColor = TeleVaultColors.Surface,
                shape = TeleVaultShapes.Medium,
            ) {
                options.forEach { option ->
                    DropdownMenuItem(
                        text = {
                            Text(
                                format(option),
                                style = TeleVaultTypography.BodyMedium,
                                color = if (option == value) TeleVaultColors.AccentCyan else TeleVaultColors.OnBackground,
                            )
                        },
                        onClick = { open = false; onSelect(option) },
                    )
                }
            }
        }
    }
}

private const val LICENSES_TEXT =
    "TeleVault é software livre sob licença MIT. Inclui JetBrains Mono (SIL Open Font License), " +
        "Roboto (Apache 2.0), ZXing (Apache 2.0), SQLCipher (BSD), ExoPlayer (Apache 2.0) e TDLib (BSL 1.0)."

private const val PRIVACY_TEXT =
    "Zero-knowledge: a chave mestra nunca sai do dispositivo. Arquivos são cifrados localmente com " +
        "AES-256-GCM + scrypt e apenas o bloco cifrado é enviado ao Telegram."

private const val BUG_TEXT =
    "Abra uma issue no repositório com o log da tela Registro (Ajustes → Ver logs) e a versão exibida aqui."