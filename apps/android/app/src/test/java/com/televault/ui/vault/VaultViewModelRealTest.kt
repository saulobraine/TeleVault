package com.televault.ui.vault

import com.televault.index.IndexStore
import com.televault.vault.Vault
import com.televault.vault.VaultSession
import com.televault.vault.VaultSessionRegistry
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Fase 2 (2.2/2.3/2.4/2.6): o VaultViewModel opera o cofre REAL — criar,
 * desbloquear (senha errada rejeita), trocar senha, exportar/importar TVKEY1,
 * bloquear e remover. O cofre é semeado com N=1024 para o teste ser rápido.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VaultViewModelRealTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        VaultSessionRegistry.lockAndClear()
    }

    @After fun tearDown() {
        VaultSessionRegistry.lockAndClear()
        Dispatchers.resetMain()
    }

    private fun seedVault(password: String = "senha-mestra-forte") {
        val vaultDir = File(tmp.root, "vault").apply { mkdirs() }
        val index = IndexStore(File(vaultDir, "indice.json"))
        val created = Vault.create(password, n = 1024)
        index.meta.put("vault", created.vaultMeta)
        index.saveNow()
    }

    private fun vm() = VaultViewModel(filesDirProvider = { tmp.root })

    /** Avança o relógio virtual (delays do VM) e espera o IO real terminar. */
    private fun TestScope.settle(timeoutMs: Long = 4_000L, condition: () -> Boolean) {
        advanceTimeBy(1_200)
        runCurrent()
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
            runCurrent()
        }
    }

    @Test
    fun `2_1 desbloquear com senha errada rejeita e com a certa abre a sessao`() = runTest {
        seedVault()
        val vm = vm()

        vm.unlock("senha-errada")
        settle { vm.state.value.error != null }
        assertEquals(VaultViewModel.Status.Locked, vm.state.value.status)
        assertTrue(vm.state.value.error.orEmpty().contains("incorreta"))
        assertNull("sessão não publicada com senha errada", VaultSessionRegistry.current)

        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }
        assertEquals(VaultViewModel.Status.Unlocked, vm.state.value.status)
        assertNotNull(VaultSessionRegistry.current?.masterKeyForTransfer())
    }

    @Test
    fun `2_4 bloquear o cofre zera a chave e exige desbloqueio de novo`() = runTest {
        seedVault()
        val vm = vm()
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }

        vm.lock()

        assertEquals(VaultViewModel.Status.Locked, vm.state.value.status)
        assertNull("sessão descartada no lock", VaultSessionRegistry.current)
    }

    @Test
    fun `2_3 trocar senha pelo VM exige a atual e passa a aceitar a nova`() = runTest {
        seedVault()
        val vm = vm()
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }

        vm.changePassword("senha-errada", "nova-senha-forte-123", "nova-senha-forte-123")
        settle { vm.state.value.error != null }
        assertTrue("senha atual errada relatada", vm.state.value.error.orEmpty().contains("incorreta"))
        vm.consumeMessage()

        vm.consumeMessage()
        vm.changePassword("senha-mestra-forte", "nova-senha-forte-123", "nova-senha-forte-123")
        settle { vm.state.value.successMessage != null }
        assertTrue(vm.state.value.successMessage.orEmpty().contains("Senha alterada"))

        vm.lock()
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.error != null }
        assertTrue("senha antiga não abre mais", vm.state.value.error.orEmpty().contains("incorreta"))
        vm.consumeMessage()

        vm.unlock("nova-senha-forte-123")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }
        assertEquals(VaultViewModel.Status.Unlocked, vm.state.value.status)
    }

    @Test
    fun `2_2 exportar TVKEY1 grava arquivo e importar em outra sessao desbloqueia`() = runTest {
        seedVault()
        val vm = vm()
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }

        vm.consumeMessage()
        vm.exportKey()
        settle { vm.state.value.successMessage != null }
        assertTrue(vm.state.value.successMessage.orEmpty().contains("Chave exportada"))
        val exported = File(tmp.root, "exports").listFiles()?.firstOrNull()
        assertNotNull("arquivo TVKEY1 gerado", exported)
        val raw = exported!!.readText()
        assertTrue(raw.contains("TVKEY1"))

        // Nova sessão (outro aparelho): importa o mesmo arquivo.
        VaultSessionRegistry.lockAndClear()
        val destDir = File(tmp.root, "destino").apply { mkdirs() }
        val vm2 = VaultViewModel(filesDirProvider = { destDir })
        vm2.importKey(raw)
        settle { vm2.state.value.status == VaultViewModel.Status.Unlocked }

        assertEquals(VaultViewModel.Status.Unlocked, vm2.state.value.status)
        assertNotNull(VaultSessionRegistry.current?.masterKeyForTransfer())
    }

    @Test
    fun `2_6 remover cofre apaga o indice local e volta para NoVault`() = runTest {
        seedVault()
        val vm = vm()
        vm.unlock("senha-mestra-forte")
        settle { vm.state.value.status == VaultViewModel.Status.Unlocked }
        assertTrue(File(tmp.root, "vault/indice.json").exists())

        vm.removeVault()

        assertEquals(VaultViewModel.Status.NoVault, vm.state.value.status)
        assertFalse("índice apagado", File(tmp.root, "vault/indice.json").exists())
        assertNull(VaultSessionRegistry.current)
    }
}
