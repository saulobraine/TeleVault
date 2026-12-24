package com.televault.ui.transfers

import androidx.compose.foundation.background
import androidx.compose.foundation.selection.selectable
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
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.DeleteSweep
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.TeleVaultAdaptiveScaffold
import com.televault.ui.components.EmptyState
import com.televault.ui.components.InfoRow
import com.televault.ui.components.StatusChip
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultDivider
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.Tone
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.rememberSwipeToDismissBoxState
import com.televault.ui.components.formatBytes
import com.televault.ui.components.formatDuration
import com.televault.ui.components.formatSpeed
import com.televault.ui.components.formatDuration
import com.televault.ui.components.formatSpeed
import com.televault.ui.model.TransferDirection
import com.televault.ui.model.TransferItem
import com.televault.ui.model.TransferPhaseUi
import com.televault.ui.model.TransferStatus
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultTypography
import com.televault.ui.theme.TeleVaultSpacing

/** 05 — TransfersScreen. Spec: 05-TransfersScreen Spec. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TransfersScreen(
    onNavigate: (String) -> Unit,
    viewModel: TransfersViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }

    // A5: um único canal de snackbar (undo > toast) — dois LaunchedEffect
    // disputando o mesmo SnackbarHostState cancelavam a mensagem um do outro.
    LaunchedEffect(state.removed?.id, state.toast) {
        val pendingUndo = state.removed
        if (pendingUndo != null) {
            snackbar.currentSnackbarData?.dismiss()
            val result = snackbar.showSnackbar(
                message = "${pendingUndo.name} removido",
                actionLabel = "Desfeito",
                duration = androidx.compose.material3.SnackbarDuration.Long,
            )
            if (result == androidx.compose.material3.SnackbarResult.ActionPerformed) {
                viewModel.undoRemove()
            } else {
                viewModel.consumeUndo()
            }
            return@LaunchedEffect
        }
        state.toast?.let {
            snackbar.currentSnackbarData?.dismiss()
            snackbar.showSnackbar(it)
            viewModel.consumeToast()
        }
    }

    val tabs = listOf(
        "Enviando" to state.uploading,
        "Baixando" to state.downloading,
        "Concluídos" to state.completed,
        "Erros" to state.errors,
    )

    TeleVaultAdaptiveScaffold(
        currentRoute = "transfers",
        onNavigate = onNavigate,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TeleVaultTopBar(
                title = "Transferências",
                subtitle = "${state.uploading.size + state.downloading.size} ativa(s)",
                actions = {
                    if (state.completed.isNotEmpty()) {
                        IconButton(onClick = viewModel::clearCompleted) {
                            Icon(Icons.Default.DeleteSweep, contentDescription = "Limpar concluídos")
                        }
                    }
                    IconButton(onClick = {}) { Icon(Icons.Default.Tune, contentDescription = "Filtros") }
                    // Acionador TEMP/demo P0-1: enfileira upload temporario
                    // p/ exercitar fases criptografando->enviando no device.
                    IconButton(onClick = { viewModel.enqueueDemoUpload() }) {
                        Icon(Icons.Default.CloudUpload, contentDescription = "Enviar arquivo de teste")
                    }
                },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding)) {
            // Abas com contagem em badge pill (deltas §6) — layout próprio em
            // 4 colunas iguais: o rótulo nunca trunca ("Concluídos" inteiro) e
            // o badge fica ao lado com o dígito sempre visível (P2 Sentinel).
            TransferTabs(
                tabs = tabs,
                selectedIndex = state.tab,
                onSelect = viewModel::selectTab,
            )
            val list = tabs.getOrNull(state.tab)?.second.orEmpty()
            if (list.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    EmptyState(
                        icon = Icons.Default.ArrowUpward,
                        title = "Nada por aqui",
                        description = "Sem transferências nesta aba no momento.",
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(TeleVaultSpacing.ScreenPadding),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(list, key = { it.id }) { transfer ->
                        val swipeAction = transferSwipeAction(transfer.status)
                        val dismissState = rememberSwipeToDismissBoxState(
                            confirmValueChange = { value ->
                                if (value == SwipeToDismissBoxValue.StartToEnd) {
                                    when (swipeAction) {
                                        TransferSwipeAction.PauseOrResume -> viewModel.pauseOrResume(transfer.id)
                                        TransferSwipeAction.Retry -> viewModel.retry(transfer.id)
                                        TransferSwipeAction.Remove -> viewModel.remove(transfer.id)
                                    }
                                }
                                false
                            },
                        )
                        SwipeToDismissBox(
                            state = dismissState,
                            backgroundContent = { SwipeActionBackground(action = swipeAction) },
                        ) {
                        TransferCard(
                            transfer = transfer,
                            expanded = state.expandedId == transfer.id,
                            onToggle = { viewModel.toggleExpanded(transfer.id) },
                            onPauseResume = { viewModel.pauseOrResume(transfer.id) },
                            onCancel = { viewModel.cancel(transfer.id) },
                            onRetry = { viewModel.retry(transfer.id) },
                            onRemove = { viewModel.remove(transfer.id) },
                        )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TransferCard(
    transfer: TransferItem,
    expanded: Boolean,
    onToggle: () -> Unit,
    onPauseResume: () -> Unit,
    onCancel: () -> Unit,
    onRetry: () -> Unit,
    onRemove: () -> Unit,
) {
    SubCard(onClick = onToggle) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                // Anel circular 48dp com % no centro (deltas §6).
                Box(modifier = Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(
                        progress = { transfer.progress },
                        modifier = Modifier.fillMaxSize(),
                        strokeWidth = 4.dp,
                        color = when (transfer.status) {
                            TransferStatus.Failed -> TeleVaultColors.Error
                            TransferStatus.Completed -> TeleVaultColors.Success
                            TransferStatus.Paused, TransferStatus.Cancelled -> TeleVaultColors.Warning
                            else -> TeleVaultColors.AccentCyan
                        },
                        trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                    )
                    Text(
                        "${(transfer.progress * 100).toInt()}%",
                        style = TeleVaultTypography.MonoSmall,
                        color = TeleVaultColors.OnBackground,
                        maxLines = 1,
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(transfer.name, style = TeleVaultTypography.TitleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${formatBytes((transfer.totalBytes * transfer.progress).toLong())} de ${formatBytes(transfer.totalBytes)}",
                        style = TeleVaultTypography.BodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    // Linha de métricas mono 11sp: velocidade · ETA · % (deltas §6).
                    Text(
                        transferMetrics(transfer),
                        style = TeleVaultTypography.MonoSmall,
                        color = MaterialTheme.colorScheme.primary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                StatusChip(
                    text = when {
                        transfer.phase == TransferPhaseUi.Encrypting -> "Criptografando"
                        transfer.status == TransferStatus.Active -> "Ativo"
                        transfer.status == TransferStatus.Queued -> "Fila"
                        transfer.status == TransferStatus.Paused -> "Pausado"
                        transfer.status == TransferStatus.Completed -> "OK"
                        transfer.status == TransferStatus.Failed -> "Falha"
                        transfer.status == TransferStatus.Cancelled -> "Cancelado"
                        else -> "Ativo"
                    },
                    tone = when (transfer.status) {
                        TransferStatus.Active -> Tone.Primary
                        TransferStatus.Completed -> Tone.Success
                        TransferStatus.Failed -> Tone.Error
                        TransferStatus.Paused, TransferStatus.Queued -> Tone.Warning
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
                progress = { transfer.progress },
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(TeleVaultShapes.Full),
                color = when (transfer.status) {
                    TransferStatus.Failed -> TeleVaultColors.Error
                    TransferStatus.Completed -> TeleVaultColors.Success
                    else -> TeleVaultColors.AccentCyan
                },
                trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
            )
            if (expanded) {
                TeleVaultDivider()
                InfoRow("Partes", "${transfer.partsDone}/${transfer.partsTotal}")
                InfoRow("Velocidade", if (transfer.status == TransferStatus.Active) formatSpeed(transfer.speedBytesPerSecond) else "—")
                InfoRow("Restante", formatDuration(transfer.etaSeconds))
                transfer.error?.let {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = TeleVaultColors.Error, modifier = Modifier.size(16.dp))
                        Text(it, style = TeleVaultTypography.BodySmall, color = TeleVaultColors.Error)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    when (transfer.status) {
                        TransferStatus.Active, TransferStatus.Paused -> {
                            IconButton(onClick = onPauseResume) {
                                Icon(
                                    if (transfer.status == TransferStatus.Active) Icons.Default.Pause else Icons.Default.PlayArrow,
                                    contentDescription = "Pausar/Retomar",
                                )
                            }
                            IconButton(onClick = onCancel) { Icon(Icons.Default.Cancel, contentDescription = "Cancelar") }
                        }
                        TransferStatus.Failed -> {
                            IconButton(onClick = onRetry) { Icon(Icons.Default.Refresh, contentDescription = "Tentar novamente") }
                            IconButton(onClick = onRemove) { Icon(Icons.Default.Cancel, contentDescription = "Remover") }
                        }
                        TransferStatus.Completed -> {
                            Icon(Icons.Default.CheckCircle, contentDescription = null, tint = TeleVaultColors.Success, modifier = Modifier.size(20.dp))
                            Spacer(Modifier.weight(1f))
                            IconButton(onClick = onRemove) { Icon(Icons.Default.Cancel, contentDescription = "Remover") }
                        }
                        else -> {}
                    }
                }
            }
        }
    }
}

private const val TAB_UNDERLINE_DP = 3

/**
 * Barra de abas do frame 05: 4 colunas iguais, label LabelSmall 11sp (sem
 * ellipsis), badge pill #31353D com o dígito em mono, underline 3dp ciano na
 * aba ativa. Substitui o TabRow do M3, cujo padding interno de 16dp por aba
 * espremia "Concluídos" + badge em telas de 412dp.
 */
