package com.televault.sync

import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Fase 3.7 — cache LRU de partes cifradas com teto em bytes.
 *
 * M4: acessado de `Dispatchers.IO` (retryMedia/retryAll) e do sync → todo
 * acesso passa por um lock (LinkedHashMap em ordem de acesso e `totalBytes`
 * não são thread-safe sozinhos).
 *
 * A1: a chave inclui a identidade do chat — `msgId` só é único dentro de um
 * chat, então `"<chatKey>:<msgId>:<offset>:<limit>"` evita devolver o
 * conteúdo errado entre canais.
 */
class PartCache(private val capacityBytes: Long) {

    private val lock = ReentrantLock()
    private val entries = LinkedHashMap<String, ByteArray>(16, 0.75f, true)

    @Volatile
    var totalBytes: Long = 0L
        private set

    val size: Int get() = lock.withLock { entries.size }

    fun get(key: String): ByteArray? = lock.withLock { entries[key]?.copyOf() }

    fun put(key: String, bytes: ByteArray) {
        if (bytes.size.toLong() > capacityBytes) return
        lock.withLock {
            entries.remove(key)?.let { totalBytes -= it.size }
            entries[key] = bytes.copyOf()
            totalBytes += bytes.size
            evictLocked()
        }
    }

    fun clear() {
        lock.withLock {
            entries.clear()
            totalBytes = 0L
        }
    }

    fun contains(key: String): Boolean = lock.withLock { entries.containsKey(key) }

    private fun evictLocked() {
        val iterator = entries.entries.iterator()
        while (totalBytes > capacityBytes && iterator.hasNext()) {
            val eldest = iterator.next()
            totalBytes -= eldest.value.size
            iterator.remove()
        }
    }
}

/**
 * Fase 3.7/A1 — leitura sob demanda de uma parte cifrada de um chat: cache
 * primeiro, rede depois ([TelegramPort.downloadMediaFile]) e o resultado entra
 * no cache LRU com a chave qualificada pelo chat.
 */
class MediaFetcher(
    private val port: TelegramPort?,
    private val cache: PartCache,
) {
    suspend fun fetch(chat: ChatRef, msgId: Long, offset: Long, limit: Int): ByteArray {
        val key = cacheKey(chat, msgId, offset, limit)
        cache.get(key)?.let { return it }
        val activePort = port ?: throw IllegalStateException("Sem sessão Telegram para baixar mídia")
        val bytes = activePort.downloadMediaFile(chat, msgId, offset, limit)
        cache.put(key, bytes)
        return bytes
    }

    private fun cacheKey(chat: ChatRef, msgId: Long, offset: Long, limit: Int): String {
        val scope = if (chat.type == "self") "self" else "${chat.type}:${chat.id.orEmpty()}"
        return "$scope:$msgId:$offset:$limit"
    }
}
