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

/** PreviewViewModel — carregamento e controles de visualização. */
class PreviewViewModel : ViewModel() {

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
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var loadedKey: String? = null

    fun load(msgId: Long, name: String?, mime: String?) {
        val key = "$msgId/$name/$mime"
        if (loadedKey == key) return
        loadedKey = key
        _state.update { it.copy(loading = true, error = null) }
        viewModelScope.launch {
            delay(650)
            _state.update { it.copy(item = DemoData.previewFor(msgId, name, mime), loading = false) }
        }
    }

    fun retry() {
        val current = loadedKey ?: return
        loadedKey = null
        val parts = current.split("/")
        load(parts.getOrNull(0)?.toLongOrNull() ?: 1L, parts.getOrNull(1), parts.getOrNull(2))
    }

    fun zoomIn() = _state.update { it.copy(zoom = (it.zoom + 0.25f).coerceAtMost(5f)) }
    fun zoomOut() = _state.update { it.copy(zoom = (it.zoom - 0.25f).coerceAtLeast(0.5f)) }
    fun resetZoom() = _state.update { it.copy(zoom = 1f, rotation = 0) }
    fun rotate() = _state.update { it.copy(rotation = (it.rotation + 90) % 360) }
    fun nextPage() = _state.update { it.copy(page = (it.page + 1).coerceAtMost(it.item?.pages ?: 1)) }
    fun previousPage() = _state.update { it.copy(page = (it.page - 1).coerceAtLeast(1)) }
    fun togglePlaying() = _state.update { it.copy(playing = !it.playing) }
    fun toggleChrome() = _state.update { it.copy(showChrome = !it.showChrome) }
    fun seek(progress: Float) = _state.update { it.copy(progress = progress.coerceIn(0f, 1f)) }
}