@Composable
private fun TransferTabs(
    tabs: List<Pair<String, List<TransferItem>>>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
) {
    Column(modifier = Modifier.fillMaxWidth()) {
        Row(modifier = Modifier.fillMaxWidth()) {
            tabs.forEachIndexed { index, (label, list) ->
                val selected = index == selectedIndex
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .selectable(
                            selected = selected,
                            role = Role.Tab,
                            onClick = { onSelect(index) },
                        ),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .padding(horizontal = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = label,
                            style = TeleVaultTypography.LabelSmall,
                            color = if (selected) TeleVaultColors.AccentCyan else TeleVaultColors.OnBackgroundSecondary,
                            maxLines = 1,
                            softWrap = false,
                        )
                        if (list.isNotEmpty()) {
                            TabCountBadge(count = list.size)
                        }
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(TAB_UNDERLINE_DP.dp)
                            .background(if (selected) TeleVaultColors.AccentCyan else Color.Transparent),
                    )
                }
            }
        }
        TeleVaultDivider()
    }
}

@Composable
private fun TabCountBadge(count: Int) {
    Box(
        modifier = Modifier
            .clip(TeleVaultShapes.Full)
            .background(MaterialTheme.colorScheme.surfaceContainerHighest)
            .padding(horizontal = 5.dp, vertical = 1.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = count.toString(),
            style = TeleVaultTypography.MonoSmall,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            softWrap = false,
        )
    }
}

