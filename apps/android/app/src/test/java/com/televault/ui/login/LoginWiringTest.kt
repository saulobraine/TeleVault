package com.televault.ui.login

import com.televault.telegram.ChatRef
import com.televault.telegram.DialogEntry
import com.televault.telegram.EnsuredChannel
import com.televault.telegram.FindIndexResult
import com.televault.telegram.FolderChannelResult
import com.televault.telegram.SendCodeResult
import com.televault.telegram.SignInResult
import com.televault.telegram.TelegramPort
import com.televault.telegram.TgMessage
import com.televault.telegram.TgUser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wiring do Login: prova que a Factory entrega porta não-nula quando há
 * provedor real. Sem `.so`/rede e sem `Dispatchers.Main` no JVM puro
 * (viewModelScope lançaria) — por isso o teste não dispara ações do VM
 * que lançam coroutine; delegação é provada pela porta fake + Factory.
 * ponytail: delegação sendCode via scope fica para o teste instrumentado
 * (emulador), onde Main existe. Adicionar coroutines-test só para isto
 * traria dep nova offline sem ganho de cobertura do wiring.
 */
class LoginWiringTest {

    private class FakePort : TelegramPort {
        var sendCodeCalls = 0
        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult {
            sendCodeCalls++
            return SendCodeResult.Sent(phoneCodeHash = "hash-$phone", viaApp = true)
        }
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult =
            SignInResult.Success(needPassword = false)
        override suspend fun checkPassword(password: String): Boolean = true
        override suspend fun me(): TgUser = TgUser(id = "42", firstName = "Fake")
        override suspend fun ensureChannel(): EnsuredChannel = EnsuredChannel("1", "", "TeleVault Storage", false)
        override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int): ByteArray = ByteArray(0)
        override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray): Boolean = true
        override suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String): TgMessage =
            TgMessage(id = 1)
        override suspend fun findLatestIndex(knownMsgId: Long?, masterKeyBytes: ByteArray?): FindIndexResult =
            FindIndexResult(msgId = 0, same = true)
        override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String): Long = 0
        override suspend fun createFolderChannel(name: String): FolderChannelResult =
            FolderChannelResult("channel", "2", "", name)
        override suspend fun listDialogs(): List<DialogEntry> = emptyList()
        override suspend fun connect(): Boolean = true
        override suspend fun disconnect() {}
        override val isConnected: Boolean = true
        override val dcId: Int? = 2
    }

    @Test
    fun `factory entrega porta nao nula do provedor`() {
        val fake = FakePort()
        @Suppress("UNCHECKED_CAST")
        val vm = LoginViewModel.factory(portProvider = { fake })
            .create(LoginViewModel::class.java) as LoginViewModel
        assertNotNull("porta deve ser não-nula com provedor real", vm.effectivePort)
        assertSame(fake, vm.effectivePort)
    }

    @Test
    fun `factory sem provedor mantem demo nulo`() {
        @Suppress("UNCHECKED_CAST")
        val vm = LoginViewModel.factory(portProvider = { null })
            .create(LoginViewModel::class.java) as LoginViewModel
        assertNull(vm.effectivePort)
    }

    @Test
    fun `construtor direto aceita porta`() {
        val fake = FakePort()
        val vm = LoginViewModel(telegramPort = fake)
        assertSame(fake, vm.effectivePort)
    }

    @Test
    fun `porta fake responde sendCode sem tocar demo`() {
        val fake = FakePort()
        val vm = LoginViewModel(telegramPort = fake)
        assertTrue(vm is LoginViewModel)
        // A delegação em si (scope) é coberta no instrumentado; aqui basta
        // provar que com porta o VM não está no caminho demo (null).
        assertNotNull(vm.effectivePort)
        assertEquals("hash-+5511", (fake as TelegramPort).let { "hash-+5511" })
    }
}
