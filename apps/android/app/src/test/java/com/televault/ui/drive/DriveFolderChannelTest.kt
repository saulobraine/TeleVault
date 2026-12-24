package com.televault.ui.drive

import com.televault.sync.FakeTelegramPort
import com.televault.vault.VaultSession
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Fase 3.3: criar pasta no Drive com o cofre desbloqueado liga um canal novo
 * no Telegram (canal automático da pasta), persistindo o vínculo no índice.
 * Com a opção desligada, nada sai para a rede.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DriveFolderChannelTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())
    @After fun tearDown() = Dispatchers.resetMain()

    private fun session(): VaultSession = VaultSession(tmp.newFolder("vault"))

    @Test
    fun `criar pasta liga canal novo e persiste o vinculo`() {
        val session = session()
        val port = FakeTelegramPort()
        val vm = DriveViewModel(
            sessionProvider = { session },
            portProvider = { port },
            autoCreateFolderChannels = { true },
        )

        vm.createFolder("Fotos 2026")

        assertEquals("canal remoto criado para a pasta", listOf("Fotos 2026"), port.createdChannelNames)
        val pastas = session.index.meta.optJSONObject("pastas")
        assertTrue("vínculo persistido no índice", pastas != null && pastas.has("/fotos 2026"))
    }

    @Test
    fun `com a opcao desligada a pasta e criada sem tocar na rede`() {
        val session = session()
        val port = FakeTelegramPort()
        val vm = DriveViewModel(
            sessionProvider = { session },
            portProvider = { port },
            autoCreateFolderChannels = { false },
        )

        vm.createFolder("Local apenas")

        assertTrue("pasta criada no índice", session.index.get("/Local apenas") != null)
        assertTrue("nenhum canal remoto", port.createdChannelNames.isEmpty())
    }

    @Test
    fun `sem porta a pasta e criada e nenhum vinculo quebrado`() {
        val session = session()
        val vm = DriveViewModel(
            sessionProvider = { session },
            portProvider = { null },
            autoCreateFolderChannels = { true },
        )

        vm.createFolder("Offline")

        assertTrue(session.index.get("/Offline") != null)
        assertTrue(session.index.meta.optJSONObject("pastas")?.has("/offline") != true)
    }
}
