package com.televault.sync

import com.televault.crypto.CryptoConstants
import com.televault.index.IndexPaths
import com.televault.telegram.ChatRef
import com.televault.telegram.TgMessage
import org.json.JSONObject

/**
 * Identidade e metadados de uma part no índice TVLT1.
 *
 * A tag segue a mesma regra do desktop (`IndexPaths.partTag`):
 * `c<chatId>:<msgId>` para canal, `g<chatId>:<msgId>` para grupo,
 * `self:<msgId>` para mensagens salvas e `tdc:<msgId>` sem chat.
 *
 * M3: o tamanho registrado na part é o TAMANHO EM CLARO (`size`) mais o
 * tamanho cifrado no Telegram (`encSize`) — o formato que o `RangeReader` das
 * Fases 4/6 precisa para mapear offset claro → offset cifrado. Foto sem nome
 * no documento ganha nome determinístico e tamanho real da maior variante.
 */
object SyncParts {

    fun chatJson(chat: ChatRef): JSONObject = JSONObject()
        .put("type", chat.type)
        .apply {
            chat.id?.let { put("id", it) }
            chat.hash?.let { put("hash", it) }
        }

    fun partJson(chat: ChatRef, message: TgMessage): JSONObject {
        val part = JSONObject()
            .put("msgId", message.id)
            .put("size", plainSizeOf(message))
            .put("encSize", encSizeOf(message))
        if (chat.type.isNotEmpty()) part.put("chat", chatJson(chat))
        return part
    }

    fun tag(chat: ChatRef, msgId: Long): String = IndexPaths.partTag(partJson(chat, emptyMessage(msgId)))

    /** Tamanho cifrado no Telegram: documento ou maior variante da foto. */
    fun encSizeOf(message: TgMessage): Long =
        message.media?.document?.size
            ?: message.media?.photo?.sizes?.maxOfOrNull { it.size ?: 0L }
            ?: 0L

    /** Tamanho em claro a partir do cifrado (blocos de 1 MiB; 28 B de overhead por bloco). */
    fun plainSizeFromEncrypted(encSize: Long): Long {
        if (encSize <= 0L) return 0L
        val block = CryptoConstants.ENC_BLOCK_SIZE.toLong()
        val full = encSize / block
        val remainder = encSize % block
        val tail = if (remainder > CryptoConstants.OVERHEAD) remainder - CryptoConstants.OVERHEAD else 0L
        return full * CryptoConstants.PLAIN_BLOCK_SIZE + tail
    }

    fun plainSizeOf(message: TgMessage): Long = plainSizeFromEncrypted(encSizeOf(message))

    /** Nome do arquivo: documento com nome; foto ganha nome determinístico. */
    fun fileNameOf(message: TgMessage): String {
        message.fileName?.takeIf { it.isNotBlank() }?.let { return it }
        val photo = message.media?.photo ?: return "midia-${message.id}"
        val extension = if (photo.sizes.any { it.type?.contains("png", ignoreCase = true) == true }) "png" else "jpg"
        return "foto-${message.id}.$extension"
    }

    private fun emptyMessage(msgId: Long): TgMessage = TgMessage(id = msgId)
}
