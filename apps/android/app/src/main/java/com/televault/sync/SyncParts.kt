package com.televault.sync

import com.televault.index.IndexPaths
import com.televault.telegram.ChatRef
import com.televault.telegram.TgMessage
import org.json.JSONObject

/**
 * Identidade de uma part no índice TVLT1 (mesma regra do desktop,
 * `IndexPaths.partTag`): `c<chatId>:<msgId>` para canal, `g<chatId>:<msgId>`
 * para grupo, `self:<msgId>` para mensagens salvas e `tdc:<msgId>` quando não
 * há chat (partes legadas do desktop).
 */
object SyncParts {

    fun chatJson(chat: ChatRef): JSONObject = JSONObject()
        .put("type", chat.type)
        .apply {
            chat.id?.let { put("id", it) }
            chat.hash?.let { put("hash", it) }
        }

    fun partJson(chat: ChatRef, message: TgMessage): JSONObject {
        val part = JSONObject().put("msgId", message.id).put("size", message.fileSize ?: 0L)
        if (chat.type.isNotEmpty()) part.put("chat", chatJson(chat))
        return part
    }

    fun tag(chat: ChatRef, msgId: Long): String = IndexPaths.partTag(partJson(chat, emptyMessage(msgId)))

    private fun emptyMessage(msgId: Long): TgMessage = TgMessage(id = msgId)
}
