package com.televault.crypto

import com.github.luben.zstd.Zstd
import com.github.luben.zstd.ZstdInputStream
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.generators.SCrypt
import org.bouncycastle.crypto.params.HKDFParameters
import java.io.ByteArrayInputStream
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** AES-256-GCM envelope as stored in JSON (base64 fields), matching the desktop shape. */
data class Envelope(val v: Int, val iv: ByteArray, val tag: ByteArray, val ct: ByteArray)

/**
 * Port Kotlin do núcleo criptográfico do desktop (`src/crypto`, TS).
 *
 * Formato de bloco: `iv(12) || ct || tag(16)`; AAD do bloco =
 * `u32BE(len(fileId)) || fileId || u32BE(partIndex) || u32BE(blockIndex) || u32BE(plainLen)`.
 * Índice: `"TVLT1" || salt(32) || iv(12) || ct || tag(16)`, chave via HKDF-SHA256,
 * plaintext zstd opcionalmente embrulhado em `"TVLZ1" + version(1)`.
 */
object VaultCrypto {

    private val random = SecureRandom()
    private val base64: Base64.Encoder = Base64.getEncoder()
    private val base64Url: Base64.Decoder = Base64.getDecoder()

    fun b64(bytes: ByteArray): String = base64.encodeToString(bytes)
    fun unb64(text: String): ByteArray = base64Url.decode(text)

    fun randomBytes(size: Int): ByteArray = ByteArray(size).also { random.nextBytes(it) }

    // ---------------------------------------------------------------- AES-GCM

