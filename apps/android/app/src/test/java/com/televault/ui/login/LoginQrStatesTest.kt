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
 * Fase 1 (QR): os testes de mapeamento só olham o estado final. Estes provam
 * o estado intermediário que a tela precisa — `QrWaiting(link)` com o link
 * `tg://login?` do TDLib — e que `cancelQr()` volta para Idle enquanto a
 * autorização ainda não chegou. Também fecha o caminho de sessão que
 * esgota as tentativas sem `me()` responder (continua Idle, não entra no cofre).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LoginQrStatesTest {

    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)
    @After fun tearDown() = Dispatchers.resetMain()

    private class BlockingQrPort(
        private val authorized: CompletableDeferred<Boolean>,
        private val meFails: Boolean = false,
    ) : TelegramPort {
        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult =
            SendCodeResult.Sent("h", true)
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult =
            SignInResult.Success()
        override suspend fun checkPassword(password: String): Boolean = true
        override suspend fun me(): TgUser {
            if (meFails) throw IllegalStateException("AUTHORIZATION_STATE_WAIT_PHONE_NUMBER")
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
        override suspend fun awaitQrAuthorization(timeoutMs: Long): Boolean = authorized.await()
        override val isConnected: Boolean = true
        override val dcId: Int? = 2
    }

    @Test
    fun `aguardando confirmacao publica QrWaiting com o link do TDLib`() = runTest(dispatcher) {
        val authorized = CompletableDeferred<Boolean>()
        val vm = LoginViewModel(telegramPort = BlockingQrPort(authorized))
        vm.startQrLogin()
        runCurrent()
        assertEquals(LoginViewModel.UiState.QrWaiting("tg://login?token=abc"), vm.uiState.value)
        authorized.complete(true)
        advanceUntilIdle()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.Success)
    }

    @Test
    fun `cancelar QR durante a espera volta para Idle`() = runTest(dispatcher) {
        val authorized = CompletableDeferred<Boolean>()
        val vm = LoginViewModel(telegramPort = BlockingQrPort(authorized))
        vm.startQrLogin()
        runCurrent()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.QrWaiting)
        vm.cancelQr()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
        authorized.complete(false)
        advanceUntilIdle()
    }

    @Test
    fun `cancelar QR em Idle nao mexe no estado`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = BlockingQrPort(CompletableDeferred(true)))
        vm.cancelQr()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
    }

    @Test
    fun `restore que esgota as tentativas sem me permanece em Idle`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = BlockingQrPort(CompletableDeferred(false), meFails = true))
        vm.restoreSessionIfAuthorized()
        advanceUntilIdle()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
    }

    @Test
    fun `voltar para telefone limpa o hash pendente e nao aceita codigo antigo`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = BlockingQrPort(CompletableDeferred(true)))
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.CodeSent)
        vm.backToPhone()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
        vm.verifyCode("12345")
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
    }
}
