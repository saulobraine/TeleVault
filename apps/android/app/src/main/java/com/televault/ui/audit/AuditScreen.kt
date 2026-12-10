package com.televault.ui.audit

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.FactCheck
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.VerifiedUser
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.TeleVaultAdaptiveScaffold
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.EmptyState
import com.televault.ui.components.InfoRow
import com.televault.ui.components.SearchField
import com.televault.ui.components.StatusChip
import com.televault.ui.components.SubCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultDivider
import com.televault.ui.components.TeleVaultFilterChip
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.Tone
import com.televault.ui.components.formatDate
import com.televault.ui.model.AuditCategory
import com.televault.ui.model.AuditEvent
import com.televault.ui.model.AuditLevel
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultTypography
import com.televault.ui.theme.TeleVaultSpacing
import kotlinx.coroutines.launch

/** 06 — AuditScreen. Spec: 06-AuditScreen Spec. */
@Composable
fun AuditScreen(
    onNavigate: (String) -> Unit,
    viewModel: AuditViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(state.toast) {
        state.toast?.let { snackbar.showSnackbar(it); viewModel.consumeToast() }
    }

    val filtered = remember(state.events, state.categories, state.query, state.period) {
        filterEventsByPeriod(state.events, state.period, System.currentTimeMillis()).filter { event ->
            (state.categories.isEmpty() || event.category in state.categories) &&
                (state.query.isBlank() || event.message.contains(state.query, ignoreCase = true) || event.path?.contains(state.query, ignoreCase = true) == true)
        }
    }

    TeleVaultAdaptiveScaffold(
        currentRoute = "audit",
        onNavigate = onNavigate,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TeleVaultTopBar(
                title = "Auditoria",
                subtitle = "${filtered.size} evento(s)",
                actions = {
                    IconButton(onClick = {
                        clipboard.setText(AnnotatedString(viewModel.exportJson()))
                        scope.launch { snackbar.showSnackbar("JSON copiado") }
                    }) { Icon(Icons.Default.ContentCopy, contentDescription = "Copiar JSON") }
                    IconButton(onClick = viewModel::startSearch) { Icon(Icons.Default.Search, contentDescription = "Buscar") }
                },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding)) {
            VerifyBanner(state = state, onVerify = viewModel::verifyAll)

            if (state.searchActive) {
                Box(modifier = Modifier.fillMaxWidth().padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp)) {
                    SearchField(
                        query = state.query,
                        onQueryChange = viewModel::setQuery,
                        onClose = viewModel::stopSearch,
                        placeholder = "Buscar eventos",
                    )
                }
            }

            LazyRow(
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                item {
                    TeleVaultFilterChip(
                        label = "Todos",
                        selected = state.categories.isEmpty(),
                        onClick = viewModel::clearFilters,
                    )
                }
                items(AuditCategory.values().toList()) { category ->
                    TeleVaultFilterChip(
                        label = category.label(),
                        selected = category in state.categories,
                        onClick = { viewModel.toggleCategory(category) },
                    )
                }
                item {
                    Box(
                        modifier = Modifier
                            .padding(horizontal = 4.dp)
                            .width(1.dp)
                            .height(24.dp)
                            .background(MaterialTheme.colorScheme.outlineVariant),
                    )
                }
                items(AuditPeriod.entries) { period ->
                    TeleVaultFilterChip(
                        label = period.label,
                        selected = state.period == period,
                        onClick = { viewModel.setPeriod(period) },
                    )
                }
            }

            if (filtered.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    EmptyState(
                        icon = Icons.Default.FactCheck,
                        title = "Sem eventos",
                        description = "Nenhum registro bate com os filtros atuais.",
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(filtered, key = { it.id }) { event ->
                        AuditRow(
                            event = event,
                            expanded = state.selectedId == event.id,
                            onToggle = { viewModel.toggleSelected(event.id) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun VerifyBanner(state: AuditViewModel.State, onVerify: () -> Unit) {
    SubCard(containerColor = TeleVaultColors.Surface) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(
                    if (state.verified) Icons.Default.VerifiedUser else Icons.Default.Shield,
                    contentDescription = null,
                    tint = if (state.verified) TeleVaultColors.Success else TeleVaultColors.AccentCyan,
                    modifier = Modifier.size(22.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text("Cadeia de auditoria", style = TeleVaultTypography.TitleSmall)
                    Text(
                        if (state.verified) "Íntegra — 8.842 blocos verificados" else "HMAC + Merkle por bloco",
                        style = TeleVaultTypography.BodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (state.verified) StatusChip("Íntegra", Tone.Success)
            }
            if (state.verifying) {
                LinearProgressIndicator(
                    progress = { state.verifyProgress },
                    modifier = Modifier.fillMaxWidth().height(4.dp).clip(TeleVaultShapes.Full),
                    color = TeleVaultColors.AccentCyan,
                    trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                )
            } else {
                TeleVaultButton(
                    text = if (state.verified) "Verificar novamente" else "Verificar cadeia",
                    onClick = onVerify,
                    variant = ButtonVariant.Outline,
                    fullWidth = true,
                )
            }
        }
    }
}

@Composable
private fun AuditRow(event: AuditEvent, expanded: Boolean, onToggle: () -> Unit) {
    SubCard(onClick = onToggle) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(TeleVaultShapes.Small)
                        .background(event.level.color().copy(alpha = 0.14f))
                        .border(1.dp, event.level.color().copy(alpha = 0.4f), TeleVaultShapes.Small),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(event.level.icon(), contentDescription = null, tint = event.level.color(), modifier = Modifier.size(18.dp))
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(event.message, style = TeleVaultTypography.BodyMedium, maxLines = if (expanded) 4 else 2, overflow = TextOverflow.Ellipsis)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(event.level.label(), style = TeleVaultTypography.LabelSmall, color = event.level.color())
                        Text("•", style = TeleVaultTypography.LabelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(event.category.label(), style = TeleVaultTypography.LabelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text("•", style = TeleVaultTypography.LabelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(formatDate(event.timestamp), style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            if (expanded) {
                TeleVaultDivider()
                event.path?.let { InfoRow("Caminho", it, mono = true) }
                InfoRow("Bloco", "#${event.blockIndex}", mono = true)
                InfoRow("Arquivo", event.fileId, mono = true)
                InfoRow("Parte", "${event.partIndex}", mono = true)
                InfoRow("Offset", "${event.offset}", mono = true)
                InfoRow("Tamanho", "${event.length} B", mono = true)
                event.durationMs?.let { InfoRow("Duração", "${it} ms", mono = true) }
                InfoRow("HMAC", event.hmac, mono = true)
                InfoRow("Merkle root", event.merkleRoot, mono = true)
            }
        }
    }
}

private fun AuditLevel.color(): Color = when (this) {
    AuditLevel.Ok -> TeleVaultColors.Success
    AuditLevel.Info -> TeleVaultColors.AccentCyan
    AuditLevel.Warn -> TeleVaultColors.Warning
    AuditLevel.Error -> TeleVaultColors.Error
    AuditLevel.Critical -> TeleVaultColors.AuditCritical
}

private fun AuditLevel.icon(): ImageVector = when (this) {
    AuditLevel.Ok -> Icons.Default.VerifiedUser
    AuditLevel.Info -> Icons.Default.Info
    AuditLevel.Warn -> Icons.Default.WarningAmber
    AuditLevel.Error, AuditLevel.Critical -> Icons.Default.ErrorOutline
}

private fun AuditLevel.label(): String = when (this) {
    AuditLevel.Ok -> "OK"
    AuditLevel.Info -> "INFO"
    AuditLevel.Warn -> "WARN"
    AuditLevel.Error -> "ERRO"
    AuditLevel.Critical -> "CRÍTICO"
}

private fun AuditCategory.label(): String = when (this) {
    AuditCategory.Index -> "Índice"
    AuditCategory.Files -> "Arquivos"
    AuditCategory.Crypto -> "Cripto"
    AuditCategory.Network -> "Rede"
    AuditCategory.Error -> "Erros"
}
