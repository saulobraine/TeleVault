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
 * Sessão persistida do TDLib: num restart com cliente já autorizado o app
 * deve entrar direto no cofre (me() responde), sem novo login. No modo demo
 * (porta nula) é no-op — o Login continua na tela de telefone.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LoginSessionRestoreTest {

    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)
    @After fun tearDown() = Dispatchers.resetMain()

    private class FakePort(
        private val failFirst: Int,
        private val user: TgUser,
    ) : TelegramPort {
        var meCalls = 0
        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult =
            SendCodeResult.Sent("h", true)
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult =
            SignInResult.Success()
        override suspend fun checkPassword(password: String): Boolean = true
        override suspend fun me(): TgUser {
            meCalls++
            if (meCalls <= failFirst) throw IllegalStateException("AUTHORIZATION_STATE_WAIT_PHONE_NUMBER")
            return user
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
        override val isConnected: Boolean = true
        override val dcId: Int? = 2
    }

    @Test
    fun `sessao autorizada restaura o login pulando telefone e codigo`() = runTest(dispatcher) {
        val port = FakePort(failFirst = 2, user = TgUser(id = "42", firstName = "Ana"))
        val vm = LoginViewModel(telegramPort = port)

        vm.restoreSessionIfAuthorized()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertTrue("deve terminar em Success, veio $state", state is LoginViewModel.UiState.Success)
        assertEquals("Ana", (state as LoginViewModel.UiState.Success).user?.firstName)
        assertEquals(3, port.meCalls)
    }

    @Test
    fun `sem porta real o restore e no-op e mantem Idle`() = runTest(dispatcher) {
        val vm = LoginViewModel(telegramPort = null)
        vm.restoreSessionIfAuthorized()
        advanceUntilIdle()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
    }

    @Test
    fun `nao restaura enquanto o usuario esta digitando o codigo`() = runTest(dispatcher) {
        val port = FakePort(failFirst = 0, user = TgUser(id = "1"))
        val vm = LoginViewModel(telegramPort = port)
        vm.demoLogin()
        vm.restoreSessionIfAuthorized()
        advanceUntilIdle()
        assertEquals(0, port.meCalls)
    }
}