/**
 * Linha de métricas do card (deltas §6): mono 11sp
 * "2,4 MB/s · 3 min 12s · 66%". Item inativo/pausado usa "-- · -- · N%".
 */
internal fun transferMetrics(transfer: TransferItem): String {
    val percent = "${(transfer.progress * 100).toInt()}%"
    if (transfer.status != TransferStatus.Active) return "-- · -- · $percent"
    return "${formatSpeed(transfer.speedBytesPerSecond)} · ${formatDuration(transfer.etaSeconds)} · $percent"
}

@Composable
private fun SwipeActionBackground(action: TransferSwipeAction) {
    val icon = when (action) {
        TransferSwipeAction.PauseOrResume -> Icons.Default.Pause
        TransferSwipeAction.Retry -> Icons.Default.Refresh
        TransferSwipeAction.Remove -> Icons.Default.Cancel
    }
    val label = when (action) {
        TransferSwipeAction.PauseOrResume -> "Pausar/retomar"
        TransferSwipeAction.Retry -> "Tentar novamente"
        TransferSwipeAction.Remove -> "Remover"
    }
    val color = when (action) {
        TransferSwipeAction.PauseOrResume -> TeleVaultColors.Warning
        TransferSwipeAction.Retry -> TeleVaultColors.AccentCyan
        TransferSwipeAction.Remove -> TeleVaultColors.Error
    }
    Box(
        modifier = Modifier
            .fillMaxSize()
            .clip(TeleVaultShapes.Medium)
            .background(color.copy(alpha = 0.18f))
            .padding(horizontal = TeleVaultSpacing.ScreenPadding),
        contentAlignment = Alignment.CenterStart,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(icon, contentDescription = label, tint = color, modifier = Modifier.size(20.dp))
            Text(label, style = TeleVaultTypography.LabelLarge, color = color)
        }
    }
}
