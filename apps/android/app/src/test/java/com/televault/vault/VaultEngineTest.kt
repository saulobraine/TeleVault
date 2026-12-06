package com.televault.vault

import com.televault.crypto.CryptoConstants
import com.televault.index.IndexStore
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Random

/**
 * Caminho de dados ponta a ponta (sem rede): escrever cifra em blocos, guarda
 * no BlobStore e registra no índice; ler refaz o inverso. Cobre as fronteiras
 * de bloco (28 B de overhead por bloco) e o fatiamento em múltiplas parts.
 */
class VaultEngineTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private class MemoryBlobStore : BlobStore {
        private val blobs = LinkedHashMap<Long, ByteArray>()
        private var next = 1L
        val count get() = blobs.size
        override fun save(data: ByteArray): Long { val id = next++; blobs[id] = data; return id }
        override fun read(msgId: Long, offset: Long, limit: Long): ByteArray {
            val b = blobs[msgId] ?: throw IllegalStateException("blob $msgId ausente")
            if (offset >= b.size) return ByteArray(0)
            return b.copyOfRange(offset.toInt(), minOf(b.size.toLong(), offset + limit).toInt())
        }
        override fun delete(msgId: Long) { blobs.remove(msgId) }
    }

    private fun engine(blobs: BlobStore, name: String, partPlainMax: Int = VaultEngine.PART_PLAIN_MAX) =
        VaultEngine(blobs, IndexStore(tmp.newFile(name)), partPlainMax)

    @Test
    fun round_trip_across_block_boundaries() {
        val master = Vault.create("senha", n = 1024).masterKey
        val block = CryptoConstants.PLAIN_BLOCK_SIZE
        val sizes = listOf(0, 1, 100, block - 1, block, block + 1, 3 * 1024 * 1024 + 7)
        for (size in sizes) {
            val blobs = MemoryBlobStore()
            val eng = engine(blobs, "i-$size.json")
            val plain = ByteArray(size).also { Random(size.toLong()).nextBytes(it) }
            val path = "/f-$size.bin"
            eng.writeFile(path, plain, master)
            assertArrayEquals("size=$size", plain, eng.readFile(path, master))
        }
    }

    @Test
    fun index_records_fileid_parts_and_wrapped_key() {
        val master = Vault.create("senha", n = 1024).masterKey
        val blobs = MemoryBlobStore()
        val index = IndexStore(tmp.newFile("i.json"))
        val eng = VaultEngine(blobs, index)
        val plain = ByteArray(2 * 1024 * 1024 + 5).also { Random(1).nextBytes(it) }
        eng.writeFile("/a.bin", plain, master)

        val node = index.get("/a.bin")!!
        assertEquals(plain.size.toLong(), node.getLong("size"))
        assertTrue(node.getString("fileId").isNotEmpty())
        assertFalse("wrappedKey não deve conter masterKey", node.getJSONObject("wrappedKey").has("masterKey"))
        assertEquals(1, node.getJSONArray("parts").length())
        assertEquals(1, blobs.count)
        assertEquals(plain.size.toLong(), index.stats().bytes)
    }

    @Test
    fun splits_into_multiple_parts() {
        val master = Vault.create("senha", n = 1024).masterKey
        val blobs = MemoryBlobStore()
        val index = IndexStore(tmp.newFile("i.json"))
        val eng = VaultEngine(blobs, index, partPlainMax = 1000)
        val plain = ByteArray(5000).also { Random(2).nextBytes(it) }
        eng.writeFile("/big.bin", plain, master)

        assertEquals(5, index.get("/big.bin")!!.getJSONArray("parts").length())
        assertEquals(5, blobs.count)
        assertArrayEquals(plain, eng.readFile("/big.bin", master))
    }

    @Test
    fun wrong_master_key_cannot_read() {
        val master = Vault.create("senha", n = 1024).masterKey
        val other = Vault.create("outra", n = 1024).masterKey
        val eng = engine(MemoryBlobStore(), "i.json")
        eng.writeFile("/x.bin", ByteArray(5000) { 1 }, master)
        assertThrows(Exception::class.java) { eng.readFile("/x.bin", other) }
    }
}
