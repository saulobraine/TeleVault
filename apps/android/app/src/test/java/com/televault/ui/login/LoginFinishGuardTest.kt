package com.televault.ui.login

import com.televault.telegram.ChatRef
import com.televault.telegram.DialogEntry
import com.televault.telegram.EnsuredChannel
import com.televault.telegram.FindIndexResult
import com.televault.telegram.FolderChannelResult
import com.televault.telegram.QrLoginResult
import com.televault.telegram.SendCodeResult
import com.televault.telegram.SignInResult
import com.televault.telegram.TelegramPort
import com.televault.telegram.TgMessage
import com.televault.telegram.TgUser
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * N3 (review): `finishLogin()` lança coroutine própria para o `me()`; se o
 * usuário fechar o QR (ou cancelar) nesse intervalo, o `Success` não pode ser
 * publicado — o guard é reavaliado depois do `me()`.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LoginFinishGuardTest {

    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)
    @After fun tearDown() = Dispatchers.resetMain()

    private class SlowMePort(
        private val qrGate: CompletableDeferred<Boolean>,
        private val meGate: CompletableDeferred<Unit>,
    ) : TelegramPort {
        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult =
            SendCodeResult.Sent("h", true)
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult =
            SignInResult.Success()
        override suspend fun checkPassword(password: String): Boolean = true
        override suspend fun me(): TgUser {
            meGate.await()
            return TgUser(id = "42", firstName = "Ana")
        }
        override suspend fun ensureChannel(): EnsuredChannel = EnsuredChannel("1", "", "c", false)
        override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int): ByteArray = ByteArray(0)
        override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray): Boolean = true
        override suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String): TgMessage = TgMessage(1)
        override suspend fun findLatestIndex(knownMsgId: Long?, masterKeyBytes: ByteArray?): FindIndexResult =
            FindIndexResult(0, same = true)
        override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String): Long = 0
        override suspend fun createFolderChannel(name: String): FolderChannelResult =
            FolderChannelResult("channel", "2", "", name)
        override suspend fun listDialogs(): List<DialogEntry> = emptyList()
        override suspend fun connect(): Boolean = true
        override suspend fun disconnect() {}
        override suspend fun requestQrLogin(): QrLoginResult = QrLoginResult.Pending("tg://login?token=abc")
        override suspend fun awaitQrAuthorization(timeoutMs: Long): Boolean = qrGate.await()
        override val isConnected: Boolean = true
        override val dcId: Int? = 2
    }

    @Test
    fun `N3 fechar o QR durante o me nao publica Success`() = runTest(dispatcher) {
        val qrGate = CompletableDeferred(true)
        val meGate = CompletableDeferred<Unit>()
        val vm = LoginViewModel(telegramPort = SlowMePort(qrGate, meGate))
        vm.startQrLogin()
        runCurrent()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.QrWaiting)

        // QR autorizado → finishLogin iniciado, parado no me().
        runCurrent()
        vm.cancelQr()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)

        meGate.complete(Unit)
        advanceUntilIdle()
        assertEquals("Success tardio não pode sobrescrever o cancelamento",
            LoginViewModel.UiState.Idle, vm.uiState.value)
    }

    @Test
    fun `N5 toString do LoginViewModel redige o api hash`() {
        val vm = LoginViewModel(telegramPort = null, apiId = 123456, apiHash = "segredo-super-hash")
        val text = vm.toString()
        assertTrue("mostra o apiId público: $text", text.contains("123456"))
        assertTrue("redige o hash: $text", text.contains("apiHash=***"))
        assertTrue("não vaza o hash: $text", !text.contains("segredo-super-hash"))
    }
}
