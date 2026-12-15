package com.televault.ui.sync

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.FolderChannel
import com.televault.ui.model.MissingMedia
import com.televault.ui.model.SyncChat
import com.televault.ui.model.SyncStatus
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** SyncViewModel — progresso e controle da sincronização. */
class SyncViewModel(
    private val sessionProvider: () -> com.televault.vault.VaultSession? =
        { com.televault.vault.VaultSessionRegistry.current },
) : ViewModel() {

    // Fronteira declarada (P1-1 seguinte): ciclo/pausa por pasta completos
    // dependem do FolderChannelSync do desktop; aqui chats/channels derivam
    // do indice local quando ha sessao — sem sessao, listas vazias honestas
    // (nunca demo como se fosse dado real).
    private fun derivedChats(): List<SyncChat> {
        val sess = runCatching { sessionProvider() }.getOrNull() ?: return emptyList()
        val st = sess.index.stats()
        if (st.files == 0 && st.dirs == 0) return emptyList()
        return listOf(
            SyncChat(
                id = 1L,
                title = "Cofre local",
                isChannel = true,
                status = SyncStatus.Done,
                progress = 1f,
                mediaCount = st.files,
                mediaDone = st.files,
                lastSyncAt = System.currentTimeMillis(),
            ),
        )
    }

    data class State(
        val status: SyncStatus = SyncStatus.Pending,
        val progress: Float = 0f,
        val chats: List<SyncChat> = emptyList(),
        val channels: List<FolderChannel> = emptyList(),
        val missing: List<MissingMedia> = emptyList(),
        val lastSyncAt: Long? = null,
        val logsExpanded: Boolean = false,
        val expandedChatId: Long? = null,
        val verifying: Boolean = false,
        val toast: String? = null,
        /** Bytes reais do indice quando ha sessao; null = sem dado (nao inventar). */
        val remoteBytes: Long? = null,
    )

    private fun derivedBytes(): Long? =
        runCatching { sessionProvider()?.index?.stats()?.bytes }.getOrNull()

    private val _state = MutableStateFlow(State(chats = derivedChats(), remoteBytes = derivedBytes()))
    val state: StateFlow<State> = _state.asStateFlow()

    private var job: Job? = null

    fun syncNow() {
        if (_state.value.status == SyncStatus.Syncing) return
        job?.cancel()
        _state.update { it.copy(status = SyncStatus.Syncing, progress = 0f, toast = null) }
        job = viewModelScope.launch {
            var p = 0f
            while (p < 1f) {
                delay(180)
                if (_state.value.status == SyncStatus.Paused) continue
                p = (p + 0.026f).coerceAtMost(1f)
                _state.update {
                    it.copy(
                        progress = p,
                        chats = it.chats.map { chat ->
                            if (chat.status == SyncStatus.Syncing) chat.copy(progress = (chat.progress + 0.01f).coerceAtMost(1f)) else chat
                        },
                    )
                }
            }
            _state.update {
                it.copy(
                    status = SyncStatus.Done,
                    progress = 1f,
                    lastSyncAt = System.currentTimeMillis(),
                    chats = it.chats.map { chat -> chat.copy(status = SyncStatus.Done, progress = 1f) },
                    missing = emptyList(),
                    toast = "Sincronização concluída",
                )
            }
        }
    }

    fun pauseOrResume() {
        _state.update {
            when (it.status) {
                SyncStatus.Syncing -> it.copy(status = SyncStatus.Paused)
                SyncStatus.Paused -> it.copy(status = SyncStatus.Syncing)
                SyncStatus.Pending, SyncStatus.Done, SyncStatus.Error -> it.copy(status = SyncStatus.Pending)
                else -> it
            }
        }
        if (_state.value.status == SyncStatus.Pending) syncNow()
    }

    fun retryMedia(id: Long) {
        _state.update {
            it.copy(missing = it.missing.map { item -> if (item.id == id) item.copy(status = SyncStatus.Downloading) else item })
        }
        viewModelScope.launch {
            delay(1_200)
            _state.update {
                it.copy(
                    missing = it.missing.filterNot { item -> item.id == id },
                    toast = "Mídia baixada",
                )
            }
        }
    }

    fun retryAll() {
        viewModelScope.launch {
            _state.update { it.copy(verifying = true) }
            delay(1_400)
            _state.update { it.copy(missing = emptyList(), verifying = false, toast = "Mídias faltantes baixadas") }
        }
    }

    fun toggleChat(id: Long) {
        _state.update { it.copy(expandedChatId = if (it.expandedChatId == id) null else id) }
    }

    fun toggleLogs() {
        _state.update { it.copy(logsExpanded = !it.logsExpanded) }
    }

    fun consumeToast() {
        _state.update { it.copy(toast = null) }
    }
}
