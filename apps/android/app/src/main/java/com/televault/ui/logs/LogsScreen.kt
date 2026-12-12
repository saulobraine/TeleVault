package com.televault.ui.logs

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.border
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
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.DeleteSweep
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.EmptyState
import com.televault.ui.components.SearchField
import com.televault.ui.components.TeleVaultFilterChip
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.ToggleRow
import com.televault.ui.components.formatTime
import com.televault.ui.model.LogEntry
import com.televault.ui.model.LogLevel
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultTypography
import com.televault.ui.theme.TeleVaultSpacing
import kotlinx.coroutines.launch

/** 07 — LogsScreen. Spec: 07-LogsScreen Spec. */
@Composable
fun LogsScreen(
    onBack: () -> Unit,
    viewModel: LogsViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val clipboard = LocalClipboardManager.current
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()

    val visible = state.visible

    LaunchedEffect(visible.size, state.autoScroll) {
        if (state.autoScroll && visible.isNotEmpty()) {
            listState.animateScrollToItem(visible.lastIndex)
        }
    }

    Scaffold(
        containerColor = TeleVaultColors.Background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TeleVaultTopBar(
                title = "Logs",
                subtitle = "${visible.size} entradas • ${if (state.paused) "pausado" else "ao vivo"}",
                onBack = onBack,
                actions = {
                    IconButton(onClick = { viewModel.togglePaused() }) {
                        Icon(
                            if (state.paused) Icons.Default.PlayArrow else Icons.Default.Pause,
                            contentDescription = if (state.paused) "Retomar" else "Pausar",
                        )
                    }
                    IconButton(onClick = {
                        clipboard.setText(AnnotatedString(viewModel.exportText()))
                        scope.launch { snackbar.showSnackbar("Logs copiados") }
                    }) { Icon(Icons.Default.ContentCopy, contentDescription = "Copiar") }
                    IconButton(onClick = viewModel::clear) { Icon(Icons.Default.DeleteSweep, contentDescription = "Limpar") }
                    IconButton(onClick = viewModel::startSearch) { Icon(Icons.Default.Search, contentDescription = "Buscar") }
                },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding)) {
            if (state.searchActive) {
                Box(modifier = Modifier.fillMaxWidth().padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp)) {
                    SearchField(
                        query = state.query,
                        onQueryChange = viewModel::setQuery,
                        onClose = viewModel::stopSearch,
                        placeholder = "Filtrar por mensagem ou tag",
                    )
                }
            }

            Box(modifier = Modifier.fillMaxWidth().padding(TeleVaultSpacing.ScreenPadding)) {
                ToggleRow(
                    title = "Auto",
                    subtitle = "Rolar para a última entrada",
                    checked = state.autoScroll,
                    onCheckedChange = viewModel::setAutoScroll,
                )
            }

            LazyRow(
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(LogLevel.values().toList()) { level ->
                    TeleVaultFilterChip(
                        label = level.label(),
                        selected = level in state.levels,
                        onClick = { viewModel.toggleLevel(level) },
                    )
                }
            }

            if (visible.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    EmptyState(
                        icon = Icons.Default.Terminal,
                        title = "Sem logs",
                        description = "Nada para exibir com os filtros atuais.",
                    )
                }
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    items(visible, key = { it.id }) { log ->
                        LogLine(log)
                    }
                }
            }
        }
    }
}

@Composable
private fun LogLine(log: LogEntry) {
    var expanded by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TeleVaultShapes.Small)
            .background(TeleVaultColors.Tonal1)
            .clickable { expanded = !expanded }
            // Alvo de toque 48dp (residual <48dp §30): linhas curtas de log
            // mediam ~26dp; altura minima sem mudar o layout visual aprovado.
            .heightIn(min = 48.dp)
            .padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = TeleVaultSpacing.Space2),
    ) {
        Row(
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(formatTime(log.timestamp), style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Box(
                modifier = Modifier
                    .width(56.dp)
                    .clip(TeleVaultShapes.Small)
                    .background(log.level.color().copy(alpha = 0.16f))
                    .border(1.dp, log.level.color().copy(alpha = 0.4f), TeleVaultShapes.Small)
                    .padding(vertical = 1.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(log.level.label(), style = TeleVaultTypography.LabelSmall, color = log.level.color())
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    log.message,
                    style = TeleVaultTypography.BodySmall.copy(fontFamily = TeleVaultTypography.FontFamilyMono),
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    "${log.tag} • ${log.thread}",
                    style = TeleVaultTypography.MonoSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(
                if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                contentDescription = if (expanded) "Recolher entrada" else "Expandir entrada",
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp),
            )
        }
        if (expanded) {
            Spacer(Modifier.height(6.dp))
            Text(
                "id " + log.id + " • " + log.tag + " • " + log.thread + " • " + formatTime(log.timestamp),
                style = TeleVaultTypography.MonoSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            log.stackTrace?.let { stack ->
                Text(stack, style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.onSurface)
            }
        }
    }
}

private fun LogLevel.color(): Color = when (this) {
    LogLevel.Ok -> TeleVaultColors.Success
    LogLevel.Info -> TeleVaultColors.AccentCyan
    LogLevel.Warn -> TeleVaultColors.Warning
    LogLevel.Error -> TeleVaultColors.Error
}

private fun LogLevel.label(): String = when (this) {
    LogLevel.Ok -> "OK"
    LogLevel.Info -> "INFO"
    LogLevel.Warn -> "WARN"
    LogLevel.Error -> "ERRO"
}
