package com.televault.ui.preview

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import com.google.android.exoplayer2.MediaItem
import com.google.android.exoplayer2.Player
import com.google.android.exoplayer2.ExoPlayer
import com.google.android.exoplayer2.ui.AspectRatioFrameLayout
import com.google.android.exoplayer2.ui.PlayerView
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.ui.layout.ContentScale
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreVert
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
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.DemoFileActions
import com.televault.ui.components.ErrorState
import com.televault.ui.components.SafeName
import com.televault.ui.components.TeleVaultButton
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
import com.televault.ui.theme.TeleVaultSpacing

/** 09 — PreviewScreen. Spec: 09-PreviewScreen Spec. */
@Composable
fun PreviewScreen(
    msgId: Long,
    name: String?,
    mime: String?,
    part: Long = 0,
    onClose: () -> Unit,
    // N3: parâmetro obrigatório — o default `= onClose` escondia um no-op.
    onOpenDrive: () -> Unit,
    viewModel: PreviewViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current

    LaunchedEffect(msgId, name, mime, part) {
        viewModel.load(msgId, name, mime, part)
    }

    fun shareItem(item: PreviewItem) {
        DemoFileActions.share(context, materializeDemoFile(context, item), item.mimeType)
    }

    fun downloadItem(item: PreviewItem) {
        val saved = DemoFileActions.download(context, materializeDemoFile(context, item))
        scope.launch { snackbar.showSnackbar("Download concluído: " + saved.name) }
    }

    fun copyMsgId(item: PreviewItem) {
        clipboard.setText(AnnotatedString(item.msgId.toString()))
        scope.launch { snackbar.showSnackbar("MsgId copiado") }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(TeleVaultColors.PreviewBackground),
    ) {
        SnackbarHost(
            hostState = snackbar,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 96.dp),
        )
        when {
            state.loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(color = TeleVaultColors.AccentCyan)
                    Text("Carregando prévia...", style = TeleVaultTypography.BodyMedium, color = TeleVaultColors.OnBackgroundSecondary)
                }
            }

            state.error != null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                ErrorState(message = state.error ?: "erro desconhecido", onRetry = viewModel::retry)
            }

            state.item != null -> {
                val previewItem = state.item ?: return@Box
                PreviewChrome(
                    item = previewItem,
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
                    onPinch = { dx, dy, factor -> viewModel.panBy(dx, dy); viewModel.pinchZoom(factor) },
                    onDoubleTap = viewModel::toggleDoubleTapZoom,
                    onShare = { shareItem(previewItem) },
                    onDownload = { downloadItem(previewItem) },
                    onCopyMsgId = { copyMsgId(previewItem) },
                    onClose = onClose,
                    onOpenDrive = onOpenDrive,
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
    onPinch: (Float, Float, Float) -> Unit,
    onDoubleTap: () -> Unit,
    onShare: () -> Unit,
    onDownload: () -> Unit,
    onCopyMsgId: () -> Unit,
    onClose: () -> Unit,
    onOpenDrive: () -> Unit,
) {
    var showInfo by remember { mutableStateOf(false) }
    Column(modifier = Modifier.fillMaxSize()) {
        if (state.showChrome) {
            PreviewTopBar(
                item = item,
                onClose = onClose,
                onInfo = { showInfo = true },
                onShare = onShare,
                onDownload = onDownload,
            )
        }

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = { toggleChrome() },
                        // Duplo toque: 2× / reset (deltas §10).
                        onDoubleTap = { onDoubleTap() },
                    )
                }
                .pointerInput(Unit) {
                    detectTransformGestures { _, pan, zoomChange, _ ->
                        onPinch(pan.x, pan.y, zoomChange)
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            PreviewCanvas(item = item, state = state, onClick = toggleChrome)
        }

        if (showInfo) {
            // Dialog "Informações" (deltas §10) — MsgId mono ciano copiável.
            androidx.compose.material3.AlertDialog(
                onDismissRequest = { showInfo = false },
                title = { Text("Informações", style = TeleVaultTypography.TitleMedium) },
                text = { PreviewInfoCard(item, state, onCopyMsgId) },
                confirmButton = {
                    TeleVaultButton(
                        text = "Abrir no Drive",
                        // M7: fecha o dialog e navega ao Drive de verdade.
                        onClick = { showInfo = false; onOpenDrive() },
                    )
                },
                dismissButton = {
                    TeleVaultButton(
                        text = "Copiar MsgId",
                        onClick = onCopyMsgId,
                        variant = ButtonVariant.Outline,
                    )
                },
                containerColor = TeleVaultColors.Surface,
                shape = TeleVaultShapes.Medium,
            )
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

/** Botão circular 36dp do chrome (topbar/toolbar), alvo de toque 48dp. */
@Composable
private fun ChromeIcon(icon: ImageVector, description: String, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .size(48.dp)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(TeleVaultShapes.Full)
                .background(TeleVaultColors.Tonal3),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = description, tint = TeleVaultColors.OnBackground, modifier = Modifier.size(18.dp))
        }
    }
}

