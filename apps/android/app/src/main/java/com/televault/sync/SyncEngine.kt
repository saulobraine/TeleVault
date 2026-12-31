package com.televault.sync

import com.televault.index.IndexStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import com.televault.telegram.TgMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

/**
 * Fase 3.1 — motor de sincronização real (item 3.1 do plano).
 *
 * Lê os canais monitorados de `index.meta.sync.chats` (entradas com `on=true`),
 * pagina as mídias remotas pelo [TelegramPort.scanMedia], detecta as que ainda
 * não estão no índice TVLT1 pelo `partTag` (mesma identidade do desktop:
 * `c<chatId>:<msgId>` / `g<chatId>:<msgId>` / `self:<msgId>`) e grava no
 * índice as novas, devolvendo a contagem REAL do que foi gravado.
 *
 * Garantias:
 *  - sem canais monitorados: zero chamadas remotas e índice intocado;
 *  - sem porta (modo demo): sucesso vazio, nunca erro (B1);
 *  - falha do port: rollback do índice (snapshot antes do ciclo) → nenhuma
 *    escrita parcial, estado `Failed`;
 *  - cancelamento de coroutine (`CancellationException`) é SEMPRE propagado
 *    depois do rollback (A2) — nunca vira `Failed` com mensagem de cancelada;
 *  - ciclos concorrentes no mesmo índice são serializados por [SyncLocks] (M1);
 *  - progresso 0..100 monotônico reportado a cada canal;
 *  - `lastId` por canal e `truncated` persistidos em `meta.sync` (M2).
 */
