package com.televault.vault

import com.televault.crypto.VaultCrypto
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Fase 2 — cofre real: unlock com scrypt/AES-GCM contra o índice TVLT1,
 * troca de senha (rekey), remoção local e zero-knowledge em disco.
 */
class VaultPhase2Test {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun session(folder: String = "vault"): VaultSession =
        VaultSession(java.io.File(tmp.root, folder).apply { mkdirs() })

    /** Cria cofre rápido (N=1024) direto no índice para os testes de fluxo. */
    private fun seedVault(session: VaultSession, password: String = "senha-mestra-forte") {
        val created = Vault.create(password, n = 1024)
        session.index.meta.put("vault", created.vaultMeta)
        session.index.saveNow()
    }

    // ── 2.1 unlock real ─────────────────────────────────────────────────────

    @Test
    fun `2_1 unlock real com scrypt N=32768 rejeita senha errada e aceita a certa`() {
        val created = Vault.create("senha-mestra-forte") // parâmetros default do desktop
        assertEquals(32768, created.vaultMeta.getJSONObject("scryptParams").getInt("N"))

        val derived = Vault.unlock("senha-mestra-forte", created.vaultMeta)
        assertArrayEquals(created.masterKey, derived)

        var rejected = false
        try {
            Vault.unlock("senha-errada", created.vaultMeta)
        } catch (_: IllegalArgumentException) {
            rejected = true
        }
        assertTrue("chave errada rejeita", rejected)
    }

    @Test
    fun `2_1 sessao desbloqueada mantem a chave so em memoria e nunca grava em disco`() {
        val s = session()
        seedVault(s)
        s.unlockOrCreate("senha-mestra-forte")

        assertTrue(s.isUnlocked)
        val key = s.masterKeyForTransfer()!!
        val indexText = java.io.File(tmp.root, "vault/indice.json").readText()
        assertFalse("índice não pode conter a chave mestra", indexText.contains(VaultCrypto.b64(key)))
        assertFalse("índice não tem campo masterKey", indexText.contains("masterKey"))
        assertTrue("vaultMeta público presente", indexText.contains("keyCheck"))
    }

    // ── 2.3 troca de senha real ─────────────────────────────────────────────

    @Test
    fun `2_3 trocar senha re-embrulha as fileKeys e a senha antiga deixa de abrir`() {
        val s = session()
        seedVault(s)
        s.unlockOrCreate("senha-mestra-forte")
        s.addTestFile()
        val filePath = s.listRootFiles().first().first

        s.changePassword("senha-mestra-forte", "nova-senha-forte-123")

        // Fecha e reabre só com a senha nova
        s.lock()
        assertFalse(s.isUnlocked)
        s.unlockOrCreate("nova-senha-forte-123")
        assertTrue("senha nova abre", s.isUnlocked)
        assertTrue("arquivo continua legível após rekey", s.readFile(filePath).isNotEmpty())

        // A senha antiga não abre mais
        s.lock()
        var rejected = false
        try {
            s.unlockOrCreate("senha-mestra-forte")
        } catch (_: IllegalArgumentException) {
            rejected = true
        }
        assertTrue("senha antiga rejeitada após rekey", rejected)
    }

    @Test
    fun `2_3 senha atual errada nao altera o cofre (rollback)`() {
        val s = session()
        seedVault(s)
        s.unlockOrCreate("senha-mestra-forte")
        s.addTestFile()
        val before = java.io.File(tmp.root, "vault/indice.json").readText()

        var message: String? = null
        try {
            s.changePassword("senha-que-nao-e-a-atual", "nova-senha-forte-123")
        } catch (e: IllegalArgumentException) {
            message = e.message
        }

        assertTrue(message.orEmpty().contains("atual incorreta"))
        assertTrue("sessão continua desbloqueada", s.isUnlocked)
        assertEquals("índice intacto", before, java.io.File(tmp.root, "vault/indice.json").readText())
    }

    // ── 2.2 export/import TVKEY1 na sessão ──────────────────────────────────

    @Test
    fun `2_2 exportar e importar TVKEY1 em outra sessao desbloqueia o cofre`() {
        val source = session("origem")
        seedVault(source)
        source.unlockOrCreate("senha-mestra-forte")
        val exported = source.exportKeyPayload()

        val target = session("destino")
        val message = target.importKeyPayload(exported)

        assertTrue(target.isUnlocked)
        assertTrue(message.contains("importada"))
        assertNotNull("vault importado gravado no índice", target.index.meta.optJSONObject("vault"))
        // A chave importada abre um arquivo do cofre de origem? Mesmo índice não existe aqui;
        // o que importa é a chave mestra bater com o vaultMeta importado.
        val meta = target.index.meta.getJSONObject("vault")
        assertArrayEquals(source.masterKeyForTransfer(), Vault.unlock("senha-mestra-forte", meta))
    }

    // ── 2.6 remover cofre local ─────────────────────────────────────────────

    @Test
    fun `2_6 remover cofre apaga indice e partes e bloqueia a sessao`() {
        val s = session()
        seedVault(s)
        s.unlockOrCreate("senha-mestra-forte")
        s.addTestFile()
        assertTrue(java.io.File(tmp.root, "vault/indice.json").exists())
        assertTrue(java.io.File(tmp.root, "vault/parts").exists())

        s.removeLocalVault()

        assertFalse("sessão bloqueada", s.isUnlocked)
        assertFalse("índice apagado", java.io.File(tmp.root, "vault/indice.json").exists())
        assertFalse("partes apagadas", java.io.File(tmp.root, "vault/parts").exists())
    }

    // ── 2.5/2.7 chave lembrada ──────────────────────────────────────────────

    @Test
    fun `2_5 chave lembrada desbloqueia sem senha quando confere e e rejeitada quando nao`() {
        val s = session()
        seedVault(s)
        s.unlockOrCreate("senha-mestra-forte")
        val key = s.masterKeyForTransfer()!!
        s.lock()

        assertTrue("chave certa desbloqueia", s.adoptRememberedKey(key))
        assertTrue(s.isUnlocked)

        s.lock()
        val other = ByteArray(32) { 9 }
        assertFalse("chave de outro cofre rejeitada", s.adoptRememberedKey(other))
        assertFalse(s.isUnlocked)
    }

    @Test
    fun `2_7 chave lembrada e guardada pelo SecretStore e o disco nao recebe texto claro`() {
        val s = session()
        seedVault(s)
        s.unlockOrCreate("senha-mestra-forte")
        val store = InMemorySecretStore()
        s.rememberMasterKey(store)

        val key = s.masterKeyForTransfer()!!
        assertArrayEquals(key, store.load(VaultSession.REMEMBER_ALIAS))
        val rawFile = java.io.File(tmp.root, "vault/indice.json").readBytes()
        assertFalse(
            "bytes da chave não aparecem no índice",
            String(rawFile, Charsets.ISO_8859_1).contains(String(key, Charsets.ISO_8859_1)),
        )

        s.forgetRememberedKey(store)
        assertEquals(null, store.load(VaultSession.REMEMBER_ALIAS))
    }
}
