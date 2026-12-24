package com.televault.sync

import com.televault.index.IndexStore
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Fase 3.3: canal automático ao criar pasta + pastas vinculadas listadas. */
class FolderChannelManagerTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun store() = IndexStore(tmp.newFile("indice.json"))

    @Test
    fun `criar pasta vinculada cria canal uma vez e persiste no indice`() = runTest {
        val index = store()
        val port = FakeTelegramPort()
        val manager = FolderChannelManager(index, { port }, now = { 1_000L })

        val first = manager.ensureChannel("/Fotos 2026", "Fotos 2026")
        val second = manager.ensureChannel("/Fotos 2026", "Fotos 2026")

        assertEquals("um único canal remoto criado", listOf("Fotos 2026"), port.createdChannelNames)
        assertEquals("900", first.channelId)
        assertEquals("segundo ensure reaproveita o vínculo", first.channelId, second.channelId)
        assertTrue("vínculo persistido em meta.pastas", index.meta.getJSONObject("pastas").has("/fotos 2026"))
        assertTrue("pasta criada no índice TVLT1", index.get("/Fotos 2026") != null)
    }

    @Test
    fun `sem sessao telegram nao cria vinculo e devolve erro honesto`() = runTest {
        val index = store()
        val manager = FolderChannelManager(index, { null }, now = { 1_000L })
        var message: String? = null
        try {
            manager.ensureChannel("/Docs", "Docs")
        } catch (e: IllegalStateException) {
            message = e.message
        }
        assertTrue("erro explica a ausência de sessão", message.orEmpty().contains("Sem sessão"))
        assertFalse(index.meta.optJSONObject("pastas")?.has("/docs") == true)
    }

    @Test
    fun `ciclo conta midias remotas faltantes por pasta vinculada`() = runTest {
        val index = store()
        val port = FakeTelegramPort(
            mediaByChat = mapOf(
                "900" to listOf(
                    FakeTelegramPort.media(10, "a.jpg"),
                    FakeTelegramPort.media(11, "b.jpg"),
                ),
            ),
        )
        val manager = FolderChannelManager(index, { port }, now = { 2_000L })
        val folder = manager.ensureChannel("/Fotos", "Fotos")

        val report = manager.cycle()

        assertEquals("uma pasta vinculada", 1, report.folders)
        assertEquals("as duas mídias estão faltando no índice", 2, report.missing)
        assertTrue("sem erros", report.ok)
        val missing = manager.linkedFolders().first { it.channelId == folder.channelId }.missing
        assertEquals("lacuna persistida no vínculo", 2, missing)
        assertEquals("canal da pasta foi escaneado", listOf("900"), port.scannedChatIds)
    }

    @Test
    fun `erro de um canal nao aborta o ciclo dos outros`() = runTest {
        val index = store()
        val port = FakeTelegramPort(
            mediaByChat = mapOf("900" to listOf(FakeTelegramPort.media(1, "x.jpg"))),
            failOnChatId = "901",
        )
        val manager = FolderChannelManager(index, { port }, now = { 3_000L })
        manager.ensureChannel("/Fotos", "Fotos")
        manager.ensureChannel("/Docs", "Docs")

        val report = manager.cycle()

        assertEquals(2, report.folders)
        assertFalse("erro do canal 901 relatado", report.ok)
        assertTrue(report.errors.any { it.contains("901") || it.contains("/Docs") })
        assertEquals("canal bom ainda contou a faltante", 1, report.missing)
        assertTrue("relatório mínimo do ciclo registrado", index.meta.optJSONObject("pastas") != null)
        assertEquals(1, index.meta.getJSONObject("sync").optInt("foldersCycleMissing"))
    }

    @Test
    fun `linkedFolders traz bytes e arquivos reais do indice`() = runTest {
        val index = store()
        val port = FakeTelegramPort()
        val manager = FolderChannelManager(index, { port }, now = { 4_000L })
        manager.ensureChannel("/Midia", "Midia")
        index.putFile("/Midia/foto.jpg", size = 500L, parts = org.json.JSONArray())
        index.putFile("/Midia/video.mp4", size = 1_500L, parts = org.json.JSONArray())

        val folder = manager.linkedFolders().single()

        assertEquals(2, folder.files)
        assertEquals(2_000L, folder.totalBytes)
        assertEquals("/Midia", folder.path)
    }
}
