package com.televault.vault

import java.io.File

/**
 * [BlobStore] local: persiste cada part cifrada como um arquivo e mantém um
 * contador de msgId. É o mesmo encaixe que o transporte Telegram vai ocupar —
 * serve para rodar o motor de dados no device sem rede.
 */
class FileBlobStore(private val dir: File) : BlobStore {
    private val seqFile = File(dir, "_seq")

    init { dir.mkdirs() }

    @Synchronized
    private fun nextId(): Long {
        val current = if (seqFile.exists()) seqFile.readText().trim().toLongOrNull() ?: 0L else 0L
        val id = current + 1
        seqFile.writeText(id.toString())
        return id
    }

    override fun save(data: ByteArray): Long {
        val id = nextId()
        File(dir, "$id.bin").writeBytes(data)
        return id
    }

    override fun read(msgId: Long, offset: Long, limit: Long): ByteArray {
        val file = File(dir, "$msgId.bin")
        if (!file.exists()) throw IllegalStateException("Part $msgId não encontrada")
        if (offset >= file.length()) return ByteArray(0)
        val length = minOf(file.length() - offset, limit).toInt()
        val out = ByteArray(length)
        java.io.RandomAccessFile(file, "r").use {
            it.seek(offset)
            it.readFully(out)
        }
        return out
    }

    override fun delete(msgId: Long) {
        File(dir, "$msgId.bin").delete()
    }
}
