package com.televault.ui.navigation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 11 da matriz (deltas §11): parser dos deep links `televault://`
 * e rotas-alvo `drive/folder/{path}` e `preview/{msgId}?part&name`.
 *
 * O overload puro [TeleVaultDeepLinks.parse] recebe host + segmentos + query
 * para ser exercitável em JVM sem android.net.Uri.
 */
class TeleVaultDeepLinksTest {

    private fun route(host: String?, segments: List<String>, params: Map<String, String> = emptyMap()): String? =
        TeleVaultDeepLinks.parse(host, segments) { key -> params[key] }

    @Test
    fun `preview carrega msgId part e name`() {
        val result = route(
            host = "preview",
            segments = listOf("8841203"),
            params = mapOf("part" to "2", "name" to "aniversario-2026.jpg"),
        )
        assertEquals("preview/8841203?part=2&name=aniversario-2026.jpg", result)
    }

    @Test
    fun `preview sem part assume zero`() {
        val result = route(host = "preview", segments = listOf("42"), params = mapOf("name" to "a.pdf"))
        assertEquals("preview/42?part=0&name=a.pdf", result)
    }

    @Test
    fun `drive folder usa a rota drive slash folder`() {
        val result = route(host = "drive", segments = listOf("folder", "fotos/2026"))
        assertEquals("drive/folder/fotos%2F2026", result)
    }

    @Test
    fun `drive sem folder cai na raiz`() {
        assertEquals("drive", route(host = "drive", segments = emptyList()))
        assertEquals("drive", route(host = "drive", segments = listOf("folder")))
    }

    @Test
    fun `destinos top level continuam mapeados`() {
        assertEquals("sync", route("sync", emptyList()))
        assertEquals("audit", route("audit", emptyList()))
        assertEquals("settings", route("settings", emptyList()))
        assertEquals("logs", route("logs", emptyList()))
        assertEquals("transfers", route("transfers", emptyList()))
    }

    @Test
    fun `host desconhecido ou msgId invalido retorna null`() {
        assertNull(route("nada", emptyList()))
        assertNull(route("preview", listOf("nao-numero")))
        assertNull(route(null, emptyList()))
    }

    @Test
    fun `B1 nome com path traversal vai url-encoded na rota e e contido no filesystem`() {
        val hostile = "../../../data/indice.json"
        val result = route(
            host = "preview",
            segments = listOf("7"),
            params = mapOf("part" to "1", "name" to hostile),
        )
        // N2: a rota preserva o nome (exibição), mas URL-encoded — a barra vira
        // %2F e não permite injetar query/segmento extra.
        assertEquals("preview/7?part=1&name=..%2F..%2F..%2Fdata%2Findice.json", result)
        // A trava real é a fronteira de filesystem (SafeName), provada em DriveMoveTest.
        assertEquals("indice.json", com.televault.ui.components.SafeName.sanitize(hostile))
    }

    @Test
    fun `N2 nome de exibicao preserva simbolos e unicode`() {
        val display = "foto & vídeo #1 + final (ok)'s.jpg"
        val result = route(
            host = "preview",
            segments = listOf("9"),
            params = mapOf("part" to "0", "name" to display),
        )
        assertTrue("nome preservado na rota: $result", result!!.contains("name=foto%20%26%20v%C3%ADdeo"))
        // A rota não mutila o título: & + # ' e acento continuam lá (só URL-encoded).
        assertTrue("símbolos preservados: $result", result.contains("%23") && result.contains("%2B"))
        assertTrue("acento preservado: $result", result.contains("%C3%AD"))
        // A sanitização só acontece na fronteira de filesystem (SafeName) e ali
        // troca o que é proibido por _, sem nunca deixar separador de caminho.
        val onDisk = com.televault.ui.components.SafeName.sanitize(display, fallback = "")
        assertTrue("nome em disco não vazio", onDisk.isNotBlank())
        assertTrue("sem separador no nome em disco", !onDisk.contains("/") && !onDisk.contains("\\"))
        assertTrue("emoji/unicode sobrevive no título da rota", route(
            host = "preview", segments = listOf("10"),
            params = mapOf("name" to "férias 🏖️.jpg"),
        )!!.contains("name=f%C3%A9rias%20%F0%9F%8F%96%EF%B8%8F.jpg"))
    }

    @Test
    fun `M11 handoff de mime por msgId nao polui a URL`() {
        PreviewTypeHandoff.clear()
        PreviewTypeHandoff.put(77, "image/jpeg")
        assertEquals("image/jpeg", PreviewTypeHandoff.peek(77))
        assertEquals("image/jpeg", PreviewTypeHandoff.take(77))
        assertEquals(null, PreviewTypeHandoff.take(78))
        PreviewTypeHandoff.clear()
    }

    @Test
    fun `N1 handoff e LRU de 16 entradas e take consome`() {
        PreviewTypeHandoff.clear()
        for (id in 1L..20L) PreviewTypeHandoff.put(id, "image/png")
        assertEquals("a entrada mais antiga sai do LRU", null, PreviewTypeHandoff.peek(1L))
        assertEquals("image/png", PreviewTypeHandoff.peek(20L))
        assertEquals("image/png", PreviewTypeHandoff.take(20L))
        assertEquals("take consome", null, PreviewTypeHandoff.peek(20L))
        PreviewTypeHandoff.clear()
    }

    @Test
    fun `rota tipada de preview usa part antes de name`() {
        assertEquals(
            "preview/9?part=3&name=nota.txt",
            TeleVaultRoute.Preview(msgId = 9, name = "nota.txt", part = 3).route,
        )
    }
}
