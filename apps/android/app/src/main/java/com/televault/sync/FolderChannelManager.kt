package com.televault.sync

import com.televault.index.IndexPaths
import com.televault.index.IndexStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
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
     * mídias remotas ausentes do índice. Erro de um canal não interrompe os
     * outros — volta em `errors` para a UI mostrar.
     */
    suspend fun cycle(): CycleReport {
        val folders = linkedFolders()
        if (folders.isEmpty()) return CycleReport(0, 0, emptyList())
        val port = portProvider() ?: return CycleReport(folders.size, 0, listOf("Sem sessão Telegram"))
        var missing = 0
        val errors = mutableListOf<String>()
        for (folder in folders) {
            val result = runCatching { scanFolder(port, folder) }
            missing += result.getOrDefault(0)
            result.exceptionOrNull()?.let { errors.add("${folder.path}: ${it.message ?: "falha"}") }
        }
        stampFolders(folders, missing)
        index.saveNow()
        return CycleReport(folders.size, missing, errors)
    }

    private suspend fun scanFolder(port: TelegramPort, folder: LinkedFolder): Int {
        val chat = ChatRef.channel(folder.channelId, "")
        val known = index.usedTags()
        val remote = port.scanMedia(chat, 0L)
        val missing = remote.count { SyncParts.tag(chat, it.id) !in known }
        setFolderField(folder.path, "missing", missing)
        return missing
    }

    private fun stampFolders(folders: List<LinkedFolder>, missing: Int) {
        for (folder in folders) setFolderField(folder.path, "lastCycleAt", now())
        index.meta.optJSONObject("pastas")?.put("lastCycleMissing", missing)
    }

    private fun setFolderField(path: String, field: String, value: Any) {
        val meta = foldersMeta()
        val entry = meta.optJSONObject(IndexPaths.keyOf(path)) ?: return
        entry.put(field, value)
        meta.put(IndexPaths.keyOf(path), entry)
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
