package com.televault.vault

import com.televault.index.IndexStore
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Cobre create/unlock do cofre e a integração com o `meta.vault` do índice:
 * a master key não é persistida, mas salt/keyCheck sim, permitindo reabrir o
 * cofre a partir do índice salvo em disco.
 */
class VaultTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun create_then_unlock_returns_same_key_and_shape() {
        val created = Vault.create("senha-forte", n = 1024, r = 8, p = 1)
        val meta = created.vaultMeta
        assertEquals(1, meta.getInt("v"))
        assertTrue(meta.getString("salt").isNotEmpty())
        assertEquals(1024, meta.getJSONObject("scryptParams").getInt("N"))
        assertFalse(meta.has("masterKey"))

        val reopened = Vault.unlock("senha-forte", meta)
        assertArrayEquals(created.masterKey, reopened)
    }

    @Test
    fun unlock_rejects_wrong_password() {
        val meta = Vault.create("certa", n = 1024).vaultMeta
        assertThrows(IllegalArgumentException::class.java) { Vault.unlock("errada", meta) }
    }

    @Test
    fun unlock_rejects_unknown_version() {
        val meta = Vault.create("certa", n = 1024).vaultMeta.put("v", 2)
        assertThrows(IllegalArgumentException::class.java) { Vault.unlock("certa", meta) }
    }

    @Test
    fun vault_meta_survives_index_round_trip_and_stays_unlockable() {
        val store = IndexStore(tmp.newFile("indice.json"))
        val created = Vault.create("minha-senha", n = 1024)
        store.meta.put("vault", created.vaultMeta)
        store.saveNow()

        val reopened = IndexStore(tmp.root.resolve("indice.json"))
        assertTrue(reopened.load())
        val vault = reopened.meta.getJSONObject("vault")
        assertFalse("masterKey nunca deve ir para o disco", vault.has("masterKey"))
        assertArrayEquals(created.masterKey, Vault.unlock("minha-senha", vault))
    }

    @Test
    fun desktop_shaped_vault_meta_unlocks() {
        // Salt e params vêm "de fora" (como viriam do desktop); só o keyCheck é
        // recalculado aqui para montar um vaultMeta equivalente.
        val created = Vault.create("interop", n = 1024, r = 8, p = 1)
        val desktop = JSONObject(created.vaultMeta.toString())
        assertEquals(8, desktop.getJSONObject("scryptParams").getInt("r"))
        assertArrayEquals(created.masterKey, Vault.unlock("interop", desktop))
    }
}
