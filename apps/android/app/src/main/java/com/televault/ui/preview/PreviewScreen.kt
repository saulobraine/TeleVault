package com.televault.ui.preview

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTransformGestures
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
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.InsertDriveFile
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PictureAsPdf
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.RotateRight
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.ZoomIn
import androidx.compose.material.icons.filled.ZoomOut
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.ErrorState
import com.televault.ui.components.InfoRow
import com.televault.ui.components.StatusChip
import com.televault.ui.components.SubCard
import com.televault.ui.components.Tone
import com.televault.ui.components.formatBytes
import com.televault.ui.components.formatDate
import com.televault.ui.components.formatDuration
import com.televault.ui.model.PreviewItem
import com.televault.ui.model.PreviewKind
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultTypography

/** 09 — PreviewScreen. Spec: 09-PreviewScreen Spec. */
@Composable
fun PreviewScreen(
    msgId: Long,
    name: String?,
    mime: String?,
    onClose: () -> Unit,
    viewModel: PreviewViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()

    LaunchedEffect(msgId, name, mime) {
        viewModel.load(msgId, name, mime)
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF000000)),
    ) {
        when {
            state.loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(color = TeleVaultColors.AccentCyan)
                    Text("Carregando prévia...", style = TeleVaultTypography.BodyMedium, color = TeleVaultColors.OnBackgroundSecondary)
                }
            }

            state.error != null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                ErrorState(message = state.error!!, onRetry = viewModel::retry)
            }

            state.item != null -> {
                PreviewChrome(
                    item = state.item!!,
                    state = state,
                    zoomIn = viewModel::zoomIn,
                    zoomOut = viewModel::zoomOut,
                    resetZoom = viewModel::resetZoom,
                    rotate = viewModel::rotate,
                    nextPage = viewModel::nextPage,
                    previousPage = viewModel::previousPage,
                    togglePlaying = viewModel::togglePlaying,
                    toggleChrome = viewModel::toggleChrome,
                    seek = viewModel::seek,
                    onClose = onClose,
                )
            }
        }
    }
}

@Composable
private fun PreviewChrome(
    item: PreviewItem,
    state: PreviewViewModel.State,
    zoomIn: () -> Unit,
    zoomOut: () -> Unit,
    resetZoom: () -> Unit,
    rotate: () -> Unit,
    nextPage: () -> Unit,
    previousPage: () -> Unit,
    togglePlaying: () -> Unit,
    toggleChrome: () -> Unit,
    seek: (Float) -> Unit,
    onClose: () -> Unit,
) {
    Column(modifier = Modifier.fillMaxSize()) {
        if (state.showChrome) {
            PreviewTopBar(item, onClose)
        }

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .pointerInput(Unit) {
                    // Wrap em gestures simples para zoom/rotação via um toque duplo seria ideal;
                    // aqui reproduzimos o maior valor visual: pan+zoom determinístico por controles.
                },
            contentAlignment = Alignment.Center,
        ) {
            PreviewCanvas(item = item, zoom = state.zoom, rotation = state.rotation, onClick = toggleChrome)
        }

        if (state.showChrome) {
            PreviewControls(
                item = item,
                state = state,
                zoomIn = zoomIn,
                zoomOut = zoomOut,
                resetZoom = resetZoom,
                rotate = rotate,
                nextPage = nextPage,
                previousPage = previousPage,
                togglePlaying = togglePlaying,
                seek = seek,
            )
        }
    }
}

@Composable
private fun PreviewTopBar(item: PreviewItem, onClose: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0xCC0A0E15))
            .systemBarsPadding()
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        IconButton(onClick = onClose) { Icon(Icons.Default.ArrowBack, contentDescription = "Fechar", tint = TeleVaultColors.OnBackground) }
        Column(modifier = Modifier.weight(1f)) {
            Text(item.name, style = TeleVaultTypography.TitleSmall, color = TeleVaultColors.OnBackground, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                "${formatBytes(item.sizeBytes)} • ${formatDate(item.date)}",
                style = TeleVaultTypography.BodySmall,
                color = TeleVaultColors.OnBackgroundSecondary,
            )
        }
        IconButton(onClick = {}) { Icon(Icons.Default.Share, contentDescription = "Compartilhar", tint = TeleVaultColors.OnBackground) }
        IconButton(onClick = {}) { Icon(Icons.Default.Download, contentDescription = "Baixar", tint = TeleVaultColors.OnBackground) }
    }
}