/**
 * Topbar overlay (deltas §10): bg #31353D α85%, altura 40dp, close ✕,
 * título 13–14sp ellipsis, share ⤴, download ↓, mais ⋮ (Info).
 */
@Composable
private fun PreviewTopBar(
    item: PreviewItem,
    onClose: () -> Unit,
    onInfo: () -> Unit,
    onShare: () -> Unit,
    onDownload: () -> Unit,
) {
    var moreOpen by remember { mutableStateOf(false) }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(TeleVaultColors.Tonal4.copy(alpha = 0.85f))
            .systemBarsPadding()
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        ChromeIcon(Icons.Default.Close, "Fechar", onClose)
        Text(
            item.name,
            style = TeleVaultTypography.BodyMedium,
            color = TeleVaultColors.OnBackground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        ChromeIcon(Icons.Default.Share, "Compartilhar", onShare)
        ChromeIcon(Icons.Default.Download, "Baixar", onDownload)
        Box {
            ChromeIcon(Icons.Default.MoreVert, "Mais opções", { moreOpen = true })
            androidx.compose.material3.DropdownMenu(
                expanded = moreOpen,
                onDismissRequest = { moreOpen = false },
                containerColor = TeleVaultColors.Surface,
                shape = TeleVaultShapes.Medium,
            ) {
                androidx.compose.material3.DropdownMenuItem(
                    text = { Text("Informações", style = TeleVaultTypography.BodyMedium) },
                    onClick = { moreOpen = false; onInfo() },
                )
            }
        }
    }
}

@Composable
private fun PreviewCanvas(item: PreviewItem, state: PreviewViewModel.State, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .graphicsLayer(
                scaleX = state.zoom,
                scaleY = state.zoom,
                rotationZ = state.rotation.toFloat(),
                translationX = state.panX,
                translationY = state.panY,
            ),
        contentAlignment = Alignment.Center,
    ) {
        when (item.kind) {
            PreviewKind.Image -> ImageSurface(item)
            PreviewKind.Video -> VideoSurface(item, playing = state.playing, seekRequest = state.progress)
            PreviewKind.Pdf -> PdfSurface(item, page = state.page)
            PreviewKind.Audio -> AudioSurface(item, playing = state.playing, seekRequest = state.progress)
            PreviewKind.Other -> Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(Icons.Default.InsertDriveFile, contentDescription = null, tint = TeleVaultColors.OnBackgroundSecondary, modifier = Modifier.size(96.dp))
                Text("Sem prévia disponível", style = TeleVaultTypography.TitleSmall, color = TeleVaultColors.OnBackground)
            }
        }
    }
}

private const val MAX_PREVIEW_SIDE = 2048

/**
 * Decode em duas passadas com `inSampleSize` (M10): nunca carrega um bitmap
 * maior que [maxSide] no maior eixo — o preview cabe na tela, não na memória.
 */
private fun decodeSampledAsset(context: Context, asset: String, maxSide: Int): android.graphics.Bitmap? {
    val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
    context.assets.open(asset).use { stream ->
        android.graphics.BitmapFactory.decodeStream(stream, null, bounds)
    }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / sample > maxSide) sample *= 2
    val options = android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }
    return context.assets.open(asset).use { stream ->
        android.graphics.BitmapFactory.decodeStream(stream, null, options)
    }
}

/**
 * Superfície de imagem real (deltas §10): bitmap decifrado localmente
 * (asset demo.png no modo demo), fundo preto radius 8dp.
 */
