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
        val blob = cipher.iv + sealed
        fileFor(alias).apply { parentFile?.mkdirs() }.writeBytes(blob)
    }

    override fun load(alias: String): ByteArray? {
        val file = fileFor(alias)
        if (!file.exists()) return null
        return runCatching {
            val blob = file.readBytes()
            val iv = blob.copyOfRange(0, 12)
            val ct = blob.copyOfRange(12, blob.size)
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

    private fun keyOrCreate(): SecretKey {
        (keyStore.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"

        /** Utilidade de teste: base64 de um blob (nunca do segredo em claro). */
        fun encode(value: ByteArray): String = Base64.getEncoder().encodeToString(value)
    }
}
