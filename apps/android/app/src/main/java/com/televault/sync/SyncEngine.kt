package com.televault.sync

import com.televault.index.IndexStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import com.televault.telegram.TgMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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
 *  - falha do port: rollback do índice (snapshot antes do ciclo) → nenhuma
 *    escrita parcial, estado `Failed`;
 *  - progresso 0..100 monotônico reportado a cada canal;
 *  - `control` permite pausar/retomar/cancelar entre canais.
 *
 * O transporte é injetado — os testes usam um fake, o app usa o
 * [TelegramPort] real (TDLib) ou nenhum (modo demo).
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

    suspend fun sync(onProgress: (Int) -> Unit = {}): SyncReport {
        val monitored = monitoredChats()
        if (monitored.isEmpty()) {
            _state.value = SyncState.Done(0, 0)
            return SyncReport.ok(0, 0)
        }
        val activePort = port ?: return fail("Sem sessão Telegram (modo demo)")
        if (!activePort.isConnected && !activePort.connect()) {
            return fail("Sem conexão com o Telegram")
        }
        val snapshot = JSONObject(index.toJson().toString())
        lastMissing = emptyList()
        onProgress(0)
        _state.value = SyncState.Running(0)
        return try {
            scanAll(activePort, monitored, onProgress)
        } catch (cancelled: SyncCancelled) {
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
        val missing = mutableListOf<MissingMedia>()
        for ((position, entry) in monitored.withIndex()) {
            control.awaitResume()
            if (control.cancelled) throw SyncCancelled()
            val chat = chatOf(entry)
            val media = activePort.scanMedia(chat, entry.optLong("lastId"))
            scanned += media.size
            val result = importMedia(entry, media)
            added += result.added
            missing += result.missing
            val percent = ((position + 1) * 100) / monitored.size
            onProgress(percent)
            _state.value = SyncState.Running(percent)
        }
        lastMissing = missing
        stampSync(monitored)
        index.saveNow()
        onProgress(100)
        _state.value = SyncState.Done(added, scanned)
        return SyncReport.ok(added, scanned)
    }

    private data class Imported(val added: Int, val missing: List<MissingMedia>)

    private fun importMedia(entry: JSONObject, media: List<TgMessage>): Imported {
        val known = index.usedTags()
        val chat = chatOf(entry)
        val chatTitle = entry.optString("title").ifEmpty { "Canal" }
        val folder = "/" + safeSegment(chatTitle)
        var added = 0
        val missing = mutableListOf<MissingMedia>()
        for (message in media) {
            val tag = SyncParts.tag(chat, message.id)
            if (known.contains(tag)) continue
            val name = safeSegment(message.fileName ?: "midia-${message.id}")
            val path = uniquePath(folder, name, message.id)
            index.mkdirp(folder)
            index.putFile(
                path,
                size = message.fileSize ?: 0L,
                parts = JSONArray().put(SyncParts.partJson(chat, message)),
                mtime = (message.date ?: 0L) * 1000L,
            )
            added++
            missing.add(MissingMedia(message.id, name, chatTitle, message.fileSize ?: 0L))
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

    private fun stampSync(monitored: List<JSONObject>) {
        val sync = index.meta.optJSONObject("sync") ?: JSONObject().also { index.meta.put("sync", it) }
        val chats = sync.optJSONObject("chats") ?: JSONObject().also { sync.put("chats", it) }
        val at = now()
        for (entry in monitored) {
            chats.put(entry.getString("key"), entry.put("lastSyncAt", at))
        }
        sync.put("lastSyncAt", at)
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
