package com.televault.ui.sync

import androidx.compose.foundation.background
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CloudSync
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Timer
import androidx.compose.material.icons.filled.WarningAmber
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.TeleVaultAdaptiveScaffold
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.InfoRow
import com.televault.ui.components.ProgressRing
import com.televault.ui.components.SectionHeader
import com.televault.ui.components.StatusChip
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultDivider
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.Tone
import com.televault.ui.components.formatBytes
import com.televault.ui.components.formatDate
import com.televault.ui.model.FolderChannel
import com.televault.ui.model.MissingMedia
import com.televault.ui.model.SyncChat
import com.televault.ui.model.DemoData
import com.televault.ui.model.LogEntry
import com.televault.ui.model.LogLevel
import androidx.compose.material.icons.filled.ChevronRight
import com.televault.ui.model.SyncStatus
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultTypography
import com.televault.ui.theme.TeleVaultSpacing

/** 04 — SyncScreen. Spec: 04-SyncScreen Spec. */
@Composable
fun SyncScreen(
    onNavigate: (String) -> Unit,
    viewModel: SyncViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }

    LaunchedEffect(state.toast) {
        state.toast?.let { snackbar.showSnackbar(it); viewModel.consumeToast() }
    }

    TeleVaultAdaptiveScaffold(
        currentRoute = "sync",
        onNavigate = onNavigate,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TeleVaultTopBar(
                title = "Sincronização",
                subtitle = when (state.status) {
                    SyncStatus.Syncing -> "Em andamento"
                    SyncStatus.Paused -> "Pausada"
                    SyncStatus.Done -> "Concluída"
                    SyncStatus.Error -> "Erro"
                    else -> "Aguardando"
                },
                actions = {
                    IconButton(onClick = viewModel::syncNow) {
                        Icon(Icons.Default.Refresh, contentDescription = "Sincronizar agora")
                    }
                },
            )
        },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(padding),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(TeleVaultSpacing.ScreenPadding),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item { SyncHero(state, viewModel) }

            item { SectionHeader(title = "CANAIS", subtitle = "${state.chats.size} conversas monitoradas") }
            items(state.chats, key = { it.id }) { chat ->
                ChatCard(
                    chat = chat,
                    expanded = state.expandedChatId == chat.id,
                    onToggle = { viewModel.toggleChat(chat.id) },
                )
            }

            item { SectionHeader(title = "PASTAS VINCULADAS", subtitle = "${state.channels.size} canal(is) de pasta") }
            items(state.channels, key = { it.id }) { channel -> ChannelCard(channel) }

            item {
                SectionHeader(
                    title = "MÍDIA FALTANTE",
                    subtitle = if (state.missing.isEmpty()) "Nada pendente" else "${state.missing.size} item(ns)",
                    trailing = {
                        if (state.missing.isNotEmpty()) {
                            TeleVaultButton(
                                text = "Baixar tudo",
                                onClick = viewModel::retryAll,
                                variant = ButtonVariant.Ghost,
                                size = com.televault.ui.components.ButtonSize.Small,
                            )
                        }
                    },
                )
            }
            if (state.missing.isEmpty()) {
                item {
                    SubCard {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Icon(Icons.Default.CloudSync, contentDescription = null, tint = TeleVaultColors.Success)
                            Text("Todas as mídias estão em dia.", style = TeleVaultTypography.BodyMedium)
                        }
                    }
                }
            } else {
                items(state.missing, key = { it.id }) { media ->
                    MediaRow(media = media, onRetry = { viewModel.retryMedia(media.id) })
                }
            }

            item {
                RecentLogsCard(
                    logs = state.recentLogs,
                    hasSession = state.hasSession,
                    onOpenLogs = { onNavigate("logs") },
                )
            }

            item { Spacer(Modifier.height(8.dp)) }
        }
    }
}

/**
 * Card "Logs recentes" colapsável (deltas §5). Colapsado: só o header
 * (título 14sp/500 + subtítulo 12sp + chevron). Expandido: até [MAX_RECENT_LOGS]
 * linhas em mono 11sp com timestamp, chip de nível e mensagem.
 */
