package com.televault.crypto

import com.televault.vault.Vault
import org.json.JSONObject

/**
 * Fase 2.2 — port Kotlin de `src/crypto/key-exporter.ts` do desktop:
 * export/import da chave mestra no formato `TVKEY1` (plain ou cifrado por
 * senha de transporte), byte-a-byte compatível com o arquivo gerado no
 * Windows e aceito pelo desktop.
 *
 * Envelope plain:
 * `{ format:"TVKEY1", encrypted:false, createdAt, masterKey:<b64>, vault:{...} }`
 * Envelope cifrado:
 * `{ format:"TVKEY1", encrypted:true, createdAt, kdf:{salt,scryptParams}, cipher:{iv,tag,ct} }`
 * onde o payload interno `{masterKey, vault}` é cifrado com AES-256-GCM usando
 * a chave derivada da senha de exportação e AAD `televault:keyexport:v1`.
 */
object VaultKeyExporter {

    data class ImportedKey(val masterKey: ByteArray, val vault: JSONObject?, val encrypted: Boolean)

    /** Exporta a chave mestra; com [exportPassword] o envelope sai cifrado. */
    fun exportPayload(
        masterKey: ByteArray,
        vaultMeta: JSONObject?,
        exportPassword: String? = null,
        createdAt: String = java.time.Instant.now().toString(),
    ): String {
        require(masterKey.size == CryptoConstants.KEY_SIZE) { "masterKey deve ter ${CryptoConstants.KEY_SIZE} bytes" }
        val sanitized = sanitizeVaultMeta(vaultMeta)
        if (exportPassword.isNullOrEmpty()) return exportPlain(masterKey, sanitized, createdAt)
        return exportEncrypted(masterKey, sanitized, exportPassword, createdAt)
    }

    private fun exportPlain(masterKey: ByteArray, vault: JSONObject?, createdAt: String): String = JSONObject()
        .put("format", CryptoConstants.VAULT_KEY_FORMAT)
        .put("encrypted", false)
        .put("createdAt", createdAt)
        .put("masterKey", VaultCrypto.b64(masterKey))
        .apply { vault?.let { put("vault", it) } }
        .toString(2)

    private fun exportEncrypted(
        masterKey: ByteArray,
        vault: JSONObject?,
        exportPassword: String,
        createdAt: String,
    ): String {
        val salt = VaultCrypto.randomBytes(CryptoConstants.SALT_SIZE)
        val params = JSONObject()
            .put("N", CryptoConstants.DEFAULT_SCRYPT_N)
            .put("r", CryptoConstants.DEFAULT_SCRYPT_R)
            .put("p", CryptoConstants.DEFAULT_SCRYPT_P)
        val transportKey = VaultCrypto.deriveMasterKey(
            exportPassword,
            salt,
            CryptoConstants.DEFAULT_SCRYPT_N,
            CryptoConstants.DEFAULT_SCRYPT_R,
            CryptoConstants.DEFAULT_SCRYPT_P,
        )
        return try {
            val inner = JSONObject()
                .put("masterKey", VaultCrypto.b64(masterKey))
                .apply { vault?.let { put("vault", it) } }
                .toString()
            val iv = VaultCrypto.randomBytes(CryptoConstants.IV_SIZE)
            val sealed = VaultCrypto.sealWithAad(transportKey, iv, CryptoConstants.KEYEXPORT_AAD, inner.toByteArray(Charsets.UTF_8))
            val ct = sealed.copyOfRange(0, sealed.size - CryptoConstants.TAG_SIZE)
            val tag = sealed.copyOfRange(sealed.size - CryptoConstants.TAG_SIZE, sealed.size)
            JSONObject()
                .put("format", CryptoConstants.VAULT_KEY_FORMAT)
                .put("encrypted", true)
                .put("createdAt", createdAt)
                .put("kdf", JSONObject().put("salt", VaultCrypto.b64(salt)).put("scryptParams", params))
                .put(
                    "cipher",
                    JSONObject()
                        .put("iv", VaultCrypto.b64(iv))
                        .put("tag", VaultCrypto.b64(tag))
                        .put("ct", VaultCrypto.b64(ct)),
                )
                .toString(2)
        } finally {
            transportKey.fill(0)
        }
    }

    /** Importa um arquivo TVKEY1 (plain ou cifrado) e verifica o keyCheck do cofre. */
    fun importPayload(raw: String, exportPassword: String? = null): ImportedKey {
        require(raw.toByteArray(Charsets.UTF_8).size <= CryptoConstants.MAX_KEY_PAYLOAD_BYTES) {
            "Arquivo de chave excede o limite de 1 MiB."
        }
        val outer = parseOuter(raw)
        val inner = if (outer.optBoolean("encrypted", false)) {
            extractEncrypted(outer, exportPassword)
        } else {
            extractPlain(outer)
        }
        verifyImported(inner.masterKey, inner.vault)
        return imported(inner, encrypted = outer.optBoolean("encrypted", false))
    }

    private fun imported(inner: InnerKey, encrypted: Boolean): ImportedKey =
        ImportedKey(masterKey = inner.masterKey, vault = inner.vault, encrypted = encrypted)

    private data class InnerKey(val masterKey: ByteArray, val vault: JSONObject?)

