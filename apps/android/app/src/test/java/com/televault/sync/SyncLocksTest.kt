package com.televault.sync

import com.televault.index.IndexStore
import com.televault.vault.VaultSession
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * N2 (Watchtower, follow-up Fase 3): o mapa de Mutex por índice não pode
 * segurar `IndexStore` para sempre — cada unlock de cofre cria um índice novo.
 * Chaves fracas + release no `lock()` do cofre.
 */
class SyncLocksTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun `mesmo indice devolve o mesmo mutex e indices diferentes nao compartilham`() {
        val a = IndexStore(tmp.newFile("a.json"))
        val b = IndexStore(tmp.newFile("b.json"))

        assertSame(SyncLocks.forIndex(a), SyncLocks.forIndex(a))
        assertNotSame(SyncLocks.forIndex(a), SyncLocks.forIndex(b))
        SyncLocks.release(a)
        SyncLocks.release(b)
    }

    @Test
    fun `release solta o mutex para o indice`() {
        val index = IndexStore(tmp.newFile("release.json"))
        val before = SyncLocks.forIndex(index)
        SyncLocks.release(index)
        val after = SyncLocks.forIndex(index)

        assertNotSame("release descarta a entrada antiga", before, after)
        SyncLocks.release(index)
    }

    @Test
    fun `lock do cofre libera o mutex do indice antigo`() {
        val session = VaultSession(tmp.newFolder("vault"))
        val mutex = SyncLocks.forIndex(session.index)
        session.lock()

        assertNotSame("novo unlock teria outro mutex", mutex, SyncLocks.forIndex(session.index))
        SyncLocks.release(session.index)
    }

}