class SyncEngine(
    private val port: TelegramPort?,
    private val index: IndexStore,
    private val now: () -> Long = { System.currentTimeMillis() },
    private val control: SyncControl = NoSyncControl,
) {

    private val _state = MutableStateFlow<SyncState>(SyncState.Idle)
    val state: StateFlow<SyncState> = _state.asStateFlow()

    /** Última lista de mídias faltantes detectada (para a UI). */
    var lastMissing: List<MissingMedia> = emptyList()
        private set

    suspend fun sync(onProgress: (Int) -> Unit = {}): SyncReport = SyncLocks.forIndex(index).withLock {
        runCycle(onProgress)
    }

    private suspend fun runCycle(onProgress: (Int) -> Unit): SyncReport {
        val monitored = monitoredChats()
        val activePort = port
        if (activePort == null) {
            _state.value = SyncState.Done(0, 0)
            return SyncReport.demo()
        }
        if (monitored.isEmpty()) {
            _state.value = SyncState.Done(0, 0)
            return SyncReport.ok(0, 0)
        }
        if (!activePort.isConnected && !activePort.connect()) {
            return fail("Sem conexão com o Telegram")
        }
        val snapshot = JSONObject(index.toJson().toString())
        lastMissing = emptyList()
        onProgress(0)
        _state.value = SyncState.Running(0)
        return try {
            scanAll(activePort, monitored, onProgress)
        } catch (cancelled: CancellationException) {
            rollback(snapshot)
            _state.value = SyncState.Idle
            throw cancelled
        } catch (controlStop: SyncCancelled) {
            rollback(snapshot)
            _state.value = SyncState.Idle
            SyncReport(0, 0, failed = false, error = "Sincronização cancelada")
        } catch (error: Exception) {
            rollback(snapshot)
            fail(error.message ?: "Falha desconhecida na sincronização")
        }
    }

    private suspend fun scanAll(
        activePort: TelegramPort,
        monitored: List<JSONObject>,
        onProgress: (Int) -> Unit,
    ): SyncReport {
        var added = 0
        var scanned = 0
        var truncated = false
        val lastIds = mutableMapOf<String, Long>()
        val missing = mutableListOf<MissingMedia>()
        for ((position, entry) in monitored.withIndex()) {
            control.awaitResume()
            if (control.cancelled) throw SyncCancelled()
            val chat = chatOf(entry)
            val sinceId = entry.optLong("lastId")
            val media = activePort.scanMedia(chat, sinceId)
            truncated = truncated || activePort.lastScanTruncated
            scanned += media.size
            val result = importMedia(entry, chat, media)
            added += result.added
            missing += result.missing
            val maxId = media.maxOfOrNull { it.id } ?: 0L
            if (maxId > sinceId) lastIds[entry.getString("key")] = maxId
            val percent = ((position + 1) * 100) / monitored.size
            onProgress(percent)
            _state.value = SyncState.Running(percent)
        }
        lastMissing = missing
        stampSync(monitored, lastIds, truncated)
        index.saveNow()
        onProgress(100)
        _state.value = SyncState.Done(added, scanned)
        return SyncReport.ok(added, scanned, truncated = truncated)
    }

    private data class Imported(val added: Int, val missing: List<MissingMedia>)

    private fun importMedia(entry: JSONObject, chat: ChatRef, media: List<TgMessage>): Imported {
        val known = index.usedTags()
        val chatTitle = entry.optString("title").ifEmpty { "Canal" }
        val folder = "/" + safeSegment(chatTitle)
        var added = 0
        val missing = mutableListOf<MissingMedia>()
        for (message in media) {
            val tag = SyncParts.tag(chat, message.id)
            if (known.contains(tag)) continue
            val name = safeSegment(SyncParts.fileNameOf(message))
            val path = uniquePath(folder, name, message.id)
            index.mkdirp(folder)
            index.putFile(
                path,
                size = SyncParts.plainSizeOf(message),
                parts = JSONArray().put(SyncParts.partJson(chat, message)),
                mtime = (message.date ?: 0L) * 1000L,
            )
            added++
            missing.add(
                MissingMedia(
                    msgId = message.id,
                    name = name,
                    chatTitle = chatTitle,
                    sizeBytes = message.fileSize ?: 0L,
                    chatType = chat.type,
                    chatId = chat.id,
                ),
            )
        }
        return Imported(added, missing)
    }

    private fun uniquePath(folder: String, name: String, msgId: Long): String {
        val direct = "$folder/$name"
        if (index.get(direct) == null) return direct
        val stem = name.substringBeforeLast('.', name)
        val extension = if (name.contains('.')) "." + name.substringAfterLast('.') else ""
        return "$folder/$stem-($msgId)$extension"
    }

    /** M2: persiste o cursor por canal (não revasculha do zero) e o truncamento. */
    private fun stampSync(monitored: List<JSONObject>, lastIds: Map<String, Long>, truncated: Boolean) {
        val sync = index.meta.optJSONObject("sync") ?: JSONObject().also { index.meta.put("sync", it) }
        val chats = sync.optJSONObject("chats") ?: JSONObject().also { sync.put("chats", it) }
        val at = now()
        for (entry in monitored) {
            val key = entry.getString("key")
            entry.put("lastSyncAt", at)
            lastIds[key]?.let { entry.put("lastId", it) }
            chats.put(key, entry)
        }
        sync.put("lastSyncAt", at)
        sync.put("truncated", truncated)
    }

    private fun rollback(snapshot: JSONObject) {
        index.fromJson(snapshot)
        index.saveNow()
    }

    private fun fail(message: String): SyncReport {
        _state.value = SyncState.Failed(message)
        return SyncReport.failure(message)
    }

    private fun monitoredChats(): List<JSONObject> {
        val chats = index.meta.optJSONObject("sync")?.optJSONObject("chats") ?: return emptyList()
        return chats.keys().asSequence()
            .mapNotNull { key -> chats.optJSONObject(key) }
            .filter { it.optBoolean("on", false) }
            .sortedBy { it.optString("key") }
            .toList()
    }

    private fun chatOf(entry: JSONObject): ChatRef {
        val ref = entry.optJSONObject("ref") ?: return ChatRef.channel(entry.optString("key"), "")
        return ChatRef(
            type = ref.optString("type", "channel"),
            id = ref.optString("id").takeIf { it.isNotEmpty() },
            hash = ref.optString("hash").takeIf { it.isNotEmpty() },
        )
    }

    private fun safeSegment(raw: String): String {
        val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().trimEnd('.')
        return cleaned.ifEmpty { "sem-nome" }.take(120)
    }

    private class SyncCancelled : RuntimeException("cancelada")
}

/**
 * M1: um Mutex por índice. `SyncWorker` (background) e `SyncViewModel`
 * (foreground) compartilham o mesmo `IndexStore`; sem serializar, o rollback
 * de um ciclo apagaria a escrita do outro. `IndexStore` usa identidade
 * (Object.equals), então o mapa por instância é o escopo certo.
 *
 * N2: chaves FRACAS — `VaultSession` cria um `IndexStore` novo a cada unlock;
 * um mapa forte (ConcurrentHashMap) reteria índice + Mutex para sempre. O
 * `lock()` do cofre também chama [release] para soltar na hora.
 */
object SyncLocks {
    private val locks = java.util.WeakHashMap<IndexStore, Mutex>()

    fun forIndex(index: IndexStore): Mutex = synchronized(locks) {
        locks.getOrPut(index) { Mutex() }
    }

    /** Solta o lock do índice (chamado no lock do cofre e nos testes). */
    fun release(index: IndexStore) {
        synchronized(locks) { locks.remove(index) }
    }

    /** Entradas vivas agora (expurga chaves coletadas pelo GC). */
    fun size(): Int = synchronized(locks) { locks.size }
}
