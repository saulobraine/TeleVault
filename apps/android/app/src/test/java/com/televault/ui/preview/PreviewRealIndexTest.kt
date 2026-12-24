package com.televault.ui.preview

import com.televault.vault.VaultSession
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Regressões M5/B4 do review da Fase 3: com o cofre desbloqueado o Preview lê
 * o ÍNDICE REAL — msgId fora do índice é erro honesto (nunca `DemoData`
 * inventado) e JSON malformado nos `parts` não derruba a tela.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class PreviewRealIndexTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())
    @After fun tearDown() = Dispatchers.resetMain()

    private fun unlockedSession(): VaultSession {
        val session = VaultSession(tmp.newFolder("vault"))
        session.unlockOrCreate("senha-de-teste-123")
        return session
    }

    private fun seedFile(session: VaultSession, path: String, msgId: Long) {
        session.index.mkdirp("/Docs")
        session.index.putFile(
            path,
            size = 2_048L,
            parts = JSONArray().put(JSONObject().put("msgId", msgId).put("size", 2_048L)),
        )
    }

    @Test
    fun `com cofre desbloqueado o item vem do indice real`() = runTest {
        val session = unlockedSession()
        seedFile(session, "/Docs/contrato.pdf", msgId = 42L)
        val vm = PreviewViewModel(sessionProvider = { session })

        vm.load(42L, "contrato.pdf", "application/pdf", 0L)
        advanceTimeBy(700)
        runCurrent()

        val item = vm.state.value.item
        assertNotNull("item real resolvido pelo índice", item)
        assertEquals("contrato.pdf", item!!.name)
        assertEquals(2_048L, item.sizeBytes)
        assertNull(vm.state.value.error)
    }

    @Test
    fun `msgId fora do indice com cofre desbloqueado e erro honesto sem DemoData`() = runTest {
        val session = unlockedSession()
        val vm = PreviewViewModel(sessionProvider = { session })

        vm.load(999L, "fantasma.jpg", "image/jpeg", 0L)
        advanceTimeBy(700)
        runCurrent()

        assertNull("não pode exibir DemoData como se fosse real", vm.state.value.item)
        assertTrue(
            "erro explica que não está no índice",
            vm.state.value.error.orEmpty().contains("não encontrada"),
        )
    }

    @Test
    fun `parts malformado nao derruba a busca do item real`() = runTest {
        val session = unlockedSession()
        session.index.mkdirp("/Quebrado")
        session.index.putFile(
            "/Quebrado/node.bin",
            size = 10L,
            parts = JSONArray().put("isto-nao-e-um-objeto").put(JSONObject().put("msgId", 77L)),
        )
        val vm = PreviewViewModel(sessionProvider = { session })

        vm.load(77L, "node.bin", "application/octet-stream", 0L)
        advanceTimeBy(700)
        runCurrent()

        val item = vm.state.value.item
        assertNotNull("entrada válida depois da malformada ainda resolve", item)
        assertEquals(77L, item!!.msgId)
    }
}
