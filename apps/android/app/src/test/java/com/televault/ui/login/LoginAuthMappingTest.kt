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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Fase 1.4/1.5/1.7: mapeamento dos resultados da porta (TDLib) para os
 * estados da UI — código, 2FA, erro, QR real e modo demo.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LoginAuthMappingTest {

    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)
    @After fun tearDown() = Dispatchers.resetMain()

    private class FakePort(
        var sendCodeResult: SendCodeResult = SendCodeResult.Sent("hash-1", true),
        var signInResult: SignInResult = SignInResult.Success(needPassword = false),
        var passwordOk: Boolean = true,
        var qrResult: QrLoginResult = QrLoginResult.Pending("tg://login?token=abc"),
        var qrAuthorized: Boolean = true,
    ) : TelegramPort {
        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult = sendCodeResult
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult = signInResult
        override suspend fun checkPassword(password: String): Boolean = passwordOk
        override suspend fun me(): TgUser = TgUser(id = "42", firstName = "Ana")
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
        override suspend fun requestQrLogin(): QrLoginResult = qrResult
        override suspend fun awaitQrAuthorization(timeoutMs: Long): Boolean = qrAuthorized
        override val isConnected: Boolean = true
        override val dcId: Int? = 2
    }

    @Test
    fun `sendCode com sucesso vira CodeSent com o hash do TDLib`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = FakePort())
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        assertEquals(
            LoginViewModel.UiState.CodeSent("hash-1"),
            vm.uiState.value,
        )
    }

    @Test
    fun `sendCode com erro propaga a mensagem do TDLib`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = FakePort(sendCodeResult = SendCodeResult.Error("400", "PHONE_INVALID")))
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        val state = vm.uiState.value
        assertTrue(state is LoginViewModel.UiState.Error)
        assertEquals("PHONE_INVALID", (state as LoginViewModel.UiState.Error).message)
    }

    @Test
    fun `signIn que pede senha vira NeedPassword e checkPassword conclui em Success`() = runTest(dispatcher) {
        val port = FakePort(signInResult = SignInResult.NeedPassword)
        val vm = LoginViewModel(telegramPort = port)
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        vm.verifyCode("12345")
        advanceUntilIdle()
        assertEquals(LoginViewModel.UiState.NeedPassword, vm.uiState.value)

        vm.checkPassword("segredo")
        advanceUntilIdle()
        val state = vm.uiState.value
        assertTrue("2FA correta deve logar: $state", state is LoginViewModel.UiState.Success)
        assertEquals("Ana", (state as LoginViewModel.UiState.Success).user?.firstName)
    }

    @Test
    fun `checkPassword recusada mantem o usuario fora do cofre`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = FakePort(signInResult = SignInResult.NeedPassword, passwordOk = false))
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        vm.verifyCode("12345")
        advanceUntilIdle()
        vm.checkPassword("errada")
        advanceUntilIdle()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.Error)
    }

    @Test
    fun `signIn direto sem 2FA termina em Success`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = FakePort())
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        vm.verifyCode("12345")
        advanceUntilIdle()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.Success)
    }

    @Test
    fun `login por QR real devolve o link e conclui quando confirmado no outro aparelho`() = runTest(dispatcher) {
        val port = FakePort()
        val vm = LoginViewModel(telegramPort = port)
        vm.startQrLogin()
        advanceUntilIdle()
        val state = vm.uiState.value
        assertTrue("QR confirmado deve logar: $state", state is LoginViewModel.UiState.Success)
    }

    @Test
    fun `QR nao confirmado expira com erro explicativo`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = FakePort(qrAuthorized = false))
        vm.startQrLogin()
        advanceUntilIdle()
        val state = vm.uiState.value
        assertTrue(state is LoginViewModel.UiState.Error)
        assertTrue((state as LoginViewModel.UiState.Error).message.contains("expirou"))
    }

    @Test
    fun `backend sem QR responde erro explicativo`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = FakePort(qrResult = QrLoginResult.Unsupported))
        vm.startQrLogin()
        advanceUntilIdle()
        val state = vm.uiState.value
        assertTrue(state is LoginViewModel.UiState.Error)
        assertTrue((state as LoginViewModel.UiState.Error).message.contains("não suporta"))
    }

    @Test
    fun `modo demo sem porta continua respondendo o fluxo simulado`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = null)
        vm.sendCode("+5511999999999")
        advanceUntilIdle()
        assertEquals(LoginViewModel.UiState.CodeSent("demo-hash"), vm.uiState.value)
        vm.startQrLogin()
        advanceUntilIdle()
        assertTrue("QR real exige credenciais", vm.uiState.value is LoginViewModel.UiState.Error)
    }
}
