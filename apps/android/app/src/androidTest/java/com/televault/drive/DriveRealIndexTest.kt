package com.televault.drive

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.televault.ui.drive.DriveViewModel
import com.televault.vault.VaultSession
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * P0-2 do mapa (device, TEMP+fakes): Drive sobre indice real.
 * Sessao TEMP em cacheDir do teste: criar cofre, listar, criar pasta,
 * renomear e apagar de verdade no IndexStore (persistido em disco).
 * Sem sessao o Drive fica vazio honesto (sem DemoData).
 */
@RunWith(AndroidJUnit4::class)
class DriveRealIndexTest {

    private fun awaitIdleVm(vm: DriveViewModel, cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(100)
        }
        assertTrue("timeout aguardando VM", cond())
    }

    @Test
    fun drive_lista_cria_renomeia_apaga_no_indice_real() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val dir = File(ctx.cacheDir, "p04-drive-real").apply { deleteRecursively(); mkdirs() }
        val session = VaultSession(dir)
        session.unlockOrCreate("senha-teste-p04")
        session.index.mkdir("/Documentos")
        session.index.putFile("/contrato.pdf", size = 2048L)
        session.index.saveNow()

        val vm = DriveViewModel(sessionProvider = { session })
        vm.navigateTo("")
        awaitIdleVm(vm) { vm.state.value.items.any { it.name == "Documentos" } }
        assertTrue(vm.state.value.items.any { it.name == "contrato.pdf" })

        vm.createFolder("PastaReal")
        awaitIdleVm(vm) { vm.state.value.items.any { it.name == "PastaReal" } }
        assertTrue(session.index.get("/PastaReal") != null)

        val pasta = vm.state.value.items.first { it.name == "PastaReal" }
        vm.rename(pasta, "PastaRenomeada")
        awaitIdleVm(vm) { vm.state.value.items.any { it.name == "PastaRenomeada" } }
        assertTrue(session.index.get("/PastaRenomeada") != null)
        assertTrue(session.index.get("/PastaReal") == null)

        val sel = vm.state.value.items.first { it.name == "PastaRenomeada" }
        vm.startSelection(sel.id)
        vm.deleteSelected()
        awaitIdleVm(vm) { vm.state.value.items.none { it.name == "PastaRenomeada" } }
        assertEquals(null, session.index.get("/PastaRenomeada"))

        assertTrue(session.index.load())
        assertTrue(session.index.get("/Documentos") != null)
        assertTrue(session.index.get("/contrato.pdf") != null)
    }

    @Test
    fun drive_sem_sessao_fica_vazio_honesto() {
        val vm = DriveViewModel(sessionProvider = { null })
        vm.navigateTo("")
        awaitIdleVm(vm) { !vm.state.value.loading }
        assertEquals(0, vm.state.value.items.size)
    }
}
