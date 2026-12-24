package com.televault.ui.sync

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.index.IndexStore
import com.televault.sync.FolderChannelManager
import com.televault.sync.MediaFetcher
import com.televault.sync.PartCache
import com.televault.sync.SyncEngine
import com.televault.sync.SyncParts
import com.televault.sync.SyncRunControl
import com.televault.sync.SyncState
import com.televault.sync.SyncStateStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import com.televault.ui.model.FolderChannel
import com.televault.ui.model.MissingMedia
import com.televault.ui.model.SyncChat
import com.televault.ui.model.SyncStatus
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * SyncViewModel — Fase 3.2/3.3/3.5: progresso REAL do ciclo (do [SyncEngine]),
 * canais monitorados e pastas vinculadas lidos do índice TVLT1, mídia
 * faltante real e última sincronização persistida ([SyncStateStore]).
 *
 * Modo demo (sem sessão/porta): nada é inventado — listas vazias e status
 * honesto ("sem sessão"); o ciclo não sai para a rede.
 */
class SyncViewModel(
    private val indexProvider: () -> IndexStore? = { com.televault.vault.VaultSessionRegistry.current?.index },
    private val portProvider: () -> TelegramPort? = {
        appContextRef?.let { ctx -> com.televault.telegram.TelegramPortFactory.create(ctx) }
    },
    private val stateStoreProvider: () -> SyncStateStore? = {
        appContextRef?.let { ctx -> SyncStateStore(File(ctx.filesDir, "sync-state.json")) }
    },
) : ViewModel() {

    companion object {
        @Volatile
        var appContextRef: android.content.Context? = null

        /** Chunk de leitura sob demanda (MTProto upload.getFile ~ 512 KiB). */
        private const val DOWNLOAD_CHUNK = 512 * 1024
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
        /** Bytes reais do índice quando há sessão; null = sem dado (não inventar). */
        val remoteBytes: Long? = null,
        val error: String? = null,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var job: Job? = null
    private var control: SyncRunControl? = null

    // 3.7: cache LRU (64 MiB) das partes cifradas lidas sob demanda.
    private val partCache = PartCache(64L * 1024 * 1024)

    init {
        refreshFromIndex()
    }

    /** Recalcula chats/pastas/última sync a partir do índice + snapshot salvo. */
    fun refreshFromIndex() {
        val index = runCatching { indexProvider() }.getOrNull()
        val snapshot = runCatching { stateStoreProvider()?.load() }.getOrNull()
        val chats = index?.let { monitoredChats(it) } ?: emptyList()
        val channels = index?.let { linkedFolders(it) } ?: emptyList()
        val bytes = index?.stats()?.bytes?.takeIf { it > 0L }
        _state.update {
            it.copy(
                chats = if (it.status == SyncStatus.Syncing) it.chats else chats,
                channels = channels,
                lastSyncAt = snapshot?.lastSyncAt ?: it.lastSyncAt,
                remoteBytes = bytes ?: snapshot?.remoteBytes,
                status = if (index == null) SyncStatus.Pending else it.status,
            )
        }
    }

    private fun monitoredChats(index: IndexStore): List<SyncChat> {
        val chatsObj = index.meta.optJSONObject("sync")?.optJSONObject("chats") ?: return emptyList()
        val tags = index.usedTags()
        return chatsObj.keys().asSequence()
            .mapNotNull { key -> chatsObj.optJSONObject(key) }
            .map { entry ->
                val entryKey = entry.optString("key")
                val ref = entry.optJSONObject("ref") ?: JSONObject()
                val chat = ChatRef(
                    type = ref.optString("type", "channel"),
                    id = ref.optString("id").takeIf { it.isNotEmpty() },
                    hash = ref.optString("hash").takeIf { it.isNotEmpty() },
                )
                val prefix = prefixOf(chat)
                val own = tags.count { it.startsWith(prefix) }
                SyncChat(
                    id = chat.id?.toLongOrNull() ?: entryKey.hashCode().toLong(),
                    title = entry.optString("title").ifEmpty { "Canal" },
                    isChannel = chat.type == "channel",
                    status = if (entry.optBoolean("on")) SyncStatus.Done else SyncStatus.Pending,
                    progress = if (entry.optBoolean("on")) 1f else 0f,
                    mediaCount = own,
                    mediaDone = own,
                    lastSyncAt = entry.optLong("lastSyncAt"),
                )
            }
            .toList()
    }

    private fun prefixOf(chat: ChatRef): String = when (chat.type) {
        "self" -> "self:"
        "channel" -> "c${chat.id}:"
        "chat" -> "g${chat.id}:"
        else -> "u${chat.id}:"
    }

    private fun linkedFolders(index: IndexStore): List<FolderChannel> =
        FolderChannelManager(index, portProvider).linkedFolders().map { folder ->
            FolderChannel(
                id = folder.channelId.toLongOrNull() ?: folder.path.hashCode().toLong(),
                title = folder.title,
                path = folder.path,
                synced = folder.missing == 0,
                missing = folder.missing,
                totalBytes = folder.totalBytes,
                lastSyncAt = index.meta.optJSONObject("sync")?.optLong("lastSyncAt") ?: 0L,
            )
        }

    fun syncNow() {
        if (_state.value.status == SyncStatus.Syncing) return
        val index = runCatching { indexProvider() }.getOrNull()
        if (index == null) {
            _state.update { it.copy(status = SyncStatus.Error, error = "Cofre bloqueado — desbloqueie para sincronizar") }
            return
        }
        job?.cancel()
        val runControl = SyncRunControl()
        control = runControl
        _state.update { it.copy(status = SyncStatus.Syncing, progress = 0f, toast = null, error = null) }
        job = viewModelScope.launch {
            val port = runCatching { portProvider() }.getOrNull()
            val engine = SyncEngine(port, index, control = runControl)
            val report = withContext(Dispatchers.IO) {
                engine.sync { percent ->
                    _state.update { it.copy(progress = percent.coerceIn(0, 100) / 100f) }
                }
            }
            _state.update {
                it.copy(
                    missing = engine.lastMissing.map { item ->
                        MissingMedia(
                            id = item.msgId,
                            name = item.name,
                            chatTitle = item.chatTitle,
                            sizeBytes = item.sizeBytes,
                            status = SyncStatus.Pending,
                        )
                    },
                )
            }
            finishCycle(report.added, report.scanned, report.failed, report.error, index)
        }
    }

    private suspend fun finishCycle(
        added: Int,
        scanned: Int,
        failed: Boolean,
        error: String?,
        index: IndexStore,
    ) {
        val at = System.currentTimeMillis()
        val bytes = index.stats().bytes
        val snapshot = SyncStateStore.Snapshot(
            lastSyncAt = if (failed) _state.value.lastSyncAt else at,
            remoteBytes = bytes,
            added = added,
            scanned = scanned,
            ok = !failed,
            error = error,
        )
        runCatching { stateStoreProvider()?.save(snapshot) }
        refreshFromIndex()
        if (failed) {
            _state.update {
                it.copy(status = SyncStatus.Error, error = error, toast = error ?: "Falha na sincronização")
            }
            return
        }
        _state.update {
            it.copy(
                status = SyncStatus.Done,
                progress = 1f,
                lastSyncAt = at,
                remoteBytes = bytes,
                toast = "Sincronização concluída ($added novas de $scanned vistas)",
            )
        }
    }

    fun pauseOrResume() {
        when (_state.value.status) {
            SyncStatus.Syncing -> {
                control?.pause()
                _state.update { it.copy(status = SyncStatus.Paused) }
            }
            SyncStatus.Paused -> {
                control?.resume()
                _state.update { it.copy(status = SyncStatus.Syncing) }
            }
            else -> syncNow()
        }
    }

    /** Cancela o ciclo em andamento (rollback no índice, nada parcial). */
    fun cancelSync() {
        control?.cancel()
        job?.cancel()
        control = null
        _state.update { it.copy(status = SyncStatus.Pending, progress = 0f, toast = "Sincronização cancelada") }
    }

    /**
     * 3.7: baixa sob demanda a mídia faltante (parte cifrada) pelo port e
     * guarda no cache LRU; a linha sai da lista de faltantes só após sucesso.
     */
    fun retryMedia(id: Long) {
        val port = runCatching { portProvider() }.getOrNull()
        if (port == null) {
            _state.update { it.copy(toast = "Sem sessão Telegram para baixar") }
            return
        }
        _state.update { state ->
            state.copy(missing = state.missing.map { item ->
                if (item.id == id) item.copy(status = SyncStatus.Downloading) else item
            })
        }
        viewModelScope.launch {
            val result = runCatching {
                withContext(Dispatchers.IO) { MediaFetcher(port, partCache).fetch(id, 0L, DOWNLOAD_CHUNK) }
            }
            if (result.isFailure) {
                _state.update { it.copy(missing = it.missing.map { item -> if (item.id == id) item.copy(status = SyncStatus.Error) else item }, toast = "Falha ao baixar: ${result.exceptionOrNull()?.message}") }
                return@launch
            }
            _state.update { it.copy(missing = it.missing.filterNot { item -> item.id == id }, toast = "Mídia baixada") }
        }
    }

    /** Baixa todas as mídias faltantes (uma a uma; o cache evita rebaixar). */
    fun retryAll() {
        val ids = _state.value.missing.map { it.id }
        if (ids.isEmpty()) return
        _state.update { it.copy(verifying = true) }
        viewModelScope.launch {
            val port = runCatching { portProvider() }.getOrNull()
            if (port == null) {
                _state.update { it.copy(verifying = false, toast = "Sem sessão Telegram para baixar") }
                return@launch
            }
            for (id in ids) {
                val result = runCatching {
                    withContext(Dispatchers.IO) { MediaFetcher(port, partCache).fetch(id, 0L, DOWNLOAD_CHUNK) }
                }
                if (result.isSuccess) {
                    _state.update { it.copy(missing = it.missing.filterNot { item -> item.id == id }) }
                }
            }
            _state.update { it.copy(verifying = false, toast = "Mídias faltantes baixadas") }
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
