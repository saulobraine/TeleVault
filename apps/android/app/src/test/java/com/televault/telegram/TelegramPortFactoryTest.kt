package com.televault.telegram

import android.content.ContextWrapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * TDD da tarefa de credenciais: a factory só constrói o TDLib real quando as
 * credenciais são válidas; sem elas devolve null (modo demo) sem tocar em
 * TDLib nem no contexto — é o que roda em CI/emulador sem credenciais.
 */
class TelegramPortFactoryTest {

    @Test
    fun `modeFor espelha a resolucao de credenciais`() {
        assertEquals(TelegramMode.Real, TelegramPortFactory.modeFor(123, "hash"))
        assertEquals(TelegramMode.Demo, TelegramPortFactory.modeFor(0, "hash"))
        assertEquals(TelegramMode.Demo, TelegramPortFactory.modeFor(123, ""))
        assertEquals(TelegramMode.Demo, TelegramPortFactory.modeFor(-1, "hash"))
    }

    @Test
    fun `create devolve null em modo demo sem credenciais`() {
        TelegramPortFactory.resetForTest()
        val context = ContextWrapper(null)
        assertNull(TelegramPortFactory.create(context, apiId = 0, apiHash = ""))
        assertNull(TelegramPortFactory.create(context, apiId = 0, apiHash = "hash"))
        assertNull(TelegramPortFactory.create(context, apiId = 98765, apiHash = "   "))
    }

    @Test
    fun `create default le BuildConfig e em CI sem credenciais e demo`() {
        TelegramPortFactory.resetForTest()
        val fromBuild = TelegramPortFactory.modeFor(
            com.televault.app.BuildConfig.TELEGRAM_API_ID,
            com.televault.app.BuildConfig.TELEGRAM_API_HASH,
        )
        if (fromBuild == TelegramMode.Demo) {
            assertNull(TelegramPortFactory.create(ContextWrapper(null)))
        }
    }

    @Test
    fun `B1 invalidate descarta a porta em cache apos o logout`() {
        TelegramPortFactory.resetForTest()
        var alive = true
        val fake = object : com.televault.telegram.TelegramPort {
            override suspend fun sendCode(apiId: Int, apiHash: String, phone: String) = com.televault.telegram.SendCodeResult.Sent("h", true)
            override suspend fun signIn(phone: String, phoneCodeHash: String, code: String) = com.televault.telegram.SignInResult.Success()
            override suspend fun checkPassword(password: String) = true
            override suspend fun me() = com.televault.telegram.TgUser(id = "1")
            override suspend fun ensureChannel() = com.televault.telegram.EnsuredChannel("1", "", "c", false)
            override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int) = ByteArray(0)
            override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray) = true
            override suspend fun sendMedia(peer: com.televault.telegram.ChatRef, fileHandle: Any, caption: String) = com.televault.telegram.TgMessage(1)
            override suspend fun findLatestIndex(knownMsgId: Long?, masterKeyBytes: ByteArray?) = com.televault.telegram.FindIndexResult(0, same = true)
            override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String) = 0L
            override suspend fun createFolderChannel(name: String) = com.televault.telegram.FolderChannelResult("channel", "2", "", name)
            override suspend fun listDialogs() = emptyList<com.televault.telegram.DialogEntry>()
            override suspend fun connect() = true
            override suspend fun disconnect() {}
            override val isConnected: Boolean get() = alive
            override val dcId: Int? = 2
            override fun isAlive(): Boolean = alive
        }
        TelegramPortFactory.setCachedForTest(fake)
        assertEquals(fake, TelegramPortFactory.cachedForTest())
        alive = false
        TelegramPortFactory.invalidate()
        assertNull("cache precisa ser limpo no logout", TelegramPortFactory.cachedForTest())
        TelegramPortFactory.resetForTest()
    }
}