    private fun seal(key: ByteArray, iv: ByteArray, aad: ByteArray, plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(CryptoConstants.TAG_SIZE * 8, iv))
        cipher.updateAAD(aad)
        return cipher.doFinal(plain)
    }

    private fun open(key: ByteArray, iv: ByteArray, aad: ByteArray, ct: ByteArray, tag: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(CryptoConstants.TAG_SIZE * 8, iv))
        cipher.updateAAD(aad)
        return cipher.doFinal(ct + tag)
    }

    fun sealWithAad(key: ByteArray, iv: ByteArray, aad: ByteArray, plain: ByteArray): ByteArray =
        seal(key, iv, aad, plain)

    fun openWithAad(key: ByteArray, iv: ByteArray, aad: ByteArray, ct: ByteArray, tag: ByteArray): ByteArray =
        open(key, iv, aad, ct, tag)

    private fun sealEnvelope(key: ByteArray, iv: ByteArray, aad: ByteArray, plain: ByteArray): Envelope {
        val out = seal(key, iv, aad, plain)
        val split = out.size - CryptoConstants.TAG_SIZE
        return Envelope(1, iv, out.copyOfRange(split, out.size), out.copyOfRange(0, split))
    }

    private fun assertKey32(key: ByteArray, name: String) {
        require(key.size == CryptoConstants.KEY_SIZE) { "$name deve ter ${CryptoConstants.KEY_SIZE} bytes" }
    }

    // ------------------------------------------------------------------- KDF

    fun deriveMasterKey(
        password: String,
        salt: ByteArray,
        n: Int = CryptoConstants.DEFAULT_SCRYPT_N,
        r: Int = CryptoConstants.DEFAULT_SCRYPT_R,
        p: Int = CryptoConstants.DEFAULT_SCRYPT_P,
    ): ByteArray {
        require(salt.size >= 16) { "salt deve ter pelo menos 16 bytes" }
        require(password.isNotEmpty()) { "Senha mestra não pode ser vazia" }
        return SCrypt.generate(password.toByteArray(Charsets.UTF_8), salt, n, r, p, CryptoConstants.KEY_SIZE)
    }

    fun createKeyCheck(masterKey: ByteArray, iv: ByteArray = randomBytes(CryptoConstants.IV_SIZE)): Envelope {
        assertKey32(masterKey, "masterKey")
        return sealEnvelope(masterKey, iv, CryptoConstants.KEYCHECK_AAD, CryptoConstants.KEYCHECK_PLAINTEXT)
    }

    fun verifyMasterKey(masterKey: ByteArray, keyCheck: Envelope): Boolean {
        if (masterKey.size != CryptoConstants.KEY_SIZE) return false
        if (keyCheck.v != 1) return false
        return try {
            val plain = open(masterKey, keyCheck.iv, CryptoConstants.KEYCHECK_AAD, keyCheck.ct, keyCheck.tag)
            plain.contentEquals(CryptoConstants.KEYCHECK_PLAINTEXT)
        } catch (_: Exception) {
            false
        }
    }

    // -------------------------------------------------------------- file key

    private fun fileKeyAad(fileId: String) = "televault:fk:$fileId".toByteArray(Charsets.UTF_8)

    fun wrapFileKey(masterKey: ByteArray, fileKey: ByteArray, fileId: String, iv: ByteArray = randomBytes(CryptoConstants.IV_SIZE)): Envelope {
        assertKey32(masterKey, "masterKey")
        assertKey32(fileKey, "fileKey")
        return sealEnvelope(masterKey, iv, fileKeyAad(fileId), fileKey)
    }

    fun unwrapFileKey(masterKey: ByteArray, wrapped: Envelope, fileId: String): ByteArray {
        assertKey32(masterKey, "masterKey")
        require(wrapped.iv.size == CryptoConstants.IV_SIZE) { "IV deve ter ${CryptoConstants.IV_SIZE} bytes" }
        require(wrapped.tag.size == CryptoConstants.TAG_SIZE) { "Tag deve ter ${CryptoConstants.TAG_SIZE} bytes" }
        val fileKey = open(masterKey, wrapped.iv, fileKeyAad(fileId), wrapped.ct, wrapped.tag)
        require(fileKey.size == CryptoConstants.KEY_SIZE) { "Tamanho inválido de fileKey decifrada" }
        return fileKey
    }

    // ------------------------------------------------------------- block AAD

    fun buildBlockAad(fileId: String, partIndex: Int, blockIndex: Int, plainLen: Int): ByteArray {
        require(plainLen in 1..CryptoConstants.PLAIN_BLOCK_SIZE) { "plainLen fora do intervalo [1, ${CryptoConstants.PLAIN_BLOCK_SIZE}]: $plainLen" }
        val id = fileId.toByteArray(Charsets.UTF_8)
        val aad = ByteArray(4 + id.size + 12)
        writeUInt32Be(aad, 0, id.size)
        id.copyInto(aad, 4)
        var off = 4 + id.size
        writeUInt32Be(aad, off, partIndex); off += 4
        writeUInt32Be(aad, off, blockIndex); off += 4
        writeUInt32Be(aad, off, plainLen)
        return aad
    }

    // ----------------------------------------------------------- block cipher

    fun encryptBlock(fileKey: ByteArray, plain: ByteArray, fileId: String, partIndex: Int, blockIndex: Int, iv: ByteArray = randomBytes(CryptoConstants.IV_SIZE)): ByteArray {
        assertKey32(fileKey, "fileKey")
        require(plain.size in 1..CryptoConstants.PLAIN_BLOCK_SIZE) { "Bloco em claro deve ter entre 1 e ${CryptoConstants.PLAIN_BLOCK_SIZE} bytes (recebido: ${plain.size})" }
        val aad = buildBlockAad(fileId, partIndex, blockIndex, plain.size)
        return iv + seal(fileKey, iv, aad, plain)
    }

    fun decryptBlock(fileKey: ByteArray, enc: ByteArray, fileId: String, partIndex: Int, blockIndex: Int): ByteArray {
        assertKey32(fileKey, "fileKey")
        require(enc.size > CryptoConstants.OVERHEAD && enc.size <= CryptoConstants.ENC_BLOCK_SIZE) {
            "Bloco cifrado deve ter entre ${CryptoConstants.OVERHEAD + 1} e ${CryptoConstants.ENC_BLOCK_SIZE} bytes (recebido: ${enc.size})"
        }
        val iv = enc.copyOfRange(0, CryptoConstants.IV_SIZE)
        val ct = enc.copyOfRange(CryptoConstants.IV_SIZE, enc.size - CryptoConstants.TAG_SIZE)
        val tag = enc.copyOfRange(enc.size - CryptoConstants.TAG_SIZE, enc.size)
        val aad = buildBlockAad(fileId, partIndex, blockIndex, ct.size)
        return open(fileKey, iv, aad, ct, tag)
    }

    // ----------------------------------------------------------- index (TVLT1)

    private fun deriveIndexKey(masterKey: ByteArray, salt: ByteArray): ByteArray {
        val generator = HKDFBytesGenerator(SHA256Digest())
        generator.init(HKDFParameters(masterKey, salt, CryptoConstants.INDEX_HKDF_INFO))
        return ByteArray(CryptoConstants.KEY_SIZE).also { generator.generateBytes(it, 0, it.size) }
    }

    fun isEncryptedIndexPayload(buf: ByteArray): Boolean =
        buf.size >= CryptoConstants.INDEX_HEADER_MIN &&
            buf.copyOfRange(0, CryptoConstants.INDEX_MAGIC.size).contentEquals(CryptoConstants.INDEX_MAGIC)

    fun encryptIndexPayload(masterKey: ByteArray, jsonText: String, salt: ByteArray = randomBytes(CryptoConstants.SALT_SIZE), iv: ByteArray = randomBytes(CryptoConstants.IV_SIZE)): ByteArray {
        assertKey32(masterKey, "masterKey")
        val plain = compressIndexPayload(jsonText.toByteArray(Charsets.UTF_8))
        val aad = CryptoConstants.INDEX_MAGIC + salt
        val sealed = seal(deriveIndexKey(masterKey, salt), iv, aad, plain)
        return CryptoConstants.INDEX_MAGIC + salt + iv + sealed
    }

    fun decryptIndexPayload(masterKey: ByteArray, buf: ByteArray): String {
        assertKey32(masterKey, "masterKey")
        require(buf.size >= CryptoConstants.INDEX_HEADER_MIN) { "Payload de índice truncado" }
        require(isEncryptedIndexPayload(buf)) { "Cabeçalho de índice inválido (esperado TVLT1)" }
        var off = CryptoConstants.INDEX_MAGIC.size
        val salt = buf.copyOfRange(off, off + CryptoConstants.SALT_SIZE); off += CryptoConstants.SALT_SIZE
        val iv = buf.copyOfRange(off, off + CryptoConstants.IV_SIZE); off += CryptoConstants.IV_SIZE
        val body = buf.copyOfRange(off, buf.size)
        val ct = body.copyOfRange(0, body.size - CryptoConstants.TAG_SIZE)
        val tag = body.copyOfRange(body.size - CryptoConstants.TAG_SIZE, body.size)
        val aad = CryptoConstants.INDEX_MAGIC + salt
        val plain = open(deriveIndexKey(masterKey, salt), iv, aad, ct, tag)
        return String(decompressIndexPayload(plain), Charsets.UTF_8)
    }

    private fun isCompressedIndexPayload(buf: ByteArray): Boolean =
        buf.size >= CryptoConstants.COMPRESSED_INDEX_HEADER &&
            buf.copyOfRange(0, CryptoConstants.COMPRESSED_INDEX_MAGIC.size).contentEquals(CryptoConstants.COMPRESSED_INDEX_MAGIC)

    private fun compressIndexPayload(json: ByteArray): ByteArray {
        val compressed = Zstd.compress(json, ZSTD_LEVEL)
        if (compressed.size + CryptoConstants.COMPRESSED_INDEX_HEADER >= json.size) return json
        return CryptoConstants.COMPRESSED_INDEX_MAGIC + byteArrayOf(CryptoConstants.COMPRESSED_INDEX_VERSION.toByte()) + compressed
    }

    private fun decompressIndexPayload(buf: ByteArray): ByteArray {
        if (!isCompressedIndexPayload(buf)) return buf
        val version = buf[CryptoConstants.COMPRESSED_INDEX_MAGIC.size].toInt()
        require(version == CryptoConstants.COMPRESSED_INDEX_VERSION) { "Versão de compressão de índice não suportada: $version" }
        val start = CryptoConstants.COMPRESSED_INDEX_HEADER
        return ZstdInputStream(ByteArrayInputStream(buf, start, buf.size - start)).use { it.readBytes() }
    }

    // ---------------------------------------------------------- range mapper

    fun encryptedSizeForPlain(plainSize: Long): Long {
        require(plainSize >= 0) { "plainSize deve ser inteiro >= 0" }
        if (plainSize == 0L) return 0
        val block = CryptoConstants.PLAIN_BLOCK_SIZE.toLong()
        val full = plainSize / block
        val rem = plainSize % block
        return full * CryptoConstants.ENC_BLOCK_SIZE + if (rem > 0) rem + CryptoConstants.OVERHEAD else 0
    }

    fun plainToEncryptedOffset(plainOffset: Long): Long {
        require(plainOffset >= 0) { "plainOffset deve ser inteiro >= 0" }
        val block = CryptoConstants.PLAIN_BLOCK_SIZE.toLong()
        return (plainOffset / block) * CryptoConstants.ENC_BLOCK_SIZE + CryptoConstants.IV_SIZE + (plainOffset % block)
    }

    private fun writeUInt32Be(dst: ByteArray, offset: Int, value: Int) {
        dst[offset] = (value ushr 24).toByte()
        dst[offset + 1] = (value ushr 16).toByte()
        dst[offset + 2] = (value ushr 8).toByte()
        dst[offset + 3] = value.toByte()
    }

    private const val ZSTD_LEVEL = 5
}
