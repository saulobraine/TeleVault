package com.televault.ui.sync

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.index.IndexStore
import com.televault.sync.FolderChannelManager
import com.televault.sync.MediaFetcher
import com.televault.sync.PartCache
import com.televault.sync.SyncEngine
import com.televault.sync.SyncRunControl
import com.televault.sync.SyncStateStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import com.televault.ui.model.FolderChannel
import com.televault.ui.model.LogEntry
import com.televault.ui.model.LogLevel
import com.televault.ui.model.MissingMedia
import com.televault.ui.model.SyncChat
import com.televault.ui.model.SyncStatus
import java.io.File
import kotlinx.coroutines.CancellationException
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
 * Modo demo (sem sessão/porta): nada é inventado — listas vazias, status
 * honesto e o ciclo não sai para a rede (não vira erro).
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
        private const val MAX_RECENT_LOGS = 50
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
        /** M2: o último scan parou no teto de páginas do backend. */
        val truncated: Boolean = false,
        /** M5: eventos reais do ciclo (sem DemoData quando há sessão). */
        val recentLogs: List<LogEntry> = emptyList(),
        val hasSession: Boolean = false,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var job: Job? = null
    private var control: SyncRunControl? = null
    private var logSequence = 0L

    // 3.7: cache LRU (64 MiB) das partes cifradas lidas sob demanda.
    private val partCache = PartCache(64L * 1024 * 1024)

    // A1/N1: identidade completa da mídia faltante — a chave é
    // (chatType, chatId, msgId); msgId sozinho colide entre canais.
    private val missingChats = mutableMapOf<String, ChatRef>()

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
                chats = if (it.status == SyncStatus.Syncing || it.status == SyncStatus.Paused) it.chats else chats,
                channels = channels,
                lastSyncAt = snapshot?.lastSyncAt ?: it.lastSyncAt,
                remoteBytes = bytes ?: snapshot?.remoteBytes,
                status = if (index == null) SyncStatus.Pending else it.status,
                hasSession = index != null,
                truncated = index?.meta?.optJSONObject("sync")?.optBoolean("truncated") ?: it.truncated,
            )
        }
    }

    /**
     * B5: estado inicial honesto — só um canal com `lastSyncAt` persistido
     * aparece como Done; canal monitorado ainda nunca sincronizado fica
     * Pending com progresso 0 (medido pelo que existe no índice local).
     */
    private fun monitoredChats(index: IndexStore): List<SyncChat> {
        val chatsObj = index.meta.optJSONObject("sync")?.optJSONObject("chats") ?: return emptyList()
        val tags = index.usedTags()
        return chatsObj.keys().asSequence()
            .mapNotNull { key -> chatsObj.optJSONObject(key) }
            .map { entry ->
                val ref = entry.optJSONObject("ref") ?: JSONObject()
                val chat = ChatRef(
                    type = ref.optString("type", "channel"),
                    id = ref.optString("id").takeIf { it.isNotEmpty() },
                    hash = ref.optString("hash").takeIf { it.isNotEmpty() },
                )
                val own = tags.count { it.startsWith(prefixOf(chat)) }
                val synced = entry.optLong("lastSyncAt") > 0L
                SyncChat(
                    id = chat.id?.toLongOrNull() ?: entry.optString("key").hashCode().toLong(),
                    title = entry.optString("title").ifEmpty { "Canal" },
                    isChannel = chat.type == "channel",
                    status = when {
                        !entry.optBoolean("on") -> SyncStatus.Pending
                        synced -> SyncStatus.Done
                        else -> SyncStatus.Pending
                    },
                    progress = if (synced) 1f else 0f,
                    mediaCount = own,
                    mediaDone = if (synced) own else 0,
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
        appendLog(LogLevel.Info, "Sincronização iniciada")
        job = viewModelScope.launch {
            val port = runCatching { portProvider() }.getOrNull()
            val engine = SyncEngine(port, index, control = runControl)
            try {
                val report = withContext(Dispatchers.IO) {
                    engine.sync { percent ->
                        _state.update { it.copy(progress = percent.coerceIn(0, 100) / 100f) }
                    }
                }
                missingChats.clear()
                val missing = engine.lastMissing
                missing.forEach { item -> missingChats[missingKey(item.chatType, item.chatId, item.msgId)] = item.chat() }
                _state.update {
                    it.copy(
                        missing = missing.map { item ->
                            MissingMedia(
                                id = item.msgId,
                                name = item.name,
                                chatTitle = item.chatTitle,
                                sizeBytes = item.sizeBytes,
                                status = SyncStatus.Pending,
                                chatType = item.chatType,
                                chatId = item.chatId,
                            )
                        },
                    )
                }
                finishCycle(report.added, report.scanned, report.failed, report.error, report.noSession, report.truncated, index)
            } catch (cancelled: CancellationException) {
                // A2: cancelamento do usuário não é falha — nada de Error/toast de erro.
                _state.update { it.copy(status = SyncStatus.Pending, progress = 0f, error = null) }
                throw cancelled
            }
        }
    }

    private suspend fun finishCycle(
        added: Int,
        scanned: Int,
        failed: Boolean,
        error: String?,
        noSession: Boolean,
        truncated: Boolean,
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
            appendLog(LogLevel.Error, "Sincronização falhou: ${error ?: "erro"}")
            _state.update {
                it.copy(status = SyncStatus.Error, error = error, toast = error ?: "Falha na sincronização")
            }
            return
        }
        if (noSession) {
            appendLog(LogLevel.Info, "Modo demo: sem sessão Telegram, nada a sincronizar")
            _state.update {
                it.copy(status = SyncStatus.Done, progress = 1f, toast = "Modo demo: sem sessão Telegram")
            }
            return
        }
        appendLog(LogLevel.Ok, "Sincronização concluída: $added novas de $scanned vistas")
        if (truncated) appendLog(LogLevel.Warn, "Histórico remoto truncado no teto de páginas")
        _state.update {
            it.copy(
                status = SyncStatus.Done,
                progress = 1f,
                lastSyncAt = at,
                remoteBytes = bytes,
                truncated = truncated,
                error = null,
                toast = when {
                    truncated -> "Sincronização parcial (histórico truncado): $added novas de $scanned vistas"
                    else -> "Sincronização concluída ($added novas de $scanned vistas)"
                },
            )
        }
    }

    private fun appendLog(level: LogLevel, message: String) {
        val entry = LogEntry(
            id = ++logSequence,
            timestamp = System.currentTimeMillis(),
            level = level,
            tag = "sync",
            message = message,
            thread = "sync",
        )
        _state.update { it.copy(recentLogs = (it.recentLogs + entry).takeLast(MAX_RECENT_LOGS)) }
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
        _state.update { it.copy(status = SyncStatus.Pending, progress = 0f, error = null, toast = "Sincronização cancelada") }
    }

    /**
     * A1/3.7: baixa sob demanda a mídia faltante pelo chat de origem dela.
     */
    fun retryMedia(media: MissingMedia) {
        val id = media.id
        val port = runCatching { portProvider() }.getOrNull()
        if (port == null) {
            _state.update { it.copy(toast = "Sem sessão Telegram para baixar") }
            return
        }
        val chat = missingChats[missingKey(media.chatType, media.chatId, media.id)]
        if (chat == null) {
            _state.update { it.copy(toast = "Mídia sem canal de origem — rode a sincronização de novo") }
            return
        }
        _state.update { state ->
            state.copy(missing = state.missing.map { item ->
                if (item.key == media.key) item.copy(status = SyncStatus.Downloading) else item
            })
        }
        viewModelScope.launch {
            val result = runCatching {
                withContext(Dispatchers.IO) { MediaFetcher(port, partCache).fetch(chat, id, 0L, DOWNLOAD_CHUNK) }
            }
            if (result.isFailure) {
                _state.update {
                    it.copy(
                        missing = it.missing.map { item -> if (item.key == media.key) item.copy(status = SyncStatus.Error) else item },
                        toast = "Falha ao baixar: ${result.exceptionOrNull()?.message}",
                    )
                }
                return@launch
            }
            _state.update { it.copy(missing = it.missing.filterNot { item -> item.key == media.key }, toast = "Mídia baixada") }
        }
    }

    /** Baixa todas as mídias faltantes (uma a uma; o cache evita rebaixar). */
    fun retryAll() {
        if (_state.value.verifying) return // M4: sem reentrância
        val pending = _state.value.missing.map { it.key to it.id }
        if (pending.isEmpty()) return
        _state.update { it.copy(verifying = true) }
        viewModelScope.launch {
            try {
                val port = runCatching { portProvider() }.getOrNull()
                if (port == null) {
                    _state.update { it.copy(toast = "Sem sessão Telegram para baixar") }
                    return@launch
                }
                val fetcher = MediaFetcher(port, partCache)
                for ((key, id) in pending) {
                    val chat = missingChats[key] ?: continue
                    val result = runCatching {
                        withContext(Dispatchers.IO) { fetcher.fetch(chat, id, 0L, DOWNLOAD_CHUNK) }
                    }
                    if (result.isSuccess) {
                        _state.update { it.copy(missing = it.missing.filterNot { item -> item.key == key }) }
                    }
                }
                _state.update { it.copy(toast = "Mídias faltantes baixadas") }
            } finally {
                _state.update { it.copy(verifying = false) }
            }
        }
    }

    private fun missingKey(chatType: String, chatId: String?, msgId: Long): String =
        "$chatType:${chatId.orEmpty()}:$msgId"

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
