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
 * A1/A2 (review): o TDLib reemite o link do QR a cada ~30s — a UI precisa
 * receber o link novo; e cancelQr() precisa CANCELAR o job (um QR confirmado
 * depois do cancelar não pode logar nem sobrescrever o estado).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LoginQrRefreshTest {

    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)
    @After fun tearDown() = Dispatchers.resetMain()

    private class RefreshingQrPort(
        private val gate: CompletableDeferred<Boolean>,
    ) : TelegramPort {
        override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult =
            SendCodeResult.Sent("h", true)
        override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult =
            SignInResult.Success()
        override suspend fun checkPassword(password: String): Boolean = true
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
        override suspend fun requestQrLogin(): QrLoginResult = QrLoginResult.Pending("tg://login?token=old")
        override suspend fun awaitQrAuthorization(timeoutMs: Long): Boolean = gate.await()
        override suspend fun awaitQrAuthorization(timeoutMs: Long, onLink: (String) -> Unit): Boolean {
            onLink("tg://login?token=new")
            return gate.await()
        }
        override val isConnected: Boolean = true
        override val dcId: Int? = 2
    }

    @Test
    fun `A1 link renovado do TDLib atualiza o estado e a UI redesenha o QR`() = runTest(dispatcher) {
        val gate = CompletableDeferred<Boolean>()
        val vm = LoginViewModel(telegramPort = RefreshingQrPort(gate))
        vm.startQrLogin()
        runCurrent()
        assertEquals(LoginViewModel.UiState.QrWaiting("tg://login?token=new"), vm.uiState.value)
        gate.complete(true)
        advanceUntilIdle()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.Success)
    }

    @Test
    fun `A2 QR confirmado depois do cancelar nao loga nem sobrescreve o estado`() = runTest(dispatcher) {
        val gate = CompletableDeferred<Boolean>()
        val vm = LoginViewModel(telegramPort = RefreshingQrPort(gate))
        vm.startQrLogin()
        runCurrent()
        assertTrue(vm.uiState.value is LoginViewModel.UiState.QrWaiting)
        vm.cancelQr()
        assertEquals(LoginViewModel.UiState.Idle, vm.uiState.value)
        gate.complete(true)
        advanceUntilIdle()
        assertEquals("cancelado não vira Success", LoginViewModel.UiState.Idle, vm.uiState.value)
    }
}