@Composable
private fun PreviewCanvas(item: PreviewItem, zoom: Float, rotation: Int, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .graphicsLayer(scaleX = zoom, scaleY = zoom, rotationZ = rotation.toFloat()),
        contentAlignment = Alignment.Center,
    ) {
        when (item.kind) {
            PreviewKind.Image -> Box(
                modifier = Modifier.fillMaxSize().clip(TeleVaultShapes.Small).background(TeleVaultColors.Tonal1),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Icon(Icons.Default.Image, contentDescription = null, tint = TeleVaultColors.AccentCyan, modifier = Modifier.size(96.dp))
                    Text("${item.width}×${item.height}", style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.OnBackgroundSecondary)
                    Text("Prévia decifrada localmente", style = TeleVaultTypography.BodySmall, color = TeleVaultColors.OnBackgroundTertiary)
                }
            }
            PreviewKind.Video -> VideoSurface(item)
            PreviewKind.Pdf -> PdfSurface(item)
            PreviewKind.Audio -> AudioSurface(item)
            PreviewKind.Other -> Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(Icons.Default.InsertDriveFile, contentDescription = null, tint = TeleVaultColors.OnBackgroundSecondary, modifier = Modifier.size(96.dp))
                Text("Sem prévia disponível", style = TeleVaultTypography.TitleSmall, color = TeleVaultColors.OnBackground)
            }
        }
    }
    // onClick mantido no contrato para alternar chrome via toque (futuro).
}

@Composable
private fun VideoSurface(item: PreviewItem) {
    Box(
        modifier = Modifier.fillMaxWidth().height(240.dp).clip(TeleVaultShapes.Medium).background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        Icon(Icons.Default.Movie, contentDescription = null, tint = TeleVaultColors.AccentCyan.copy(alpha = 0.35f), modifier = Modifier.size(120.dp))
    }
}

@Composable
private fun PdfSurface(item: PreviewItem) {
    Box(
        modifier = Modifier.fillMaxWidth().padding(24.dp).height(400.dp).clip(TeleVaultShapes.Small).background(Color.White.copy(alpha = 0.92f)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(Icons.Default.PictureAsPdf, contentDescription = null, tint = TeleVaultColors.Error, modifier = Modifier.size(72.dp))
    }
}

@Composable
private fun AudioSurface(item: PreviewItem) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(Icons.Default.MusicNote, contentDescription = null, tint = TeleVaultColors.AccentMint, modifier = Modifier.size(96.dp))
        Text(item.name, style = TeleVaultTypography.TitleSmall, color = TeleVaultColors.OnBackground)
    }
}

@Composable
private fun PreviewControls(
    item: PreviewItem,
    state: PreviewViewModel.State,
    zoomIn: () -> Unit,
    zoomOut: () -> Unit,
    resetZoom: () -> Unit,
    rotate: () -> Unit,
    nextPage: () -> Unit,
    previousPage: () -> Unit,
    togglePlaying: () -> Unit,
    seek: (Float) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0xCC0A0E15))
            .systemBarsPadding()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when (item.kind) {
            PreviewKind.Video, PreviewKind.Audio -> {
                Slider(value = state.progress, onValueChange = seek)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    IconButton(onClick = togglePlaying) {
                        Icon(
                            if (state.playing) Icons.Default.Pause else Icons.Default.PlayArrow,
                            contentDescription = if (state.playing) "Pausar" else "Reproduzir",
                            tint = TeleVaultColors.AccentCyan,
                            modifier = Modifier.size(32.dp),
                        )
                    }
                    Text(formatDuration((item.durationSeconds * state.progress).toLong()), style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.OnBackgroundSecondary)
                    Spacer(Modifier.weight(1f))
                    Text(formatDuration(item.durationSeconds), style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.OnBackgroundSecondary)
                }
            }
            PreviewKind.Pdf -> {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    IconButton(onClick = previousPage, enabled = state.page > 1) { Icon(Icons.Default.ChevronLeft, contentDescription = "Página anterior", tint = TeleVaultColors.OnBackground) }
                    Text("Página ${state.page} de ${item.pages}", style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.OnBackground)
                    IconButton(onClick = nextPage, enabled = state.page < item.pages) { Icon(Icons.Default.ChevronRight, contentDescription = "Próxima página", tint = TeleVaultColors.OnBackground) }
                }
            }
            else -> {}
        }

        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            IconButton(onClick = zoomOut) { Icon(Icons.Default.ZoomOut, contentDescription = "Menos zoom", tint = TeleVaultColors.OnBackground) }
            Text("${(state.zoom * 100).toInt()}%", style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.OnBackgroundSecondary)
            IconButton(onClick = zoomIn) { Icon(Icons.Default.ZoomIn, contentDescription = "Mais zoom", tint = TeleVaultColors.OnBackground) }
            IconButton(onClick = rotate) { Icon(Icons.Default.RotateRight, contentDescription = "Girar", tint = TeleVaultColors.OnBackground) }
            Spacer(Modifier.weight(1f))
            StatusChip(item.kind.label(), kindTone(item.kind))
            IconButton(onClick = resetZoom) { Text("100%", style = TeleVaultTypography.LabelSmall, color = TeleVaultColors.AccentCyan) }
        }
    }
}

private fun PreviewKind.label(): String = when (this) {
    PreviewKind.Image -> "Imagem"
    PreviewKind.Video -> "Vídeo"
    PreviewKind.Pdf -> "PDF"
    PreviewKind.Audio -> "Áudio"
    PreviewKind.Other -> "Arquivo"
}

private fun kindTone(kind: PreviewKind): Tone = when (kind) {
    PreviewKind.Image -> Tone.Primary
    PreviewKind.Video -> Tone.Info
    PreviewKind.Pdf -> Tone.Error
    PreviewKind.Audio -> Tone.Success
    PreviewKind.Other -> Tone.Neutral
}