@Composable
private fun RecentLogsCard(logs: List<LogEntry>, hasSession: Boolean, onOpenLogs: () -> Unit) {
    // M5: com sessão real a lista é só dos eventos reais do ciclo; DemoData
    // fica restrito ao modo demo (sem sessão), nunca fingindo log de produção.
    val all = remember(logs, hasSession) {
        if (hasSession) logs.reversed() else DemoData.initialLogs().reversed()
    }
    var expanded by rememberSaveable { mutableStateOf(false) }
    val visible = visibleRecentLogs(all, expanded)
    SubCard {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable { expanded = !expanded },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        "Logs recentes",
                        style = TeleVaultTypography.TitleSmall,
                        color = TeleVaultColors.OnBackground,
                    )
                    Text(
                        "${all.size} eventos da última sincronização",
                        style = TeleVaultTypography.BodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Icon(
                    if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                    contentDescription = if (expanded) "Recolher logs recentes" else "Expandir logs recentes",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp),
                )
            }
            if (expanded && visible.isEmpty()) {
                Text(
                    "Nenhuma entrada recente.",
                    style = TeleVaultTypography.BodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            visible.forEach { entry ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        com.televault.ui.components.formatTime(entry.timestamp),
                        style = TeleVaultTypography.MonoSmall,
                        color = TeleVaultColors.Success,
                    )
                    StatusChip(
                        text = entry.level.tag(),
                        tone = when (entry.level) {
                            LogLevel.Ok -> Tone.Success
                            LogLevel.Info -> Tone.Primary
                            LogLevel.Warn -> Tone.Warning
                            LogLevel.Error -> Tone.Error
                        },
                    )
                    Text(
                        entry.message,
                        style = TeleVaultTypography.MonoSmall,
                        color = entry.level.toneColor(),
                        maxLines = 1,
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
            if (expanded) {
                TeleVaultButton(
                    text = "Ver logs",
                    onClick = onOpenLogs,
                    variant = ButtonVariant.Ghost,
                    size = com.televault.ui.components.ButtonSize.Small,
                )
            }
        }
    }
}

private const val MAX_RECENT_LOGS = 5

/** Regra do card colapsável: fechado = vazio; aberto = até 5 linhas. */
internal fun visibleRecentLogs(entries: List<LogEntry>, expanded: Boolean): List<LogEntry> =
    if (!expanded) emptyList() else entries.take(MAX_RECENT_LOGS)

private fun LogLevel.tag(): String = when (this) {
    LogLevel.Ok -> "OK"
    LogLevel.Info -> "INFO"
    LogLevel.Warn -> "WARN"
    LogLevel.Error -> "ERR"
}

private fun LogLevel.toneColor(): androidx.compose.ui.graphics.Color = when (this) {
    LogLevel.Ok -> TeleVaultColors.Success
    LogLevel.Info -> TeleVaultColors.AccentCyan
    LogLevel.Warn -> TeleVaultColors.Warning
    LogLevel.Error -> TeleVaultColors.Error
}

@Composable
private fun SyncHero(state: SyncViewModel.State, viewModel: SyncViewModel) {
    SubCard(padding = 24.dp, containerColor = TeleVaultColors.Surface) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            ProgressRing(
                progress = state.progress,
                // Hero: anel 120dp, stroke 10dp (deltas §5).
                size = 120.dp,
                stroke = 10.dp,
                color = when (state.status) {
                    SyncStatus.Error -> TeleVaultColors.Error
                    SyncStatus.Done -> TeleVaultColors.Success
                    else -> TeleVaultColors.AccentCyan
                },
                label = "${(state.progress * 100).toInt()}%",
                sublabel = when (state.status) {
                    SyncStatus.Syncing -> "sincronizando"
                    SyncStatus.Paused -> "pausada"
                    SyncStatus.Done -> "concluída"
                    SyncStatus.Error -> "com erros"
                    else -> "pronta"
                },
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                when (state.status) {
                    SyncStatus.Syncing -> StatusChip("Sincronizando", Tone.Primary)
                    SyncStatus.Paused -> StatusChip("Pausada", Tone.Warning)
                    SyncStatus.Done -> StatusChip("Concluída", Tone.Success)
                    SyncStatus.Error -> StatusChip("Erro", Tone.Error)
                    else -> StatusChip("Aguardando", Tone.Neutral)
                }
                if (state.verifying) StatusChip("Verificando", Tone.Info)
                if (state.truncated) StatusChip("Parcial", Tone.Warning)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                val running = state.status == SyncStatus.Syncing || state.status == SyncStatus.Paused
                TeleVaultButton(
                    text = when (state.status) {
                        SyncStatus.Syncing -> "Pausar"
                        SyncStatus.Paused -> "Retomar"
                        else -> "Sincronizar agora"
                    },
                    onClick = if (running) viewModel::pauseOrResume else viewModel::syncNow,
                    leadingIcon = if (state.status == SyncStatus.Syncing) Icons.Default.Pause else Icons.Default.PlayArrow,
                    modifier = Modifier.weight(1f),
                )
                if (running) {
                    TeleVaultButton(
                        text = "Cancelar",
                        onClick = viewModel::cancelSync,
                        variant = ButtonVariant.Outline,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
            state.error?.let { message ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = TeleVaultColors.Error, modifier = Modifier.size(16.dp))
                    Text(message, style = TeleVaultTypography.BodySmall, color = TeleVaultColors.Error)
                }
            }
            TeleVaultDivider()
            InfoRow("Última sincronização", state.lastSyncAt?.let { formatDate(it) } ?: "nunca")
            // P2: nada de numero inventado - byte real do indice quando há
            // sessao; sem dado, declara indisponivel.
            InfoRow(
                "Espaço remoto",
                state.remoteBytes?.let { formatBytes(it) } ?: "indisponível (sem sessão)",
            )
            InfoRow("Backend", "TDLib (MTProto)")
        }
    }
}

