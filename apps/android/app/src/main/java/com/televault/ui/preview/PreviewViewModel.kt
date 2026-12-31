package com.televault.ui.preview

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.DemoData
import com.televault.ui.model.PreviewItem
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * PreviewViewModel — carregamento e controles de visualização.
 *
 * Fase 3.6: com cofre desbloqueado, o item vem do índice TVLT1 real (o nó cujas
 * partes contêm o `msgId`); `DemoData` só responde quando não há sessão (modo
 * demo explícito).
 */
class PreviewViewModel(
    private val sessionProvider: () -> com.televault.vault.VaultSession? =
        { com.televault.vault.VaultSessionRegistry.current },
) : ViewModel() {

    data class State(
        val item: PreviewItem? = null,
        val loading: Boolean = true,
        val error: String? = null,
        val zoom: Float = 1f,
        val rotation: Int = 0,
        val page: Int = 1,
        val playing: Boolean = false,
        val showChrome: Boolean = true,
        val progress: Float = 0.35f,
        val panX: Float = 0f,
        val panY: Float = 0f,
        val partIndex: Long = 0,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    // Args do ultimo load, guardados tipados (nao serializados em String):
    // name pode conter '/' (path) e o retry via split("/") quebrava mime/part.
    private data class LoadArgs(val msgId: Long, val name: String?, val mime: String?, val part: Long)
    private var loadedArgs: LoadArgs? = null

    fun load(msgId: Long, name: String?, mime: String?, part: Long = 0) {
        val args = LoadArgs(msgId, name, mime, part)
        if (loadedArgs == args) return
        loadedArgs = args
        _state.update { it.copy(loading = true, error = null, partIndex = part, panX = 0f, panY = 0f, zoom = 1f, rotation = 0) }
        viewModelScope.launch {
            delay(650)
            val session = runCatching { sessionProvider() }.getOrNull()
            val unlocked = session?.isUnlocked == true
            if (!unlocked) {
                // Modo demo explícito: sem sessão desbloqueada, o protótipo responde.
                _state.update { it.copy(item = DemoData.previewFor(msgId, name, mime), loading = false, error = null) }
                return@launch
            }
            val real = realItemFor(msgId, name, mime, part)
            _state.update {
                it.copy(
                    item = real,
                    loading = false,
                    // M5: com cofre desbloqueado, msgId fora do índice é erro honesto — nunca DemoData.
                    error = if (real == null) "Mídia não encontrada no índice local" else null,
                )
            }
        }
    }

    // B4: índice msgId→nó montado uma vez por rev do índice (não O(n) por load)
    // e tolerante a JSON malformado (nó/part com campo faltando é ignorado).
    private var mediaIndex: Map<Long, org.json.JSONObject> = emptyMap()
    private var mediaIndexRev: Int = -1

    private fun mediaIndexOf(session: com.televault.vault.VaultSession): Map<Long, org.json.JSONObject> {
        val rev = session.index.rev
        if (mediaIndexRev == rev && mediaIndex.isNotEmpty()) return mediaIndex
        val map = HashMap<Long, org.json.JSONObject>()
        for (node in session.index.nodes.values) {
            if (runCatching { node.optString("type") == "file" }.getOrDefault(false).not()) continue
            val parts = runCatching { node.optJSONArray("parts") }.getOrNull() ?: continue
            for (i in 0 until parts.length()) {
                val msgId = runCatching { parts.getJSONObject(i).optLong("msgId") }.getOrDefault(0L)
                if (msgId > 0L) map.putIfAbsent(msgId, node)
            }
        }
        mediaIndex = map
        mediaIndexRev = rev
        return map
    }

    /** Item real do índice quando a sessão está desbloqueada; null = não está no índice. */
    private fun realItemFor(msgId: Long, name: String?, mime: String?, part: Long): PreviewItem? {
        val session = runCatching { sessionProvider() }.getOrNull() ?: return null
        val node = runCatching { mediaIndexOf(session)[msgId] }.getOrNull() ?: return null
        val size = runCatching { node.optLong("size") }.getOrDefault(0L)
        val path = runCatching { node.optString("path") }.getOrDefault("")
        return PreviewItem(
            msgId = msgId,
            name = name ?: path.substringAfterLast('/'),
            kind = kindOf(mime),
            mimeType = mime.orEmpty(),
            sizeBytes = size,
            chatTitle = "TeleVault",
            date = runCatching { node.optLong("mtime") }.getOrDefault(0L).takeIf { it > 0L } ?: System.currentTimeMillis(),
            partIndex = part.toInt(),
        )
    }

    private fun kindOf(mime: String?): com.televault.ui.model.PreviewKind = when {
        mime == null -> com.televault.ui.model.PreviewKind.Other
        mime.startsWith("image/") -> com.televault.ui.model.PreviewKind.Image
        mime.startsWith("video/") -> com.televault.ui.model.PreviewKind.Video
        mime.startsWith("audio/") -> com.televault.ui.model.PreviewKind.Audio
        mime == "application/pdf" -> com.televault.ui.model.PreviewKind.Pdf
        else -> com.televault.ui.model.PreviewKind.Other
    }

    fun retry() {
        val current = loadedArgs ?: return
        loadedArgs = null
        load(current.msgId, current.name, current.mime, current.part)
    }

    fun zoomIn() = _state.update { it.copy(zoom = (it.zoom + 0.25f).coerceAtMost(5f)) }
    fun zoomOut() = _state.update { it.copy(zoom = (it.zoom - 0.25f).coerceAtLeast(0.5f)) }
    fun resetZoom() = _state.update { it.copy(zoom = 1f, rotation = 0, panX = 0f, panY = 0f) }
    fun rotate() = _state.update { it.copy(rotation = (it.rotation + 90) % 360) }
    fun nextPage() = _state.update { it.copy(page = (it.page + 1).coerceAtMost(it.item?.pages ?: 1)) }
    fun previousPage() = _state.update { it.copy(page = (it.page - 1).coerceAtLeast(1)) }
    fun togglePlaying() = _state.update { it.copy(playing = !it.playing) }
    fun toggleChrome() = _state.update { it.copy(showChrome = !it.showChrome) }
    fun seek(progress: Float) = _state.update { it.copy(progress = progress.coerceIn(0f, 1f)) }
    fun pinchZoom(factor: Float) = _state.update { it.copy(zoom = (it.zoom * factor).coerceIn(0.5f, 5f)) }

    /**
     * Duplo toque (deltas §10): 2× quando em 1×, senão volta a 1× (reset).
     * O reset limpa o pan para a imagem voltar ao centro.
     */
    fun toggleDoubleTapZoom() = _state.update {
        if (it.zoom > 1f) it.copy(zoom = 1f, panX = 0f, panY = 0f) else it.copy(zoom = 2f)
    }
    fun panBy(dx: Float, dy: Float) = _state.update { it.copy(panX = it.panX + dx, panY = it.panY + dy) }
}
