package com.televault.crypto

import com.televault.vault.Vault
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Fase 2.2 — TVKEY1 export/import compatível com `src/crypto/key-exporter.ts`
 * do desktop: mesmo shape de envelope, mesmo AAD (`televault:keyexport:v1`) e
 * mesmo formato de payload interno.
 */
class VaultKeyExporterTest {

    private fun vaultMeta(): JSONObject = Vault.create("senha-mestra-forte", n = 1024).vaultMeta

    @Test
    fun `export plain gera envelope TVKEY1 com masterKey e vault sanitizado`() {
        val meta = vaultMeta()
        val key = Vault.unlock("senha-mestra-forte", meta)

        val raw = VaultKeyExporter.exportPayload(key, meta)
        val obj = JSONObject(raw)

        assertEquals("TVKEY1", obj.getString("format"))
        assertFalse(obj.getBoolean("encrypted"))
        assertTrue("createdAt ISO-8601", obj.getString("createdAt").contains("T"))
        assertEquals(VaultCrypto.b64(key), obj.getString("masterKey"))
        assertFalse("vault exportado nunca carrega masterKey", obj.getJSONObject("vault").has("masterKey"))
    }

    @Test
    fun `import plain devolve a mesma chave e o vault`() {
        val meta = vaultMeta()
        val key = Vault.unlock("senha-mestra-forte", meta)
        val raw = VaultKeyExporter.exportPayload(key, meta)

        val imported = VaultKeyExporter.importPayload(raw)

        assertArrayEquals(key, imported.masterKey)
        assertFalse(imported.encrypted)
        assertEquals(meta.getString("salt"), imported.vault!!.getString("salt"))
    }

    @Test
    fun `export cifrado por senha de transporte importa com a senha certa e falha com a errada`() {
        val meta = vaultMeta()
        val key = Vault.unlock("senha-mestra-forte", meta)

        val raw = VaultKeyExporter.exportPayload(key, meta, exportPassword = "transporte-123")
        val obj = JSONObject(raw)
        assertTrue("envelope cifrado", obj.getBoolean("encrypted"))
        assertTrue("tem kdf.salt", obj.getJSONObject("kdf").has("salt"))
        assertTrue("tem cipher.iv/tag/ct", obj.getJSONObject("cipher").has("ct"))
        assertFalse("a chave não aparece em claro no envelope cifrado", raw.contains(VaultCrypto.b64(key)))

        val imported = VaultKeyExporter.importPayload(raw, "transporte-123")
        assertArrayEquals(key, imported.masterKey)
        assertTrue(imported.encrypted)

        var message: String? = null
        try {
            VaultKeyExporter.importPayload(raw, "senha-errada")
        } catch (e: IllegalArgumentException) {
            message = e.message
        }
        assertTrue(message.orEmpty().contains("Senha de importação incorreta"))
    }

    @Test
    fun `arquivo do desktop no shape JS e aceito byte a byte`() {
        // shape produzido por JSON.stringify({...}, null, 2) no Windows
        val meta = vaultMeta()
        val key = Vault.unlock("senha-mestra-forte", meta)
        val desktopShape = """
        {
          "format": "TVKEY1",
          "encrypted": false,
          "createdAt": "2026-12-24T10:00:00.000Z",
          "masterKey": "${VaultCrypto.b64(key)}",
          "vault": ${meta.toString()}
        }
        """.trimIndent()

        val imported = VaultKeyExporter.importPayload(desktopShape)

        assertArrayEquals("vetor do desktop abre no Android", key, imported.masterKey)
        assertArrayEquals(
            "keyCheck do vault importado confere com a chave",
            key,
            Vault.unlock("senha-mestra-forte", imported.vault!!),
        )
    }

    @Test
    fun `formato invalido, arquivo sem encrypted e cipher adulterado sao rejeitados`() {
        val cases = listOf(
            """{"format":"NOPE","encrypted":false,"masterKey":"AAAA"}""" to "Formato de arquivo de chave inválido",
            """{"format":"TVKEY1","masterKey":"AAAA"}""" to "campo encrypted ausente",
            """{nao-e-json""" to "JSON malformado",
        )
        for ((raw, expected) in cases) {
            var message: String? = null
            try {
                VaultKeyExporter.importPayload(raw)
            } catch (e: IllegalArgumentException) {
                message = e.message
            }
            assertTrue("$raw -> $message", message.orEmpty().contains(expected))
        }

        val meta = vaultMeta()
        val key = Vault.unlock("senha-mestra-forte", meta)
        val raw = JSONObject(VaultKeyExporter.exportPayload(key, meta, exportPassword = "transporte-123"))
        val ct = raw.getJSONObject("cipher").getString("ct")
        raw.getJSONObject("cipher").put("ct", ct.dropLast(4) + "AAAA")
        var tampered: String? = null
        try {
            VaultKeyExporter.importPayload(raw.toString(), "transporte-123")
        } catch (e: IllegalArgumentException) {
            tampered = e.message
        }
        assertTrue("tag GCM adulterado rejeitado", tampered.orEmpty().contains("incorreta ou arquivo"))
    }

    @Test
    fun `chave que nao corresponde ao keyCheck do vault e rejeitada`() {
        val meta = vaultMeta()
        val other = Vault.create("outra-senha", n = 1024)
        val raw = JSONObject(VaultKeyExporter.exportPayload(other.masterKey, meta))
        var message: String? = null
        try {
            VaultKeyExporter.importPayload(raw.toString())
        } catch (e: IllegalArgumentException) {
            message = e.message
        }
        assertTrue(message.orEmpty().contains("keyCheck"))
    }
}