@Composable
private fun ImageSurface(item: PreviewItem) {
    val context = LocalContext.current
    var bitmap by remember(item.msgId) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    LaunchedEffect(item.msgId) {
        bitmap = withContext(Dispatchers.IO) {
            runCatching {
                // M10: decode com inSampleSize limitado a 2048px (nunca full-size).
                decodeSampledAsset(context, "demo.png", MAX_PREVIEW_SIDE)?.asImageBitmap()
            }.getOrNull()
        }
    }
    Box(
        modifier = Modifier
            .fillMaxSize()
            .clip(TeleVaultShapes.Medium)
            .background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = "Imagem decifrada localmente: ${item.name}",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Fit,
            )
            return@Box
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(Icons.Default.Image, contentDescription = null, tint = TeleVaultColors.AccentCyan, modifier = Modifier.size(96.dp))
            Text("${item.width}×${item.height}", style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.OnBackgroundSecondary)
            Text("Prévia decifrada localmente", style = TeleVaultTypography.BodySmall, color = TeleVaultColors.OnBackgroundTertiary)
        }
    }
}

@Composable
private fun VideoSurface(item: PreviewItem, playing: Boolean, seekRequest: Float) {
    val context = LocalContext.current
    var failed by remember { mutableStateOf(false) }
    val player = remember {
        ExoPlayer.Builder(context).build().apply {
            setMediaItem(MediaItem.fromUri(Uri.parse("asset:///demo.mp4")))
            prepare()
            addListener(object : Player.Listener {
                override fun onPlayerError(error: com.google.android.exoplayer2.PlaybackException) {
                    failed = true
                }
            })
        }
    }
    LaunchedEffect(playing) {
        if (playing) player.play() else player.pause()
    }
    LaunchedEffect(seekRequest) {
        val duration = player.duration
        if (duration > 0) player.seekTo((seekRequest * duration).toLong())
    }
    DisposableEffect(Unit) {
        onDispose { player.release() }
    }
    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        if (failed) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Icon(Icons.Default.Movie, contentDescription = null, tint = TeleVaultColors.AccentCyan.copy(alpha = 0.35f), modifier = Modifier.size(96.dp))
                Text(
                    "ExoPlayer: mídia demo indisponível neste aparelho",
                    style = TeleVaultTypography.BodySmall,
                    color = TeleVaultColors.OnBackgroundSecondary,
                )
            }
        } else {
            AndroidView(
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        this.player = player
                        useController = false
                        resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                    }
                },
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
private fun PdfSurface(item: PreviewItem, page: Int) {
    val context = LocalContext.current
    var bitmap by remember { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(page) {
        failed = false
        val rendered = withContext(Dispatchers.IO) {
            runCatching {
                val cacheFile = File(context.cacheDir, "demo.pdf")
                if (!cacheFile.exists()) {
                    context.assets.open("demo.pdf").use { input -> cacheFile.outputStream().use { input.copyTo(it) } }
                }
                var result: Bitmap? = null
                ParcelFileDescriptor.open(cacheFile, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd ->
                    PdfRenderer(pfd).use { renderer ->
                        val index = (page - 1).coerceIn(0, renderer.pageCount - 1)
                        renderer.openPage(index).use { pdfPage ->
                            val bmp = Bitmap.createBitmap(1224, 1584, Bitmap.Config.ARGB_8888)
                            Canvas(bmp).drawColor(android.graphics.Color.WHITE)
                            pdfPage.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            result = bmp
                        }
                    }
                }
                result
            }.getOrNull()
        }
        if (rendered != null) {
            bitmap = rendered.asImageBitmap()
        } else {
            failed = true
        }
    }
    Box(modifier = Modifier.fillMaxSize().padding(TeleVaultSpacing.ScreenPadding), contentAlignment = Alignment.Center) {
        when {
            failed -> Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Icon(Icons.Default.PictureAsPdf, contentDescription = null, tint = TeleVaultColors.Error, modifier = Modifier.size(72.dp))
                Text(
                    "PdfRenderer: documento demo inválido",
                    style = TeleVaultTypography.BodySmall,
                    color = TeleVaultColors.OnBackgroundSecondary,
                )
            }
            bitmap != null -> Image(
                bitmap = bitmap ?: return@Box,
                contentDescription = "Página " + page + " do PDF",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Fit,
            )
            else -> CircularProgressIndicator(color = TeleVaultColors.AccentCyan)
        }
    }
}

