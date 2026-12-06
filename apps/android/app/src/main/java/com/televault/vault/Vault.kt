package com.televault.vault

import com.televault.crypto.CryptoConstants
import com.televault.crypto.Envelope
import com.televault.crypto.VaultCrypto
import org.json.JSONObject

/**
 * Port Kotlin de `crypto/vault-key.ts` (`vaultMeta`) + `kdf.ts` do desktop.
 *
 * O `vaultMeta` fica em `meta.vault` do índice e contém apenas material
 * público: `{ v, salt, scryptParams:{N,r,p}, keyCheck:{v,iv,tag,ct}, updatedAt }`.
 * A master key nunca é persistida — é sempre rederivada da senha + salt.
 * Mesmo shape do desktop, para interop Windows <-> Android.
 */
object Vault {

    data class Created(val masterKey: ByteArray, val vaultMeta: JSONObject) {
        // data class com ByteArray: equals/hashCode por referência é irrelevante aqui.
    }

    fun envelopeToJson(e: Envelope): JSONObject = JSONObject()
        .put("v", e.v)
        .put("iv", VaultCrypto.b64(e.iv))
        .put("tag", VaultCrypto.b64(e.tag))
        .put("ct", VaultCrypto.b64(e.ct))

    fun envelopeFromJson(o: JSONObject): Envelope = Envelope(
        v = o.optInt("v", 1),
        iv = VaultCrypto.unb64(o.getString("iv")),
        tag = VaultCrypto.unb64(o.getString("tag")),
        ct = VaultCrypto.unb64(o.getString("ct")),
    )

    /** Cria um cofre novo: deriva a master key e monta o `vaultMeta` público. */
    fun create(
        password: String,
        n: Int = CryptoConstants.DEFAULT_SCRYPT_N,
        r: Int = CryptoConstants.DEFAULT_SCRYPT_R,
        p: Int = CryptoConstants.DEFAULT_SCRYPT_P,
    ): Created {
        require(password.isNotEmpty()) { "Senha mestra não pode ser vazia" }
        val salt = VaultCrypto.randomBytes(CryptoConstants.SALT_SIZE)
        val masterKey = VaultCrypto.deriveMasterKey(password, salt, n, r, p)
        val vaultMeta = JSONObject()
            .put("v", 1)
            .put("salt", VaultCrypto.b64(salt))
            .put("scryptParams", JSONObject().put("N", n).put("r", r).put("p", p))
            .put("keyCheck", envelopeToJson(VaultCrypto.createKeyCheck(masterKey)))
            .put("updatedAt", System.currentTimeMillis())
        return Created(masterKey, vaultMeta)
    }

    /** Rederiva a master key do `vaultMeta` e confere o keyCheck. Lança se a senha erra. */
    fun unlock(password: String, vaultMeta: JSONObject): ByteArray {
        require(vaultMeta.optInt("v") == 1) { "Versão de vaultMeta não suportada: ${vaultMeta.optInt("v")}" }
        val salt = VaultCrypto.unb64(vaultMeta.getString("salt"))
        val sp = vaultMeta.getJSONObject("scryptParams")
        val masterKey = VaultCrypto.deriveMasterKey(password, salt, sp.getInt("N"), sp.getInt("r"), sp.getInt("p"))
        val keyCheck = envelopeFromJson(vaultMeta.getJSONObject("keyCheck"))
        if (!VaultCrypto.verifyMasterKey(masterKey, keyCheck)) {
            throw IllegalArgumentException("Senha mestra incorreta")
        }
        return masterKey
    }
}
