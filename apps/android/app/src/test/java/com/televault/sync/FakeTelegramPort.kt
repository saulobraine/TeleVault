package com.televault.sync

import com.televault.telegram.ChatRef
import com.televault.telegram.DialogEntry
import com.televault.telegram.EnsuredChannel
import com.televault.telegram.FindIndexResult
import com.televault.telegram.FolderChannelResult
import com.televault.telegram.QrLoginResult
import com.televault.telegram.SendCodeResult
import com.televault.telegram.SignInResult
import com.televault.telegram.TelegramPort
import com.televault.telegram.TgDocAttribute
import com.televault.telegram.TgDocument
import com.televault.telegram.TgMedia
import com.televault.telegram.TgMessage
import com.televault.telegram.TgUser

/**
 * Fake reutilizável da porta Telegram para os testes da Fase 3 (sem rede,
 * sem TDLib). Espelha o contrato real: só o que o teste sobrescreve muda.
 */
open class FakeTelegramPort(
    var mediaByChat: Map<String, List<TgMessage>> = emptyMap(),
    var failOnChatId: String? = null,
    var connected: Boolean = true,
    var connectResult: Boolean = true,
    var downloadBytes: ByteArray = ByteArray(16) { it.toByte() },
) : TelegramPort {

    val scannedChatIds = mutableListOf<String>()
    val createdChannelNames = mutableListOf<String>()
    val downloadChatIds = mutableListOf<String>()
    var downloadCalls = 0
    var truncated: Boolean = false

    override val lastScanTruncated: Boolean get() = truncated

    override suspend fun scanMedia(chat: ChatRef, sinceId: Long): List<TgMessage> {
        val id = chat.id.orEmpty()
        scannedChatIds.add(id)
        if (id == failOnChatId) throw IllegalStateException("offline: falha ao listar canal $id")
        return mediaByChat[id].orEmpty().filter { it.id > sinceId }
    }

    override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int): ByteArray {
        downloadCalls++
        return downloadBytes
    }

    override suspend fun downloadMediaFile(chat: ChatRef, msgId: Long, offset: Long, limit: Int): ByteArray {
        downloadChatIds.add(chat.id.orEmpty())
        return downloadFile(msgId, offset, limit)
    }

    override suspend fun createFolderChannel(name: String): FolderChannelResult {
        createdChannelNames.add(name)
        val id = (899 + createdChannelNames.size).toString()
        return FolderChannelResult("channel", id, "h-$id", name)
    }

    override suspend fun sendCode(apiId: Int, apiHash: String, phone: String) = SendCodeResult.Sent("h", true)
    override suspend fun signIn(phone: String, phoneCodeHash: String, code: String) = SignInResult.Success()
    override suspend fun checkPassword(password: String) = true
    override suspend fun me() = TgUser(id = "1")
    override suspend fun ensureChannel() = EnsuredChannel("1", "", "c", false)
    override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray) = true
    override suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String) = TgMessage(1)
    override suspend fun findLatestIndex(knownMsgId: Long?, masterKeyBytes: ByteArray?) = FindIndexResult(0, same = true)
    override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String) = 0L
    override suspend fun listDialogs() = emptyList<DialogEntry>()
    override suspend fun connect(): Boolean = connectResult
    override suspend fun disconnect() {}
    override suspend fun requestQrLogin(): QrLoginResult = QrLoginResult.Unsupported
    override val isConnected: Boolean get() = connected
    override val dcId: Int? get() = 2

    companion object {
        fun media(msgId: Long, fileName: String, size: Long = 1_234): TgMessage = TgMessage(
            id = msgId,
            date = 1_700_000_000L,
            media = TgMedia(
                document = TgDocument(
                    size = size,
                    mimeType = "image/jpeg",
                    attributes = listOf(TgDocAttribute(fileName = fileName)),
                    id = "doc-$msgId",
                    accessHash = "hash-$msgId",
                    fileReference = ByteArray(0),
                ),
            ),
        )
    }
}