@Composable
private fun AudioSurface(item: PreviewItem, playing: Boolean, seekRequest: Float) {
    val context = LocalContext.current
    val player = remember {
        ExoPlayer.Builder(context).build().apply {
            setMediaItem(MediaItem.fromUri(Uri.parse("asset:///demo.mp3")))
            prepare()
        }
    }
    LaunchedEffect(playing) {
        if (playing) player.play() else player.pause()
    }
    LaunchedEffect(seekRequest) {
        val duration = player.duration
        if (duration > 0) player.seekTo((seekRequest * duration).toLong())
    }
    DisposableEffect(Unit) {
        onDispose { player.release() }
    }
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(Icons.Default.MusicNote, contentDescription = null, tint = TeleVaultColors.AccentMint, modifier = Modifier.size(96.dp))
        Text(item.name, style = TeleVaultTypography.TitleSmall, color = TeleVaultColors.OnBackground)
        Text(
            if (playing) "Reproduzindo (demo)" else "Pausado",
            style = TeleVaultTypography.BodySmall,
            color = TeleVaultColors.OnBackgroundSecondary,
        )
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
            .background(TeleVaultColors.PreviewBarBackground)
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

        // Toolbar inferior em pill (deltas §10): −, 100%, +, ⟳ (36dp, % mono ciano).
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = Modifier
                    .clip(TeleVaultShapes.Full)
                    .background(TeleVaultColors.Tonal4.copy(alpha = 0.85f))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ChromeIcon(Icons.Default.ZoomOut, "Menos zoom", zoomOut)
                Text("${(state.zoom * 100).toInt()}%", style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.AccentCyan)
                ChromeIcon(Icons.Default.ZoomIn, "Mais zoom", zoomIn)
                ChromeIcon(Icons.Default.RotateRight, "Girar", rotate)
                Box(
                    modifier = Modifier.size(48.dp).clickable(onClick = resetZoom),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("1:1", style = TeleVaultTypography.MonoSmall, color = TeleVaultColors.AccentCyan)
                }
                StatusChip(item.kind.label(), kindTone(item.kind))
            }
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

@Composable
private fun PreviewInfoCard(item: PreviewItem, state: PreviewViewModel.State, onCopyMsgId: () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        InfoRow("Nome", item.name)
        InfoRow("Tipo", item.mimeType.ifBlank { item.kind.label() })
        InfoRow("Tamanho", formatBytes(item.sizeBytes))
        when (item.kind) {
            PreviewKind.Image, PreviewKind.Video -> InfoRow("Dimensões", item.width.toString() + "×" + item.height)
            PreviewKind.Pdf -> InfoRow("Páginas", item.pages.toString())
            PreviewKind.Audio -> if (item.durationSeconds > 0) InfoRow("Duração", formatDuration(item.durationSeconds))
            PreviewKind.Other -> Unit
        }
        InfoRow("Parte", state.partIndex.toString())
        InfoRow("MsgId", item.msgId.toString(), mono = true, onCopy = onCopyMsgId)
        InfoRow("Canal", item.chatTitle)
        InfoRow("Data", formatDate(item.date))
    }
}

private fun materializeDemoFile(context: Context, item: PreviewItem): File {
    val asset = when (item.kind) {
        PreviewKind.Video -> "demo.mp4"
        PreviewKind.Pdf -> "demo.pdf"
        PreviewKind.Audio -> "demo.mp3"
        // Imagem: bitmap real decifrado localmente (mesmo asset do preview).
        PreviewKind.Image -> "demo.png"
        else -> null
    }
    if (asset == null) return DemoFileActions.writeDemoFile(context, item.name, item.mimeType)
    val dir = File(context.cacheDir, "demo-files").apply { mkdirs() }
    // B1: só basename sanitizado — `?name=../../../x` não pode virar caminho.
    val target = File(dir, SafeName.sanitize(item.name))
    if (!target.exists()) {
        context.assets.open(asset).use { input -> target.outputStream().use { input.copyTo(it) } }
    }
    return target
}
