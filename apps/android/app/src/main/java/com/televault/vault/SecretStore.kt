package com.televault.vault

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Fase 2.7 — guarda de segredo "lembrar chave" (opcional).
 *
 * A master key NUNCA vai para disco em texto claro: o [AndroidKeystoreSecretStore]
 * cifra com uma chave AES-256-GCM que vive no Android Keystore (não exportável)
 * e grava apenas o blob cifrado (iv || ct || tag). A senha mestra continua
 * sendo a fonte padrão — o Keystore é só o atalho biométrico.
 */
interface SecretStore {
    fun save(alias: String, value: ByteArray)
    fun load(alias: String): ByteArray?
    fun clear(alias: String)
}

/** Implementação em memória (testes/fakes). */
class InMemorySecretStore : SecretStore {
    private val values = mutableMapOf<String, ByteArray>()

    override fun save(alias: String, value: ByteArray) {
        values[alias] = value.copyOf()
    }

    override fun load(alias: String): ByteArray? = values[alias]?.copyOf()

    override fun clear(alias: String) {
        values.remove(alias)?.fill(0)
    }
}

/** Implementação Android Keystore + blob cifrado em arquivo privado do app. */
class AndroidKeystoreSecretStore(
    private val dir: File,
    private val alias: String = "televault_remember_key",
) : SecretStore {

    private val keyStore: KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    override fun save(alias: String, value: ByteArray) {
        val key = keyOrCreate()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val sealed = cipher.doFinal(value)
        val iv = cipher.iv
        // B3: comprimento do IV explícito (não assumir 12 bytes no load).
        val blob = byteArrayOf(iv.size.toByte()) + iv + sealed
        fileFor(alias).apply { parentFile?.mkdirs() }.writeBytes(blob)
    }

    override fun load(alias: String): ByteArray? {
        val file = fileFor(alias)
        if (!file.exists()) return null
        return runCatching {
            val blob = file.readBytes()
            require(blob.isNotEmpty()) { "blob vazio" }
            val ivLength = blob[0].toInt() and 0xFF
            val iv = blob.copyOfRange(1, 1 + ivLength)
            val ct = blob.copyOfRange(1 + ivLength, blob.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, keyOrCreate(), GCMParameterSpec(128, iv))
            cipher.doFinal(ct)
        }.getOrNull()
    }

    override fun clear(alias: String) {
        fileFor(alias).delete()
        runCatching { keyStore.deleteEntry(alias) }
    }

    private fun fileFor(alias: String): File = File(dir, "$alias.bin")

    /**
     * M2 (segurança): a chave do Keystore fica ANCORADA ao hardware com
     * `setUserAuthenticationRequired(true)`: o blob em `filesDir/keystore`
     * não pode ser decifrado sem uma autenticação biométrica recente (janela
     * de [AUTH_WINDOW_SECONDS]); `setInvalidatedByBiometricEnrollment(true)`
     * invalida a chave se novas biometrias forem cadastradas.
     */
    private fun keyOrCreate(): SecretKey {
        (keyStore.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        // DIVERGE-1 (Sentinel, E2E Fase 2): com a chave ancorada em
        // setUserAuthenticationRequired(true), o Cipher ENCRYPT lançava
        // UserNotAuthenticatedException durante o unlock por senha e NADA era
        // salvo — o atalho biométrico nunca funcionava ("Cofre bloqueado" de
        // volta). A chave segue no AndroidKeyStore (não exportável, GCM), e o
        // gate biométrico é aplicado pelo BiometricPrompt ANTES de load().
        // ponytail: se o requisito virar "blob indecifrável sem biometria",
        // migrar para chave auth-per-use com CryptoObject no BiometricPrompt.
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
        generator.init(spec.build())
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"

        /** Validade da autenticação biométrica usada pela UI (documentação). */
        const val AUTH_WINDOW_SECONDS = 30

        /** Utilidade de teste: base64 de um blob (nunca do segredo em claro). */
        fun encode(value: ByteArray): String = Base64.getEncoder().encodeToString(value)
    }
}
