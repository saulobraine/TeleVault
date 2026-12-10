package com.televault.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Backup
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.TeleVaultAdaptiveScaffold
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.InfoRow
import com.televault.ui.components.SectionHeader
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultDivider
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.ToggleRow
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography

/** 08 — SettingsScreen. Spec: 08-SettingsScreen Spec. */
@Composable
fun SettingsScreen(
    onNavigate: (String) -> Unit,
    onOpenLogs: () -> Unit,
    onLockVault: () -> Unit,
    viewModel: SettingsViewModel = viewModel(),
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()

    TeleVaultAdaptiveScaffold(
        currentRoute = "settings",
        onNavigate = onNavigate,
        topBar = { TeleVaultTopBar(title = "Ajustes", subtitle = "Configurações do cofre e da rede") },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            SectionHeader(title = "ARMAZENAMENTO", subtitle = "Cache local")
            SubCard {
                PresetDropdownRow(
                    label = "Cache local",
                    value = settings.cacheGb,
                    options = listOf(1, 5, 10, 20, 50),
                    format = { it.toString() + " GB" },
                    onSelect = viewModel::setCacheGb,
                )
            }

            SectionHeader(title = "TRANSFERÊNCIAS", subtitle = "Concorrência e conexão")
            SubCard {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    StepperRow(
                        label = "Uploads simultâneos",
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
                        subtitle = "Usa um segundo datacenter para downloads pesados",
                        checked = settings.dedicatedMediaConnection,
                        onCheckedChange = { viewModel.setDedicatedMedia(it) },
                    )
                }
            }

            SectionHeader(title = "MÍDIA", subtitle = "Pré-visualização e miniaturas")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Gerar miniaturas",
                        subtitle = "Cria thumbnails ao enviar imagens e vídeos",
                        checked = settings.generateThumbnails,
                        onCheckedChange = { viewModel.setThumbnails(it) },
                    )
                    TeleVaultDivider()
                    ToggleRow(
                        title = "Pré-carregar previews",
                        subtitle = "Baixa prévias antecipadamente (usa mais dados)",
                        checked = settings.preloadPreviews,
                        onCheckedChange = { viewModel.setPreload(it) },
                    )
                }
            }

            SectionHeader(title = "SINCRONIZAÇÃO", subtitle = "Agendamento automático")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Sincronizar automaticamente",
                        checked = settings.autoSync,
                        onCheckedChange = { viewModel.setAutoSync(it) },
                    )
                    if (settings.autoSync) {
                        PresetDropdownRow(
                            label = "Intervalo",
                            value = settings.syncIntervalMinutes,
                            options = listOf(15, 30, 60, 120, 360),
                            format = { it.toString() + " min" },
                            onSelect = viewModel::setSyncInterval,
                        )
                    }
                    TeleVaultDivider()
                    ToggleRow(
                        title = "Apenas no Wi-Fi",
                        checked = settings.syncWifiOnly,
                        onCheckedChange = { viewModel.setSyncWifiOnly(it) },
                    )
                    ToggleRow(
                        title = "Sincronizar em segundo plano",
                        checked = settings.syncInBackground,
                        onCheckedChange = { viewModel.setSyncInBackground(it) },
                    )
                    ToggleRow(
                        title = "Criar canais de pasta automaticamente",
                        checked = settings.autoCreateFolderChannels,
                        onCheckedChange = { viewModel.setAutoCreateFolderChannels(it) },
                    )
                    ToggleRow(
                        title = "Exibir pastas vinculadas",
                        checked = settings.showFolderChannels,
                        onCheckedChange = { viewModel.setShowFolderChannels(it) },
                    )
                }
            }

            SectionHeader(title = "SEGURANÇA", subtitle = "Bloqueio e biometria")
            SubCard {
                Column {
                    ToggleRow(
                        title = "Bloqueio automático",
                        subtitle = "Bloqueia o cofre após inatividade",
                        checked = settings.autoLock,
                        onCheckedChange = { viewModel.setAutoLock(it) },
                    )
                    if (settings.autoLock) {
                        PresetDropdownRow(
                            label = "Tempo de inatividade",
                            value = settings.autoLockMinutes,
                            options = listOf(1, 5, 10, 15, 30),
                            format = { it.toString() + " min" },
                            onSelect = viewModel::setAutoLockMinutes,
                        )
                    }
                    TeleVaultDivider()
                    ToggleRow(
                        title = "Desbloqueio por biometria",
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
                }
            }

            SectionHeader(title = "DIAGNÓSTICO")
            SubCard {
                Column {
                    TeleVaultButton(
                        text = "Abrir logs",
                        onClick = onOpenLogs,
                        variant = ButtonVariant.Ghost,
                        leadingIcon = Icons.Default.Terminal,
                        fullWidth = true,
                    )
                    TeleVaultDivider()
                    InfoRow("Versão", "1.0.0 (debug)")
                    InfoRow("Build", "2026-12-03")
                    InfoRow("Backend", "TDLib 1.8.8")
                    InfoRow("Criptografia", "AES-256-GCM + scrypt")
                }
            }

            SectionHeader(title = "SOBRE")
            SubCard {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Icon(Icons.Default.Security, contentDescription = null, tint = TeleVaultColors.AccentCyan)
                    Column {
                        Text("TeleVault", style = TeleVaultTypography.TitleSmall)
                        Text(
                            "Armazenamento zero-knowledge sobre o Telegram. Open source.",
                            style = TeleVaultTypography.BodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            Spacer(Modifier.height(24.dp))
        }
    }
}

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
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(label, style = TeleVaultTypography.BodyMedium, color = TeleVaultColors.OnBackground, modifier = Modifier.weight(1f))
        IconButton(onClick = { onChange(value - 1) }, enabled = value > range.first) {
            Icon(Icons.Default.Remove, contentDescription = "Diminuir " + label, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Text(
            value.toString(),
            style = TeleVaultTypography.MonoSmall,
            color = MaterialTheme.colorScheme.primary,
            modifier = Modifier.width(28.dp),
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        )
        IconButton(onClick = { onChange(value + 1) }, enabled = value < range.last) {
            Icon(Icons.Default.Add, contentDescription = "Aumentar " + label, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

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
        Text(label, style = TeleVaultTypography.BodyMedium, color = TeleVaultColors.OnBackground, modifier = Modifier.weight(1f))
        Box {
            TextButton(onClick = { open = true }) {
                Text(format(value), style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.primary)
                Icon(Icons.Default.ArrowDropDown, contentDescription = "Escolher " + label, tint = MaterialTheme.colorScheme.primary)
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                options.forEach { option ->
                    DropdownMenuItem(
                        text = { Text(format(option)) },
                        onClick = { open = false; onSelect(option) },
                    )
                }
            }
        }
    }
}

@Composable
private fun SettingIconRow(icon: ImageVector, label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(top = TeleVaultSpacing.GapTiny),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
        Text(label, style = TeleVaultTypography.BodyMedium, modifier = Modifier.weight(1f))
        Text(value, style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.primary)
    }
}