@Composable
private fun ChatCard(chat: SyncChat, expanded: Boolean, onToggle: () -> Unit) {
    SubCard(onClick = onToggle) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    modifier = Modifier.size(36.dp).clip(TeleVaultShapes.Small).background(TeleVaultColors.Tonal2),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Default.Folder, contentDescription = null, tint = TeleVaultColors.AccentCyan, modifier = Modifier.size(20.dp))
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(chat.title, style = TeleVaultTypography.TitleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${chat.mediaDone}/${chat.mediaCount} mídias",
                        style = TeleVaultTypography.BodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                StatusChip(
                    text = when (chat.status) {
                        SyncStatus.Syncing -> "Sync"
                        SyncStatus.Done -> "OK"
                        SyncStatus.Error -> "Erro"
                        SyncStatus.Pending -> "Pendente"
                        SyncStatus.Downloading -> "Baixando"
                        SyncStatus.Paused -> "Pausado"
                        SyncStatus.Idle -> "—"
                    },
                    tone = when (chat.status) {
                        SyncStatus.Done -> Tone.Success
                        SyncStatus.Error -> Tone.Error
                        SyncStatus.Syncing, SyncStatus.Downloading -> Tone.Primary
                        SyncStatus.Pending -> Tone.Warning
                        else -> Tone.Neutral
                    },
                )
                Icon(
                    if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp),
                )
            }
            LinearProgressIndicator(
                progress = { chat.progress },
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(TeleVaultShapes.Full),
                color = if (chat.status == SyncStatus.Error) TeleVaultColors.Error else TeleVaultColors.AccentCyan,
                trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
            )
            if (expanded) {
                TeleVaultDivider()
                InfoRow("Progresso", "${(chat.progress * 100).toInt()}%")
                InfoRow("Mídias", "${chat.mediaDone} de ${chat.mediaCount}")
                InfoRow("Última sync", formatDate(chat.lastSyncAt))
                chat.error?.let {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = TeleVaultColors.Error, modifier = Modifier.size(16.dp))
                        Text(it, style = TeleVaultTypography.BodySmall, color = TeleVaultColors.Error)
                    }
                }
            }
        }
    }
}

@Composable
private fun ChannelCard(channel: FolderChannel) {
    SubCard {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.Default.Folder, contentDescription = null, tint = TeleVaultColors.AccentMint, modifier = Modifier.size(20.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(channel.path, style = TeleVaultTypography.TitleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(formatBytes(channel.totalBytes), style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (channel.missing > 0) StatusChip("${channel.missing} faltando", Tone.Warning, icon = Icons.Default.WarningAmber)
            else StatusChip("Sincronizado", Tone.Success)
        }
    }
}

@Composable
private fun MediaRow(media: MissingMedia, onRetry: () -> Unit) {
    SubCard {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Column(modifier = Modifier.weight(1f)) {
                Text(media.name, style = TeleVaultTypography.BodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    "${media.chatTitle} • ${formatBytes(media.sizeBytes)}",
                    style = TeleVaultTypography.BodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (media.status == SyncStatus.Downloading) {
                Text("Baixando...", style = TeleVaultTypography.LabelSmall, color = MaterialTheme.colorScheme.primary)
            } else {
                IconButton(onClick = onRetry) {
                    Icon(
                        Icons.Default.Refresh,
                        contentDescription = "Baixar",
                        tint = if (media.status == SyncStatus.Error) TeleVaultColors.Error else MaterialTheme.colorScheme.primary,
                    )
                }
            }
        }
    }
}
