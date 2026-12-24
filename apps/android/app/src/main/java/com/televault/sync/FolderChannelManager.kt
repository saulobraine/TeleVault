package com.televault.sync

import com.televault.index.IndexPaths
import com.televault.index.IndexStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

/**
 * Fase 3.3 — pastas vinculadas a canais do Telegram (`FolderChannelManager`).
 *
 * Espelha o desktop (`src/telegram/channels.ts` + `folderMap` em
 * `meta.pastas`): cada pasta vinculada guarda o canal remoto que hospeda as
 * partes dela. Criar pasta com `autoCreateFolderChannels` liga um canal novo
 * (`createFolderChannel`) e persiste o vínculo no índice TVLT1.
 */
class FolderChannelManager(
    private val index: IndexStore,
    private val portProvider: () -> TelegramPort?,
    private val now: () -> Long = { System.currentTimeMillis() },
) {

    data class LinkedFolder(
        val path: String,
        val title: String,
        val channelId: String,
        val missing: Int = 0,
        val totalBytes: Long = 0L,
        val files: Int = 0,
    )

    data class CycleReport(val folders: Int, val missing: Int, val errors: List<String>) {
        val ok: Boolean get() = errors.isEmpty()
    }

    private fun foldersMeta(): JSONObject =
        index.meta.optJSONObject("pastas") ?: JSONObject().also { index.meta.put("pastas", it) }

    /** Cria o canal remoto da pasta (se ainda não existe) e devolve o vínculo. */
    suspend fun ensureChannel(path: String, title: String): LinkedFolder {
        val normalized = IndexPaths.normalize(path)
        require(normalized != "/") { "A raiz não precisa de canal de pasta" }
        val meta = foldersMeta()
        val existing = meta.optJSONObject(IndexPaths.keyOf(normalized))
        if (existing != null) return fromMeta(existing)
        val port = portProvider() ?: throw IllegalStateException("Sem sessão Telegram para criar o canal da pasta")
        val created = port.createFolderChannel(title.take(128))
        val entry = JSONObject()
            .put("path", normalized)
            .put("title", created.title.ifEmpty { title })
            .put("channelId", created.id)
            .put("channelHash", created.hash)
            .put("createdAt", now())
        meta.put(IndexPaths.keyOf(normalized), entry)
        index.mkdirp(normalized)
        index.meta.put("pastas", meta)
        index.saveNow()
        return fromMeta(entry)
    }

    /** Pastas vinculadas, com tamanho real do índice (nada inventado). */
    fun linkedFolders(): List<LinkedFolder> {
        val meta = index.meta.optJSONObject("pastas") ?: return emptyList()
        return meta.keys().asSequence()
            .mapNotNull { key -> meta.optJSONObject(key)?.let { fromMeta(it) } }
            .sortedBy { it.path }
            .toList()
    }

    /**
     * Ciclo de verificação das pastas vinculadas: para cada canal, conta as
     * mídias remotas ausentes do índice, partindo do último `lastId` do canal
     * (B2) e sem reescrever o índice em caso de erro. Erro de um canal não
     * interrompe os outros — volta em `errors`. Cancelamento de coroutine é
     * propagado (A2); ciclos concorrentes são serializados (M1).
     */
    suspend fun cycle(): CycleReport = SyncLocks.forIndex(index).withLock {
        val folders = linkedFolders()
        if (folders.isEmpty()) return@withLock CycleReport(0, 0, emptyList())
        val port = portProvider() ?: return@withLock CycleReport(folders.size, 0, listOf("Sem sessão Telegram"))
        val results = mutableListOf<FolderScan>()
        val errors = mutableListOf<String>()
        for (folder in folders) {
            if (!currentCoroutineContext().isActive) throw CancellationException("ciclo de pastas cancelado")
            try {
                results.add(scanFolder(port, folder))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                errors.add("${folder.path}: ${error.message ?: "falha"}")
            }
        }
        applyFolderScans(results)
        CycleReport(folders.size, results.sumOf { it.missing }, errors)
    }

    private data class FolderScan(val path: String, val missing: Int, val lastId: Long)

    private suspend fun scanFolder(port: TelegramPort, folder: LinkedFolder): FolderScan {
        val chat = ChatRef.channel(folder.channelId, "")
        val known = index.usedTags()
        val sinceId = foldersMeta().optJSONObject(IndexPaths.keyOf(folder.path))?.optLong("lastId") ?: 0L
        val remote = port.scanMedia(chat, sinceId)
        val missing = remote.count { SyncParts.tag(chat, it.id) !in known }
        val maxId = remote.maxOfOrNull { it.id } ?: sinceId
        return FolderScan(folder.path, missing, maxOf(sinceId, maxId))
    }

    /** Persiste os resultados só no fim (ciclo sem escrita parcial), em chave própria. */
    private fun applyFolderScans(scans: List<FolderScan>) {
        val meta = foldersMeta()
        for (scan in scans) {
            val entry = meta.optJSONObject(IndexPaths.keyOf(scan.path)) ?: continue
            entry.put("missing", scan.missing)
            entry.put("lastId", scan.lastId)
            entry.put("lastCycleAt", now())
            meta.put(IndexPaths.keyOf(scan.path), entry)
        }
        index.meta.put("pastas", meta)
        val cycleMeta = index.meta.optJSONObject("sync") ?: JSONObject().also { index.meta.put("sync", it) }
        cycleMeta.put("foldersCycleAt", now())
        cycleMeta.put("foldersCycleMissing", scans.sumOf { it.missing })
        index.saveNow()
    }

    private fun fromMeta(entry: JSONObject): LinkedFolder {
        val path = entry.optString("path")
        val stats = folderStats(path)
        return LinkedFolder(
            path = path,
            title = entry.optString("title"),
            channelId = entry.optString("channelId"),
            missing = entry.optInt("missing"),
            totalBytes = stats.first,
            files = stats.second,
        )
    }

    private fun folderStats(path: String): Pair<Long, Int> {
        var bytes = 0L
        var files = 0
        for (node in index.nodes.values) {
            if (node.optString("type") != "file") continue
            val nodePath = node.optString("path")
            if (!nodePath.startsWith(path.trimEnd('/') + "/")) continue
            files++
            bytes += node.optLong("size")
        }
        return bytes to files
    }
}
