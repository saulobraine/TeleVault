package com.televault.crypto

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Known-answer cross-interop test: the fixture in `src/main/assets`
 * was produced by the *desktop* TypeScript crypto (see
 * `android/tools/gen-interop-fixture.js`). Every value the Windows app wrote
 * must open on Android, byte-for-byte, and re-encrypting with the recorded IV
 * must reproduce the desktop ciphertext exactly.
 *
 * The index (TVLT1/zstd) case is validated on-device by the app's self-test,
 * because zstd needs the Android native library (unavailable to JVM tests).
 */
class InteropTest {

    private val fixture = JSONObject(readResource("interop-fixture.json"))
    private val constants = fixture.getJSONObject("constants")
    private val masterKey = VaultCrypto.unb64(constants.getString("masterKeyB64"))
    private val fileKey = VaultCrypto.unb64(constants.getString("fileKeyB64"))
    private val fileId = constants.getString("fileId")
    private val plainBlock = VaultCrypto.unb64(constants.getString("plainBlockB64"))
    private val partIndex = constants.getInt("partIndex")
    private val blockIndex = constants.getInt("blockIndex")

    private fun readResource(name: String): String =
        javaClass.classLoader!!.getResourceAsStream(name)!!.bufferedReader().use { it.readText() }

    private fun envelope(obj: JSONObject) = Envelope(
        v = obj.optInt("v", 1),
        iv = VaultCrypto.unb64(obj.getString("iv")),
        tag = VaultCrypto.unb64(obj.getString("tag")),
        ct = VaultCrypto.unb64(obj.getString("ct")),
    )

    @Test
    fun scrypt_master_key_matches_desktop() {
        val s = fixture.getJSONObject("scrypt")
        val derived = VaultCrypto.deriveMasterKey(
            s.getString("password"),
            VaultCrypto.unb64(s.getString("saltB64")),
            s.getInt("N"), s.getInt("r"), s.getInt("p"),
        )
        assertEquals(s.getString("derivedKeyB64"), VaultCrypto.b64(derived))
    }

    @Test
    fun key_check_verifies_and_rejects_wrong_key() {
        val keyCheck = envelope(fixture.getJSONObject("keyCheck"))
        assertTrue(VaultCrypto.verifyMasterKey(masterKey, keyCheck))
        assertFalse(VaultCrypto.verifyMasterKey(ByteArray(32) { 7 }, keyCheck))
    }

    @Test
    fun unwrap_file_key_matches_and_rewrap_is_byte_identical() {
        val wrapped = envelope(fixture.getJSONObject("wrappedFileKey"))
        val unwrapped = VaultCrypto.unwrapFileKey(masterKey, wrapped, fileId)
        assertArrayEquals(fileKey, unwrapped)

        // Same IV => the envelope must be byte-for-byte what the desktop wrote.
        val rewrapped = VaultCrypto.wrapFileKey(masterKey, fileKey, fileId, wrapped.iv)
        assertArrayEquals(wrapped.iv, rewrapped.iv)
        assertArrayEquals(wrapped.tag, rewrapped.tag)
        assertArrayEquals(wrapped.ct, rewrapped.ct)
    }

    @Test
    fun decrypt_block_matches_and_aad_is_bound() {
        val enc = VaultCrypto.unb64(fixture.getJSONObject("block").getString("encB64"))
        assertArrayEquals(plainBlock, VaultCrypto.decryptBlock(fileKey, enc, fileId, partIndex, blockIndex))
        // Wrong blockIndex => AAD mismatch => auth failure.
        assertThrows(Exception::class.java) {
            VaultCrypto.decryptBlock(fileKey, enc, fileId, partIndex, blockIndex + 1)
        }
    }

    @Test
    fun encrypt_block_with_desktop_iv_is_byte_identical() {
        val enc = VaultCrypto.unb64(fixture.getJSONObject("block").getString("encB64"))
        val iv = enc.copyOfRange(0, 12)
        val produced = VaultCrypto.encryptBlock(fileKey, plainBlock, fileId, partIndex, blockIndex, iv)
        assertArrayEquals(enc, produced)
    }

    @Test
    fun range_mapper_matches_block_layout() {
        val plain = CryptoConstants.PLAIN_BLOCK_SIZE.toLong()
        assertEquals(CryptoConstants.ENC_BLOCK_SIZE.toLong(), VaultCrypto.encryptedSizeForPlain(plain))
        assertEquals(CryptoConstants.ENC_BLOCK_SIZE.toLong() + 100 + CryptoConstants.OVERHEAD, VaultCrypto.encryptedSizeForPlain(plain + 100))
        assertEquals(12L, VaultCrypto.plainToEncryptedOffset(0))
        assertEquals(CryptoConstants.ENC_BLOCK_SIZE.toLong() + 12L, VaultCrypto.plainToEncryptedOffset(plain))
    }
}
