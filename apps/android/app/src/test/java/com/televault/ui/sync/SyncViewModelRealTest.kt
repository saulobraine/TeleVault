package com.televault.ui.sync

import com.televault.index.IndexStore
import com.televault.sync.FakeTelegramPort
import com.televault.sync.SyncStateStore
import com.televault.telegram.ChatRef
import com.televault.telegram.TgMessage
import com.televault.ui.model.SyncStatus
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Fase 3.2/3.5: o SyncViewModel dirige o SyncEngine REAL (porta fake) e
 * reflete progresso, mídia faltante, pastas e última sincronização persistida.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SyncViewModelRealTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())
    @After fun tearDown() = Dispatchers.resetMain()

    private fun indexWithChannel(): IndexStore {
        val index = IndexStore(tmp.newFile("indice-${System.nanoTime()}.json"))
        val chat = JSONObject()
            .put("key", "c1")
            .put("title", "Canal Fotos")
            .put("kind", "canal")
            .put("ref", JSONObject().put("type", "channel").put("id", "111"))
            .put("on", true)
            .put("lastId", 0L)
        index.meta = JSONObject().put("sync", JSONObject().put("chats", JSONObject().put("c1", chat)))
        return index
    }

    private fun awaitIdle(vm: SyncViewModel, timeoutMs: Long = 4_000L) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (vm.state.value.status == SyncStatus.Syncing && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
        }
    }

    @Test
    fun `sync real reporta progresso final, faltantes e persiste ultima sincronizacao`() {
        val index = indexWithChannel()
        val port = FakeTelegramPort(
            mediaByChat = mapOf(
                "111" to listOf(FakeTelegramPort.media(43, "nova-a.jpg"), FakeTelegramPort.media(44, "nova-b.jpg")),
            ),
        )
        val stateFile = File(tmp.root, "sync-state.json")
        val vm = SyncViewModel(
            indexProvider = { index },
            portProvider = { port },
            stateStoreProvider = { SyncStateStore(stateFile) },
        )

        vm.syncNow()
        awaitIdle(vm)

        val state = vm.state.value
        assertEquals(SyncStatus.Done, state.status)
        assertEquals(1f, state.progress)
        assertEquals("duas mídias faltantes reais", 2, state.missing.size)
        assertNotNull("última sincronização registrada", state.lastSyncAt)
        val persisted = SyncStateStore(stateFile).load()
        assertEquals(2, persisted.added)
        assertTrue(persisted.ok)
        assertEquals(2, index.stats().files)
    }

    @Test
    fun `cofre bloqueado vira erro honesto sem chamar a rede`() {
        val port = FakeTelegramPort()
        val vm = SyncViewModel(indexProvider = { null }, portProvider = { port }, stateStoreProvider = { null })

        vm.syncNow()

        assertEquals(SyncStatus.Error, vm.state.value.status)
        assertTrue(vm.state.value.error.orEmpty().contains("Cofre bloqueado"))
        assertTrue("nada foi para a rede", port.scannedChatIds.isEmpty())
    }

    @Test
    fun `pausar e retomar honram o estado e cancelar volta para pendente`() {
        val index = indexWithChannel()
        val gate = CompletableDeferred<Unit>()
        val port = object : FakeTelegramPort() {
            override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
                gate.await()
                return listOf(FakeTelegramPort.media(50, "gated.jpg"))
            }
        }
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { port }, stateStoreProvider = { null })

        vm.syncNow()
        assertEquals("começou", SyncStatus.Syncing, vm.state.value.status)
        vm.pauseOrResume()
        assertEquals("pausado", SyncStatus.Paused, vm.state.value.status)
        vm.pauseOrResume()
        assertEquals("retomado", SyncStatus.Syncing, vm.state.value.status)

        gate.complete(Unit)
        awaitIdle(vm)
        assertEquals(SyncStatus.Done, vm.state.value.status)

        vm.cancelSync()
        assertEquals(SyncStatus.Pending, vm.state.value.status)
        assertEquals(0f, vm.state.value.progress)
        assertFalse("cancelar não deixa erro", vm.state.value.error != null)
    }

    @Test
    fun `canais monitorados do indice aparecem na tela`() {
        val index = indexWithChannel()
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { FakeTelegramPort() }, stateStoreProvider = { null })

        val chats = vm.state.value.chats

        assertEquals(1, chats.size)
        assertEquals("Canal Fotos", chats.first().title)
        assertEquals(111L, chats.first().id)
    }

    // ── Regressões do review (A2/B1/B5/M4) ──────────────────────────────────

    @Test
    fun `A2 cancelar no meio do ciclo nao vira erro e nao grava indice parcial`() {
        val index = indexWithChannel()
        val gate = CompletableDeferred<Unit>()
        val port = object : FakeTelegramPort() {
            override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
                gate.await()
                return listOf(FakeTelegramPort.media(50, "gated.jpg"))
            }
        }
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { port }, stateStoreProvider = { null })

        vm.syncNow()
        assertEquals(SyncStatus.Syncing, vm.state.value.status)
        vm.cancelSync()
        gate.complete(Unit)
        Thread.sleep(150)

        val state = vm.state.value
        assertEquals("cancelar volta para Pending", SyncStatus.Pending, state.status)
        assertEquals("sem erro após cancelar", null, state.error)
        assertEquals("sem toast de falha", "Sincronização cancelada", state.toast)
        assertEquals("índice sem escrita parcial", 0, index.stats().files)
    }

    @Test
    fun `B1 modo demo sem porta nao vira erro`() {
        val index = indexWithChannel()
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { null }, stateStoreProvider = { null })

        vm.syncNow()
        awaitIdle(vm)

        val state = vm.state.value
        assertEquals("demo termina Done", SyncStatus.Done, state.status)
        assertEquals("sem erro no demo", null, state.error)
        assertTrue("toast explica o modo demo", state.toast.orEmpty().contains("Modo demo"))
    }

    @Test
    fun `B5 canal monitorado nunca sincronizado aparece pendente e nao concluido`() {
        val index = indexWithChannel()
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { FakeTelegramPort() }, stateStoreProvider = { null })

        val chat = vm.state.value.chats.single()

        assertEquals(SyncStatus.Pending, chat.status)
        assertEquals(0f, chat.progress)
        assertEquals("nada medido ainda", 0, chat.mediaDone)
    }

    @Test
    fun `M4 retryAll nao reentra enquanto a rodada anterior esta em curso`() {
        val index = indexWithChannel()
        val gate = CompletableDeferred<Unit>()
        val port = object : FakeTelegramPort() {
            override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> =
                listOf(FakeTelegramPort.media(70, "faltante.jpg"))

            override suspend fun downloadMediaFile(chat: ChatRef, msgId: Long, offset: Long, limit: Int): ByteArray {
                gate.await()
                downloadCalls++
                return ByteArray(4) { 1 }
            }
        }
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { port }, stateStoreProvider = { null })
        vm.syncNow()
        awaitIdle(vm)
        assertEquals("uma faltante após o ciclo", 1, vm.state.value.missing.size)

        vm.retryAll()
        assertTrue("rodada marcada como em curso", vm.state.value.verifying)
        vm.retryAll() // guarda de reentrância: não dispara segunda rodada

        gate.complete(Unit)
        val deadline = System.currentTimeMillis() + 3_000L
        while (vm.state.value.verifying && System.currentTimeMillis() < deadline) Thread.sleep(10)

        assertEquals("uma única rodada de download", 1, port.downloadCalls)
        assertFalse("rodada encerrada", vm.state.value.verifying)
    }

    @Test
    fun `M5 com sessao real a tela recebe logs reais do ciclo e nao DemoData`() {
        val index = indexWithChannel()
        val port = FakeTelegramPort(mediaByChat = mapOf("111" to listOf(FakeTelegramPort.media(43, "a.jpg"))))
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { port }, stateStoreProvider = { null })

        vm.syncNow()
        awaitIdle(vm)

        val state = vm.state.value
        assertTrue("há sessão real", state.hasSession)
        assertTrue("logs reais do ciclo presentes", state.recentLogs.any { it.tag == "sync" })
        assertTrue("log de conclusão com contagem real", state.recentLogs.any { it.message.contains("1 novas") })
    }

    // ── Regressão N1 (Watchtower): dois canais com o mesmo msgId ────────────

    @Test
    fun `N1 dois canais com o mesmo msgId geram linhas distintas e download no chat certo`() {
        val index = IndexStore(tmp.newFile("indice-n1-${System.nanoTime()}.json"))
        val chats = JSONObject()
        for ((key, id) in listOf("c1" to "111", "c2" to "222")) {
            chats.put(
                key,
                JSONObject()
                    .put("key", key)
                    .put("title", "Canal $id")
                    .put("kind", "canal")
                    .put("ref", JSONObject().put("type", "channel").put("id", id))
                    .put("on", true)
                    .put("lastId", 0L),
            )
        }
        index.meta = JSONObject().put("sync", JSONObject().put("chats", chats))
        val port = object : FakeTelegramPort() {
            override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> =
                listOf(FakeTelegramPort.media(43, "mesmo-id.jpg"))

            override suspend fun downloadMediaFile(chat: ChatRef, msgId: Long, offset: Long, limit: Int): ByteArray {
                downloadChatIds.add(chat.id.orEmpty())
                return ByteArray(4) { 1 }
            }
        }
        val vm = SyncViewModel(indexProvider = { index }, portProvider = { port }, stateStoreProvider = { null })

        vm.syncNow()
        awaitIdle(vm)

        val missing = vm.state.value.missing
        assertEquals("as duas mídias do mesmo msgId aparecem", 2, missing.size)
        assertEquals("chaves distintas no LazyColumn", 2, missing.map { it.key }.toSet().size)

        // Baixar a mídia do canal 222 precisa usar o chat 222 (não o 111).
        val doCanal222 = missing.first { it.chatId == "222" }
        vm.retryMedia(doCanal222)
        val deadline = System.currentTimeMillis() + 3_000L
        while (port.downloadChatIds.isEmpty() && System.currentTimeMillis() < deadline) Thread.sleep(10)

        assertEquals("download foi para o chat de origem", listOf("222"), port.downloadChatIds)
        assertEquals("a outra mídia continua faltante", listOf("111"), vm.state.value.missing.map { it.chatId })
    }
}
