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
}
