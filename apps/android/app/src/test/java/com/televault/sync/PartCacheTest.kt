package com.televault.sync

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Fase 3.7: cache LRU com teto, download sob demanda e reconexão. */
class PartCacheTest {

    @Test
    fun `estouro do teto remove o item menos usado primeiro`() {
        val cache = PartCache(10)
        cache.put("a", ByteArray(4))
        cache.put("b", ByteArray(4))
        cache.get("a") // "a" vira o mais recente
        cache.put("c", ByteArray(4)) // estoura: sai "b"

        assertTrue(cache.contains("a"))
        assertFalse("LRU: b sai primeiro", cache.contains("b"))
        assertTrue(cache.contains("c"))
        assertEquals(8L, cache.totalBytes)
    }

    @Test
    fun `entrada maior que o teto e descartada sem corromper o cache`() {
        val cache = PartCache(4)
        cache.put("grande", ByteArray(5))
        assertEquals(0, cache.size)
        assertEquals(0L, cache.totalBytes)
    }

    @Test
    fun `put do mesmo key nao duplica bytes`() {
        val cache = PartCache(100)
        cache.put("k", ByteArray(4))
        cache.put("k", ByteArray(6))
        assertEquals(1, cache.size)
        assertEquals(6L, cache.totalBytes)
    }

    @Test
    fun `media fetcher usa cache e so chama o port na primeira leitura`() = runTest {
        val port = FakeTelegramPort(downloadBytes = ByteArray(8) { 7 })
        val cache = PartCache(64)
        val fetcher = MediaFetcher(port, cache)

        val first = fetcher.fetch(77L, 0L, 8)
        val second = fetcher.fetch(77L, 0L, 8)

        assertArrayEquals(first, second)
        assertEquals("segunda leitura veio do cache", 1, port.downloadCalls)
        assertEquals(8L, cache.totalBytes)
    }

    @Test
    fun `sem porta o fetcher falha com mensagem honesta`() = runTest {
        val fetcher = MediaFetcher(null, PartCache(64))
        var message: String? = null
        try {
            fetcher.fetch(1L, 0L, 8)
        } catch (e: IllegalStateException) {
            message = e.message
        }
        assertTrue(message.orEmpty().contains("Sem sessão"))
        assertNull(fetcher.let { runCatching { it.fetch(1L, 0L, 8) }.getOrNull() })
    }

    @Test
    fun `sync reconecta quando o port esta desconectado`() = runTest {
        val index = com.televault.index.IndexStore(File_())
        index.meta = org.json.JSONObject().put(
            "sync",
            org.json.JSONObject().put(
                "chats",
                org.json.JSONObject().put(
                    "c1",
                    org.json.JSONObject()
                        .put("key", "c1")
                        .put("title", "Canal")
                        .put("on", true)
                        .put("ref", org.json.JSONObject().put("type", "channel").put("id", "111")),
                ),
            ),
        )
        val port = FakeTelegramPort(connected = false, connectResult = true)
        val engine = SyncEngine(port, index)

        val report = engine.sync()

        assertFalse("reconectou e sincronizou", report.failed)
        assertTrue("escanou depois de reconectar", port.scannedChatIds.contains("111"))
    }

    @Test
    fun `sync falha honesto quando nao consegue reconectar`() = runTest {
        val index = com.televault.index.IndexStore(File_())
        index.meta = org.json.JSONObject().put(
            "sync",
            org.json.JSONObject().put(
                "chats",
                org.json.JSONObject().put(
                    "c1",
                    org.json.JSONObject()
                        .put("key", "c1")
                        .put("title", "Canal")
                        .put("on", true)
                        .put("ref", org.json.JSONObject().put("type", "channel").put("id", "111")),
                ),
            ),
        )
        val port = FakeTelegramPort(connected = false, connectResult = false)
        val report = SyncEngine(port, index).sync()

        assertTrue(report.failed)
        assertTrue(report.error.orEmpty().contains("Sem conexão"))
        assertTrue("não escaneou nada offline", port.scannedChatIds.isEmpty())
    }

    private fun File_(): java.io.File {
        val file = java.io.File.createTempFile("indice-sync-recon", ".json")
        file.delete()
        return file
    }
}
