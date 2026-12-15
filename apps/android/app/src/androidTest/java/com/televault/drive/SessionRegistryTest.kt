package com.televault.drive

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.televault.ui.drive.DriveViewModel
import com.televault.ui.vault.VaultViewModel
import com.televault.vault.VaultSession
import com.televault.vault.VaultSessionRegistry
import org.junit.After
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * P2 sessao (device, TEMP): VaultViewModel cria a VaultSession em filesDir
 * e seta VaultSessionRegistry.current; Drive com o provider DEFAULT lista o
 * indice real (nao o vazio honesto); lock invalida; sessao nova recarrega.
 */
@RunWith(AndroidJUnit4::class)
class SessionRegistryTest {

    private fun await(cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(100)
        }
        assertTrue("timeout", cond())
    }

    @After
    fun cleanup() {
        VaultSessionRegistry.current?.lock()
        VaultSessionRegistry.current = null
    }

    @Test
    fun unlock_publica_sessao_e_drive_lista_indice_real() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        // filesDir TEMP exclusivo deste teste.
        val dir = File(ctx.cacheDir, "p2-session").apply { deleteRecursively(); mkdirs() }
        assertNull("registry nasce vazio", VaultSessionRegistry.current)

        val vault = VaultViewModel(filesDirProvider = { dir })
        vault.unlock("senha-teste-p2")
        await { VaultSessionRegistry.current != null }
        val sess = assertNotNull(VaultSessionRegistry.current).let { VaultSessionRegistry.current }
        assertTrue("sessao desbloqueada (erro=${vault.state.value.error})", sess!!.isUnlocked)

        // Semeia conteudo real no indice da sessao publicada.
        sess.index.mkdir("/Documentos")
        sess.index.putFile("/contrato.pdf", size = 1024L)
        sess.index.saveNow()

        // Drive com provider DEFAULT (registry) — prova a fiacao de producao.
        val drive = DriveViewModel()
        drive.navigateTo("")
        await { drive.state.value.items.isNotEmpty() }
        assertTrue(drive.state.value.items.any { it.name == "Documentos" })
        assertTrue(drive.state.value.items.any { it.name == "contrato.pdf" })

        // Lock invalida a sessao publicada.
        vault.lock()
        await { VaultSessionRegistry.current == null }
        assertNull(VaultSessionRegistry.current)

        // Sessao nova (unlock de novo) recarrega o indice do disco.
        vault.unlock("senha-teste-p2")
        await { VaultSessionRegistry.current != null }
        val reloaded = VaultSessionRegistry.current!!
        reloaded.index.load()
        assertTrue(reloaded.index.get("/Documentos") != null)
        assertTrue(reloaded.index.get("/contrato.pdf") != null)
    }
}
