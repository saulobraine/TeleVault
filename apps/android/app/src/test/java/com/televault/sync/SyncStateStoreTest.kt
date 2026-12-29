package com.televault.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Fase 3.5: persistência da última sincronização / espaço remoto. */
class SyncStateStoreTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun `snapshot persiste e volta igual depois de reiniciar`() {
        val file = tmp.newFile("sync-state.json")
        val store = SyncStateStore(file)
        store.save(
            SyncStateStore.Snapshot(
                lastSyncAt = 1_700_000_000_000L,
                remoteBytes = 4_096L,
                added = 3,
                scanned = 9,
                ok = true,
                error = null,
            ),
        )

        val loaded = SyncStateStore(file).load()

        assertEquals(1_700_000_000_000L, loaded.lastSyncAt)
        assertEquals(4_096L, loaded.remoteBytes)
        assertEquals(3, loaded.added)
        assertEquals(9, loaded.scanned)
        assertTrue(loaded.ok)
        assertNull(loaded.error)
    }

    @Test
    fun `arquivo ausente ou corrompido devolve snapshot vazio honesto`() {
        val missing = SyncStateStore(java.io.File(tmp.root, "nao-existe.json")).load()
        assertNull(missing.lastSyncAt)
        assertNull(missing.remoteBytes)
        assertFalse(missing.ok)

        val corrupted = tmp.newFile("corrompido.json").apply { writeText("{nao-e-json") }
        val loaded = SyncStateStore(corrupted).load()
        assertNull(loaded.lastSyncAt)
        assertFalse(loaded.ok)
    }

    @Test
    fun `B6 gravacao atomica nao deixa arquivo temporario para tras`() {
        val file = java.io.File(tmp.root, "atomic.json")
        val store = SyncStateStore(file)
        store.save(SyncStateStore.Snapshot(lastSyncAt = 10L, remoteBytes = 20L, ok = true))
        store.save(SyncStateStore.Snapshot(lastSyncAt = 30L, remoteBytes = 40L, ok = true))

        assertTrue("arquivo final existe", file.exists())
        assertFalse("temp removido pelo rename", java.io.File(tmp.root, "atomic.json.tmp").exists())
        assertEquals(30L, SyncStateStore(file).load().lastSyncAt)
    }
}
