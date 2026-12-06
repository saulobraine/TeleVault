package com.televault.vault

import com.televault.crypto.CryptoConstants
import com.televault.crypto.VaultCrypto
import com.televault.index.IndexStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.UUID

/**
 * Fronteira de armazenamento de blobs cifrados — uma "part" é uma unidade
 * (no desktop, uma mensagem do canal). É o ponto onde o transporte Telegram
 * se encaixa depois; os testes usam uma implementação em memória.
 */
interface BlobStore {
    /** Grava uma part cifrada e devolve o msgId. */
    fun save(data: ByteArray): Long

    /** Lê `limit` bytes da part a partir de `offset` (Range). */
    fun read(msgId: Long, offset: Long, limit: Long): ByteArray

    fun delete(msgId: Long)
}

/**
 * Port Kotlin mínimo do caminho de dados do desktop (`webdav/put*.ts` +
 * `crypto/chunk-encryptor` + `reader.ts`): cifra o arquivo em blocos de 1 MiB,
 * agrupa em parts (<= 1800 blocos), guarda cada part no [BlobStore] e registra
 * as parts + a fileKey embrulhada no [IndexStore]. A leitura faz o caminho
 * inverso. Sem rede — o transporte é o [BlobStore].
 */
class VaultEngine(
    private val blobs: BlobStore,
    private val index: IndexStore,
    private val partPlainMax: Int = PART_PLAIN_MAX,
) {

    companion object {
        // Igual a webdav/constants.ts: 1800 * 1 MiB < limite de 2 GB do Telegram.
        const val PART_SIZE_BLOCKS = 1800
        val PART_PLAIN_MAX: Int = PART_SIZE_BLOCKS * CryptoConstants.PLAIN_BLOCK_SIZE
    }

    /** Cifra e grava `plain` em `path`, atualizando o índice. Retorna as parts antigas. */
    fun writeFile(path: String, plain: ByteArray, masterKey: ByteArray, mtime: Long? = null): JSONArray {
        require(masterKey.size == CryptoConstants.KEY_SIZE) { "masterKey deve ter ${CryptoConstants.KEY_SIZE} bytes" }
        val fileId = UUID.randomUUID().toString()
        val fileKey = VaultCrypto.randomBytes(CryptoConstants.KEY_SIZE)
        val parts = JSONArray()

        var offset = 0
        var partIndex = 0
        while (offset < plain.size) {
            val end = minOf(plain.size, offset + partPlainMax)
            val chunk = plain.copyOfRange(offset, end)
            val enc = encryptPart(fileKey, chunk, fileId, partIndex)
            val msgId = blobs.save(enc)
            parts.put(
                JSONObject()
                    .put("msgId", msgId)
                    .put("size", chunk.size.toLong())
                    .put("encSize", enc.size.toLong()),
            )
            offset = end
            partIndex++
        }

        val wrappedKey = Vault.envelopeToJson(VaultCrypto.wrapFileKey(masterKey, fileKey, fileId))
        return index.putFile(
            path,
            size = plain.size.toLong(),
            parts = parts,
            mtime = mtime,
            fileId = fileId,
            wrappedKey = wrappedKey,
        )
    }

    /** Lê e decifra `path` inteiramente. */
    fun readFile(path: String, masterKey: ByteArray): ByteArray {
        val node = index.get(path) ?: throw IllegalArgumentException("Caminho não existe no índice: $path")
        val fileId = node.optString("fileId").ifEmpty { throw IllegalArgumentException("Nó sem fileId: $path") }
        val wrapped = node.optJSONObject("wrappedKey") ?: throw IllegalArgumentException("Nó sem wrappedKey: $path")
        val fileKey = VaultCrypto.unwrapFileKey(masterKey, Vault.envelopeFromJson(wrapped), fileId)

        val out = ByteArrayOutputStream()
        val parts = node.optJSONArray("parts") ?: JSONArray()
        for (i in 0 until parts.length()) {
            val p = parts.getJSONObject(i)
            val encSize = p.optLong("encSize", p.optLong("size"))
            if (encSize == 0L) continue
            val enc = blobs.read(p.getLong("msgId"), 0, encSize)
            out.write(decryptPart(fileKey, enc, fileId, i))
        }
        return out.toByteArray()
    }

    private fun encryptPart(fileKey: ByteArray, chunk: ByteArray, fileId: String, partIndex: Int): ByteArray {
        val block = CryptoConstants.PLAIN_BLOCK_SIZE
        val out = ByteArrayOutputStream()
        var offset = 0
        var blockIndex = 0
        while (offset < chunk.size) {
            val end = minOf(chunk.size, offset + block)
            out.write(VaultCrypto.encryptBlock(fileKey, chunk.copyOfRange(offset, end), fileId, partIndex, blockIndex))
            offset = end
            blockIndex++
        }
        return out.toByteArray()
    }

    private fun decryptPart(fileKey: ByteArray, enc: ByteArray, fileId: String, partIndex: Int): ByteArray {
        val block = CryptoConstants.ENC_BLOCK_SIZE
        val out = ByteArrayOutputStream()
        var offset = 0
        var blockIndex = 0
        while (offset < enc.size) {
            val end = minOf(enc.size, offset + block)
            out.write(VaultCrypto.decryptBlock(fileKey, enc.copyOfRange(offset, end), fileId, partIndex, blockIndex))
            offset = end
            blockIndex++
        }
        return out.toByteArray()
    }
}
