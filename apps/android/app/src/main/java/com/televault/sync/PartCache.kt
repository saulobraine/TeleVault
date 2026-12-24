package com.televault.sync

import com.televault.telegram.TelegramPort

/**
 * Fase 3.7 — cache LRU de partes cifradas com teto em bytes.
 *
 * O sync/leitura sob demanda (RangeReader da Fase 6, preview, downloads)
 * passa por aqui: acerto evita rede e o item mais antigo sai quando o teto
 * estoura. Chave = `"<msgId>:<offset>:<limit>"`.
 */
class PartCache(private val capacityBytes: Long) {

    private val entries = LinkedHashMap<String, ByteArray>(16, 0.75f, true)

    var totalBytes: Long = 0L
        private set

    val size: Int get() = entries.size

    fun get(key: String): ByteArray? = entries[key]?.copyOf()

    fun put(key: String, bytes: ByteArray) {
        if (bytes.size.toLong() > capacityBytes) return
        entries.remove(key)?.let { totalBytes -= it.size }
        entries[key] = bytes.copyOf()
        totalBytes += bytes.size
        evict()
    }

    fun clear() {
        entries.clear()
        totalBytes = 0L
    }

    private fun evict() {
        val iterator = entries.entries.iterator()
        while (totalBytes > capacityBytes && iterator.hasNext()) {
            val eldest = iterator.next()
            totalBytes -= eldest.value.size
            iterator.remove()
        }
    }

    fun contains(key: String): Boolean = entries.containsKey(key)
}

/**
 * Fase 3.7 — leitura sob demanda de uma parte cifrada: cache primeiro, rede
 * depois ([TelegramPort.downloadFile]) e o resultado entra no cache LRU.
 */
class MediaFetcher(
    private val port: TelegramPort?,
    private val cache: PartCache,
) {
    suspend fun fetch(msgId: Long, offset: Long, limit: Int): ByteArray {
        val key = "$msgId:$offset:$limit"
        cache.get(key)?.let { return it }
        val activePort = port ?: throw IllegalStateException("Sem sessão Telegram para baixar mídia")
        val bytes = activePort.downloadFile(msgId, offset, limit)
        cache.put(key, bytes)
        return bytes
    }
}
