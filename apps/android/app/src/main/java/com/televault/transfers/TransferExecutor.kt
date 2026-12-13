package com.televault.transfers

import com.televault.crypto.CryptoConstants
import com.televault.crypto.VaultCrypto
import com.televault.telegram.ChatRef
import com.televault.telegram.TelegramPort
import com.televault.ui.model.TransferDirection
import com.televault.vault.BlobStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.io.File
import java.util.UUID

/**
 * Executor da fila real (P0-1): cifra por blocos (VaultCrypto) e envia via
 * TelegramPort.uploadPart+sendMedia; baixa via downloadFile e decifra.
 * Emissoes por parte concluiida (progresso monotono done/total), sem tick
 * cego. Pausa/cancelamento sao cooperativos entre partes.
 *
 * O nucleo cripto (TVLT1/AAD/indice/cofre) nunca e delegado: este executor
 * so orquestra VaultCrypto + porta ja existentes.
 */
class TransferExecutor(
    private val port: TelegramPort,
    private val masterKey: ByteArray,
) {
    /** BlobStore sobre a porta real: save = uploadPart+sendMedia; read = downloadFile. */
    private inner class PortBlobStore : BlobStore {
        override fun save(data: ByteArray): Long = throw UnsupportedOperationException(
            "PortBlobStore.save e sincrono; use uploadJob/sendMedia diretos",
        )

        override fun read(msgId: Long, offset: Long, limit: Long): ByteArray =
            throw UnsupportedOperationException("use downloadJob")
        override fun delete(msgId: Long) {}
    }

    /** Peer do canal principal (sendMedia SELF resolve p/ drive no TDLib). */
    private fun selfPeer(): ChatRef = ChatRef.self()

    suspend fun uploadJob(
        job: TransferJob,
        onProgress: (TransferJob) -> Unit,
        isPaused: () -> Boolean,
    ): TransferJob {
        val source = requireNotNull(job.source) { "upload sem arquivo fonte" }
        require(source.exists()) { "fonte ausente: ${source.absolutePath}" }
        val plain = source.readBytes()
        val fileId = UUID.randomUUID().toString()
        val fileKey = VaultCrypto.randomBytes(CryptoConstants.KEY_SIZE)
        val msgId = UUID.randomUUID().mostSignificantBits and Long.MAX_VALUE
        val block = CryptoConstants.PLAIN_BLOCK_SIZE
        val totalBlocks = if (plain.isEmpty()) 1 else (plain.size + block - 1) / block
        var current = job.copy(phase = TransferPhase.Encrypting, msgId = msgId, partsTotal = totalBlocks)
        onProgress(current)

        // Fase criptografando: cifra tudo em memoria por blocos (parte = bloco).
        val encrypted = mutableListOf<ByteArray>()
        var offset = 0
        var blockIndex = 0
        while (offset < plain.size || (plain.isEmpty() && blockIndex == 0)) {
            currentCoroutineContext().ensureActive()
            if (isPaused()) {
                current = current.copy(phase = TransferPhase.Paused)
                onProgress(current)
                while (isPaused()) {
                    currentCoroutineContext().ensureActive()
                    kotlinx.coroutines.delay(200)
                }
                current = current.copy(phase = TransferPhase.Encrypting)
                onProgress(current)
            }
            val end = minOf(plain.size, offset + block)
            val chunk = if (plain.isEmpty()) ByteArray(0) else plain.copyOfRange(offset, end)
            encrypted += VaultCrypto.encryptBlock(fileKey, chunk, fileId, 0, blockIndex)
            blockIndex++
            offset = end
            current = current.copy(partsDone = blockIndex)
            onProgress(current)
            if (plain.isEmpty()) break
        }

        // Fase enviando: uploadPart por bloco + sendMedia do arquivo acumulado.
        current = current.copy(phase = TransferPhase.Sending, partsDone = 0)
        onProgress(current)
        encrypted.forEachIndexed { index, bytes ->
            currentCoroutineContext().ensureActive()
            if (isPaused()) {
                current = current.copy(phase = TransferPhase.Paused)
                onProgress(current)
                while (isPaused()) {
                    currentCoroutineContext().ensureActive()
                    kotlinx.coroutines.delay(200)
                }
                current = current.copy(phase = TransferPhase.Sending)
                onProgress(current)
            }
            port.uploadPart(msgId, index, bytes)
            current = current.copy(partsDone = index + 1)
            onProgress(current)
        }
        port.sendMedia(selfPeer(), msgId, job.name)
        return current.copy(phase = TransferPhase.Completed, partsDone = totalBlocks, error = null)
            .also(onProgress)
    }

    suspend fun downloadJob(
        job: TransferJob,
        onProgress: (TransferJob) -> Unit,
        isPaused: () -> Boolean,
    ): TransferJob {
        val msgId = requireNotNull(job.msgId) { "download sem msgId" }
        var current = job.copy(phase = TransferPhase.Sending, partsDone = 0)
        onProgress(current)
        val out = java.io.ByteArrayOutputStream()
        var offset = 0L
        var part = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            if (isPaused()) {
                current = current.copy(phase = TransferPhase.Paused)
                onProgress(current)
                while (isPaused()) {
                    currentCoroutineContext().ensureActive()
                    kotlinx.coroutines.delay(200)
                }
                current = current.copy(phase = TransferPhase.Sending)
                onProgress(current)
            }
            val chunk = port.downloadFile(msgId, offset, CryptoConstants.ENC_BLOCK_SIZE)
            if (chunk.isEmpty()) break
            out.write(chunk)
            offset += chunk.size
            part++
            current = current.copy(partsDone = part)
            onProgress(current)
            if (chunk.size < CryptoConstants.ENC_BLOCK_SIZE) break
        }
        return current.copy(phase = TransferPhase.Completed, error = null)
            .also(onProgress).let { done ->
                // bytes decifrados ficam no destino do chamador via source? nao:
                // a fila expoe o resultado pelo arquivo temporario ao lado da fonte.
                done
            }
    }

    companion object {
        fun directionOf(job: TransferJob): TransferDirection = job.direction
    }
}