    private fun parseOuter(raw: String): JSONObject {
        val obj = try {
            JSONObject(raw)
        } catch (_: Exception) {
            throw IllegalArgumentException("Arquivo de chave inválido (JSON malformado).")
        }
        if (obj.optString("format") != CryptoConstants.VAULT_KEY_FORMAT) {
            throw IllegalArgumentException("Formato de arquivo de chave inválido (esperado TVKEY1).")
        }
        if (!obj.has("encrypted") || obj.opt("encrypted") !is Boolean) {
            throw IllegalArgumentException("Arquivo de chave inválido (campo encrypted ausente ou inválido).")
        }
        return obj
    }

    private fun extractPlain(outer: JSONObject): InnerKey {
        val encoded = outer.optString("masterKey")
        require(encoded.isNotEmpty()) { "Arquivo de chave inválido (masterKey ausente)." }
        return InnerKey(VaultCrypto.unb64(encoded), outer.optJSONObject("vault")?.let { sanitizeVaultMeta(it) })
    }

    private fun extractEncrypted(outer: JSONObject, exportPassword: String?): InnerKey {
        if (exportPassword.isNullOrEmpty()) throw IllegalArgumentException("Este arquivo de chave está protegido por senha.")
        val kdf = outer.optJSONObject("kdf") ?: throw IllegalArgumentException("Arquivo de chave cifrado incompleto (kdf/cipher ausentes).")
        val cipher = outer.optJSONObject("cipher") ?: throw IllegalArgumentException("Arquivo de chave cifrado incompleto (kdf/cipher ausentes).")
        val salt = VaultCrypto.unb64(kdf.getString("salt"))
        val params = kdf.optJSONObject("scryptParams")
        val n = params?.optInt("N") ?: CryptoConstants.DEFAULT_SCRYPT_N
        val r = params?.optInt("r") ?: CryptoConstants.DEFAULT_SCRYPT_R
        val p = params?.optInt("p") ?: CryptoConstants.DEFAULT_SCRYPT_P
        val iv = VaultCrypto.unb64(cipher.getString("iv"))
        val tag = VaultCrypto.unb64(cipher.getString("tag"))
        val ct = VaultCrypto.unb64(cipher.getString("ct"))
        if (iv.size != CryptoConstants.IV_SIZE || tag.size != CryptoConstants.TAG_SIZE) {
            throw IllegalArgumentException("Parâmetros criptográficos inválidos no arquivo de chave.")
        }
        val transportKey = VaultCrypto.deriveMasterKey(exportPassword, salt, n, r, p)
        val plain = try {
            VaultCrypto.openWithAad(transportKey, iv, CryptoConstants.KEYEXPORT_AAD, ct, tag)
        } catch (_: Exception) {
            throw IllegalArgumentException("Senha de importação incorreta ou arquivo de chave corrompido.")
        } finally {
            transportKey.fill(0)
        }
        return parseInner(plain)
    }

    private fun parseInner(plain: ByteArray): InnerKey {
        // ponytail: o JSON interno passa por String (heap) porque org.json não
        // lê bytes direto; o buffer é zerado no finally abaixo. Caminho de
        // upgrade: parser binário sobre ByteBuffer se o heap virar requisito.
        val text = String(plain, Charsets.UTF_8)
        plain.fill(0)
        val inner = try {
            JSONObject(text)
        } catch (_: Exception) {
            throw IllegalArgumentException("Payload interno do arquivo de chave inválido.")
        }
        val encoded = inner.optString("masterKey")
        require(encoded.isNotEmpty()) { "Payload interno do arquivo de chave incompleto." }
        return InnerKey(VaultCrypto.unb64(encoded), inner.optJSONObject("vault")?.let { sanitizeVaultMeta(it) })
    }

    private fun verifyImported(masterKey: ByteArray, vault: JSONObject?) {
        require(masterKey.size == CryptoConstants.KEY_SIZE) {
            "masterKey inválida no arquivo de chave (esperado ${CryptoConstants.KEY_SIZE} bytes)."
        }
        val keyCheck = vault?.optJSONObject("keyCheck") ?: return
        if (!VaultCrypto.verifyMasterKey(masterKey, Vault.envelopeFromJson(keyCheck))) {
            throw IllegalArgumentException("A chave importada não corresponde ao verificador (keyCheck) do cofre.")
        }
    }

    /**
     * B1: canonicaliza o vaultMeta exportado no MESMO shape que o desktop
     * valida (`assertVaultMeta`): só `v`, `salt`, `scryptParams{N,r,p}`,
     * `keyCheck{v,iv,tag,ct}` e `updatedAt`. Campo extra faz o desktop
     * rejeitar o arquivo; campo secreto (masterKey) nunca sai.
     */
    fun sanitizeVaultMeta(vaultMeta: JSONObject?): JSONObject? {
        if (vaultMeta == null) return null
        val source = vaultMeta
        val params = source.optJSONObject("scryptParams")
        val keyCheck = source.optJSONObject("keyCheck") ?: return null
        return JSONObject()
            .put("v", source.optInt("v", 1))
            .put("salt", source.optString("salt"))
            .put(
                "scryptParams",
                JSONObject()
                    .put("N", params?.optInt("N") ?: CryptoConstants.DEFAULT_SCRYPT_N)
                    .put("r", params?.optInt("r") ?: CryptoConstants.DEFAULT_SCRYPT_R)
                    .put("p", params?.optInt("p") ?: CryptoConstants.DEFAULT_SCRYPT_P),
            )
            .put(
                "keyCheck",
                JSONObject()
                    .put("v", keyCheck.optInt("v", 1))
                    .put("iv", keyCheck.optString("iv"))
                    .put("tag", keyCheck.optString("tag"))
                    .put("ct", keyCheck.optString("ct")),
            )
            .put("updatedAt", source.optLong("updatedAt"))
    }
}
