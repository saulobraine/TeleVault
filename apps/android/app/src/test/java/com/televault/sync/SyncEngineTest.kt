package com.televault.sync

import com.televault.index.IndexStore
import com.televault.telegram.ChatRef
import com.televault.telegram.DialogEntry
import com.televault.telegram.EnsuredChannel
import com.televault.telegram.FindIndexResult
import com.televault.telegram.FolderChannelResult
import com.televault.telegram.QrLoginResult
import com.televault.telegram.SendCodeResult
import com.televault.telegram.SignInResult
import com.televault.telegram.TgDocAttribute
import com.televault.telegram.TgDocument
import com.televault.telegram.TgMedia
import com.televault.telegram.TgMessage
import com.televault.telegram.TgUser
import com.televault.telegram.TelegramPort
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * TDD do item 3.1 do plano (Sync engine real) — contrato puro com fakes:
 * sem rede, sem TDLib, sem Electron. O engine lê os canais monitorados de
 * `meta.sync.chats` (on=true), lista mídias remotas pelo `TelegramPort`,
 * detecta as faltantes pelo `partTag` do índice TVLT1, grava no índice e
 * devolve a contagem REAL do que foi gravado (não o que foi "enfileirado").
 *
 * Contrato de produção que estes testes exigem:
 *  - `com.televault.sync.SyncEngine(port, index, now)` com `suspend fun sync(
 *    onProgress: (Int) -> Unit = {}): SyncReport` e `val state: StateFlow<SyncState>`
 *  - `SyncReport(added, scanned, failed, error)` e `SyncState` sealed
 *    (Idle / Running(progress) / Done(added, scanned) / Failed(message))
 *  - `TelegramPort.scanMedia(chat, sinceId = 0L): List<TgMessage>` (default
 *    vazio para não quebrar fakes existentes)
 */
class SyncEngineTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun store(): IndexStore = IndexStore(tmp.newFile("indice.json"))

    private fun media(msgId: Long, fileName: String, size: Long = 1_234): TgMessage =
        TgMessage(
            id = msgId,
            date = 1_700_000_000L,
            media = TgMedia(
                document = TgDocument(
                    size = size,
                    mimeType = "image/jpeg",
                    attributes = listOf(TgDocAttribute(fileName = fileName)),
                    id = "doc-$msgId",
                    accessHash = "hash-$msgId",
                    fileReference = ByteArray(0),
                ),
            ),
        )

    private fun chatEntry(key: String, id: String, title: String, on: Boolean): JSONObject =
        JSONObject()
            .put("key", key)
            .put("title", title)
            .put("kind", "canal")
            .put("ref", JSONObject().put("type", "channel").put("id", id).put("hash", "h-$id"))
            .put("on", on)
            .put("lastId", 0L)

    private fun seedSyncChats(index: IndexStore, vararg entries: JSONObject) {
        val chats = JSONObject()
        for (entry in entries) chats.put(entry.getString("key"), entry)
        index.meta = JSONObject().put("sync", JSONObject().put("chats", chats))
    }

    private fun seedKnownPart(index: IndexStore, msgId: Long, chatId: String) {
        val chat = JSONObject().put("type", "channel").put("id", chatId).put("hash", "h-$chatId")
        val parts = JSONArray().put(JSONObject().put("msgId", msgId).put("size", 1_234L).put("chat", chat))
        // A pasta pai precisa existir no índice (mesma regra ENOENT do desktop).
        index.mkdirp("/Fotos")
        index.putFile("/Fotos/ja-existe.jpg", size = 1_234L, parts = parts)
    }

    /** Fake mínimo do port: só `scanMedia` importa aqui; o resto é contrato. */
    private class FakePort(
        private val mediaByChat: Map<String, List<TgMessage>> = emptyMap(),
        private val failOnChatId: String? = null,
    ) : TelegramPort {
        val scannedChatIds = mutableListOf<String>()
        var truncated: Boolean = false

        override val lastScanTruncated: Boolean get() = truncated

        override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
            val id = chat.id.orEmpty()
            scannedChatIds.add(id)
            if (id == failOnChatId) throw IllegalStateException("offline: falha ao listar canal $id")
            // Contrato: pagina a partir de sinceId (exclusivo), como o TDLib.
            return mediaByChat[id].orEmpty().filter { it.id > sinceId }
        }

        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String) = SendCodeResult.Sent("h", true)
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String) = SignInResult.Success()
        override suspend fun checkPassword(password: String) = true
        override suspend fun me() = TgUser(id = "1")
        override suspend fun ensureChannel() = EnsuredChannel("1", "", "c", false)
        override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int) = ByteArray(0)
        override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray) = true
        override suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String) = TgMessage(1)
        override suspend fun findLatestIndex(knownMsgId: Long?, masterKeyBytes: ByteArray?) =
            FindIndexResult(0, same = true)
        override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String) = 0L
        override suspend fun createFolderChannel(name: String) = FolderChannelResult("channel", "2", "", name)
        override suspend fun listDialogs() = emptyList<DialogEntry>()
        override suspend fun connect() = true
        override suspend fun disconnect() {}
        override suspend fun requestQrLogin(): QrLoginResult = QrLoginResult.Unsupported
        override val isConnected: Boolean get() = true
        override val dcId: Int? = 2
    }

    @Test
    fun `3_1 sync varre so canais monitorados detecta faltantes e grava contagem real`() = runTest {
        val index = store()
        seedSyncChats(
            index,
            chatEntry("c1", "111", "Canal Fotos", on = true),
            chatEntry("c2", "999", "Canal Desligado", on = false),
        )
        seedKnownPart(index, msgId = 42, chatId = "111")
        val nodeFilesBefore = index.stats().files

        val port = FakePort(
            mediaByChat = mapOf(
                "111" to listOf(
                    media(42, "ja-existe.jpg"),
                    media(43, "nova-a.jpg"),
                    media(44, "nova-b.jpg"),
                ),
                "999" to listOf(media(99, "nao-deve-entrar.jpg")),
            ),
        )

        val report = SyncEngine(port, index).sync()

        assertTrue("canais monitorados: só o canal ligado deve ser varrido", port.scannedChatIds == listOf("111"))
        assertEquals("contagem real do que foi gravado", 2, report.added)
        assertEquals("mídias remotas vistas no canal monitorado", 3, report.scanned)
        assertFalse("job não pode terminar Failed", report.failed)
        assertEquals("2 nós novos no índice TVLT1", nodeFilesBefore + 2, index.stats().files)
        val tags = index.usedTags()
        assertTrue("mídia 43 gravada no índice", tags.contains("c111:43"))
        assertTrue("mídia 44 gravada no índice", tags.contains("c111:44"))
        assertFalse("canal desligado não entra no índice", tags.contains("c999:99"))
    }

    @Test
    fun `3_1 sem canais monitorados devolve zero acoes sem tocar no port nem no indice`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c2", "999", "Canal Desligado", on = false))
        val revBefore = index.rev
        val port = FakePort(mediaByChat = mapOf("999" to listOf(media(1, "x.jpg"))))

        val engine = SyncEngine(port, index)
        val report = engine.sync()

        assertEquals(0, report.added)
        assertEquals(0, report.scanned)
        assertFalse(report.failed)
        assertTrue("nenhum canal monitorado → nenhuma chamada remota", port.scannedChatIds.isEmpty())
        assertEquals("índice intocado", revBefore, index.rev)
        assertEquals(SyncState.Done(0, 0), engine.state.value)
    }

    @Test
    fun `3_1 erro do port vira estado Failed sem gravar indice parcial`() = runTest {
        val index = store()
        seedSyncChats(
            index,
            chatEntry("c1", "111", "Canal Bom", on = true),
            chatEntry("c2", "222", "Canal Ruim", on = true),
        )
        val revBefore = index.rev
        val port = FakePort(
            mediaByChat = mapOf("111" to listOf(media(43, "nova-a.jpg"))),
            failOnChatId = "222",
        )

        val engine = SyncEngine(port, index)
        val report = engine.sync()

        assertTrue("falha do port precisa marcar o job como Failed", report.failed)
        assertTrue("mensagem do port preservada", report.error.orEmpty().contains("offline"))
        assertTrue(engine.state.value is SyncState.Failed)
        assertTrue((engine.state.value as SyncState.Failed).message.contains("offline"))
        assertEquals("nada do canal 111 pode ficar gravado", 0, index.stats().files)
        assertTrue("índice sem tags parciais", index.usedTags().isEmpty())
        assertEquals("índice sem escrita parcial", revBefore, index.rev)
    }

    @Test
    fun `3_1 progresso 0 a 100 monotonico durante a varredura`() = runTest {
        val index = store()
        seedSyncChats(
            index,
            chatEntry("c1", "111", "Canal 1", on = true),
            chatEntry("c2", "222", "Canal 2", on = true),
            chatEntry("c3", "333", "Canal 3", on = true),
        )
        val port = FakePort(
            mediaByChat = mapOf(
                "111" to listOf(media(10, "a.jpg")),
                "222" to listOf(media(20, "b.jpg")),
                "333" to listOf(media(30, "c.jpg")),
            ),
        )
        val seen = mutableListOf<Int>()

        val report = SyncEngine(port, index).sync { progress -> seen.add(progress) }

        assertFalse(report.failed)
        assertEquals(3, report.added)
        assertTrue("progresso precisa ser reportado", seen.isNotEmpty())
        assertEquals("começa em 0", 0, seen.first())
        assertEquals("termina em 100", 100, seen.last())
        assertTrue("sempre dentro de 0..100", seen.all { it in 0..100 })
        assertTrue("monotônico não-decrescente", seen.zipWithNext().all { (a, b) -> b >= a })
    }

    // ── Regressões do review (A1/A2/M1/M2/M3/B1) ───────────────────────────

    @Test
    fun `B1 sem porta com canais monitorados nao vira erro no modo demo`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        val engine = SyncEngine(null, index)

        val report = engine.sync()

        assertFalse("modo demo não é falha", report.failed)
        assertTrue("report demarca ausência de sessão", report.noSession)
        assertEquals(0, report.added)
        assertTrue(engine.state.value is SyncState.Done)
        assertEquals("índice intocado sem sessão", 0, index.stats().files)
    }

    @Test
    fun `M2 persiste lastId e o proximo ciclo nao revasculha o ja visto`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        val port = FakePort(
            mediaByChat = mapOf("111" to listOf(media(43, "a.jpg"), media(44, "b.jpg"))),
        )

        val first = SyncEngine(port, index).sync()
        val persistedLastId = index.meta.getJSONObject("sync").getJSONObject("chats").getJSONObject("c1").optLong("lastId")
        assertEquals("último msgId do canal persistido", 44L, persistedLastId)
        assertEquals(2, first.added)

        val second = SyncEngine(port, index).sync()

        assertEquals("segundo ciclo não revê o que já passou", 0, second.scanned)
        assertEquals(0, second.added)
    }

    @Test
    fun `M2 truncamento do backend chega no report e no indice`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        val port = FakePort(mediaByChat = mapOf("111" to listOf(media(43, "a.jpg")))).apply { truncated = true }

        val report = SyncEngine(port, index).sync()

        assertTrue("report sinaliza truncamento", report.truncated)
        assertTrue("índice registra truncamento", index.meta.getJSONObject("sync").getBoolean("truncated"))
    }

    @Test
    fun `M3 parte grava tamanho em claro e cifrado a partir de um bloco real`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        val block = 1_048_576L // ENC_BLOCK_SIZE
        val encSize = block + 100L
        val port = FakePort(mediaByChat = mapOf("111" to listOf(media(43, "grande.bin", size = encSize))))

        SyncEngine(port, index).sync()

        val node = index.nodes.values.first { it.optString("type") == "file" }
        val part = node.getJSONArray("parts").getJSONObject(0)
        assertEquals("encSize real do documento", encSize, part.getLong("encSize"))
        assertEquals("plain do bloco cheio + cauda-28", 1_048_548L + (100L - 28L), part.getLong("size"))
        assertEquals("size do nó = soma em claro", part.getLong("size"), node.getLong("size"))
    }

    @Test
    fun `M3 foto sem nome de documento ganha nome deterministico e tamanho real`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        val photo = TgMessage(
            id = 55,
            date = 1_700_000_000L,
            media = TgMedia(
                photo = com.televault.telegram.TgPhoto(
                    sizes = listOf(
                        com.televault.telegram.TgPhotoSize(type = "s", size = 1_000),
                        com.televault.telegram.TgPhotoSize(type = "x", size = 9_000),
                    ),
                    id = "ph-55",
                    accessHash = "",
                    fileReference = ByteArray(0),
                ),
            ),
        )
        val port = FakePort(mediaByChat = mapOf("111" to listOf(photo)))

        val report = SyncEngine(port, index).sync()

        assertEquals(1, report.added)
        val node = index.nodes.values.first { it.optString("type") == "file" }
        assertTrue("nome determinístico da foto", node.getString("path").endsWith("/foto-55.jpg"))
        assertEquals("tamanho real (maior variante)", 9_000L, node.getJSONArray("parts").getJSONObject(0).getLong("encSize"))
    }

    @Test
    fun `M1 ciclos concorrentes no mesmo indice sao serializados`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        var active = 0
        var maxActive = 0
        val port = object : FakeTelegramPort(mediaByChat = mapOf("111" to listOf(media(60, "x.jpg")))) {
            override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
                active++
                if (active > maxActive) maxActive = active
                kotlinx.coroutines.delay(20)
                active--
                return super.scanMedia(chat, sinceId)
            }
        }

        val a = async { SyncEngine(port, index).sync() }
        val b = async { SyncEngine(port, index).sync() }
        a.await()
        b.await()

        assertEquals("nunca dois ciclos no mesmo índice ao mesmo tempo", 1, maxActive)
    }

    @Test
    fun `A2 cancelamento de coroutine propaga depois do rollback e nao vira Failed`() = runTest {
        val index = store()
        seedSyncChats(index, chatEntry("c1", "111", "Canal Fotos", on = true))
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val port = object : FakeTelegramPort() {
            override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
                gate.await()
                return listOf(media(43, "a.jpg"))
            }
        }
        val engine = SyncEngine(port, index)

        val running = async { engine.sync() }
        kotlinx.coroutines.yield()
        running.cancel()

        val outcome = runCatching { running.await() }
        assertTrue("cancelamento propaga CancellationException", outcome.exceptionOrNull() is kotlinx.coroutines.CancellationException)
        assertFalse("estado não fica Failed", engine.state.value is SyncState.Failed)
        assertEquals("sem escrita parcial", 0, index.stats().files)
    }
}
