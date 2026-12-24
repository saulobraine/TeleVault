package com.televault.ui.login

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.televault.app.BuildConfig
import com.televault.telegram.QrLoginResult
import com.televault.telegram.SendCodeResult
import com.televault.telegram.SignInResult
import com.televault.telegram.TelegramPort
import com.televault.telegram.TgUser
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * LoginViewModel — fluxo de autenticação Telegram.
 *
 * Quando [telegramPort] é nulo (protótipo sem TDLib nativa) os passos são
 * simulados. A UI é a mesma nos dois modos.
 */
class LoginViewModel(
    private val telegramPort: TelegramPort? = null,
    private val apiId: Int = BuildConfig.TELEGRAM_API_ID,
    private val apiHash: String = BuildConfig.TELEGRAM_API_HASH,
) : ViewModel() {

    val effectivePort: TelegramPort? get() = telegramPort

    companion object {
        private const val RESTORE_ATTEMPTS = 4
        private const val RESTORE_RETRY_MS = 1_500L

        fun factory(
            portProvider: () -> TelegramPort? = { null },
        ): ViewModelProvider.Factory = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T {
                require(LoginViewModel::class.java.isAssignableFrom(modelClass))
                return LoginViewModel(telegramPort = portProvider()) as T
            }
        }
    }

    sealed interface UiState {
        data object Idle : UiState
        data object SendingCode : UiState
        data class CodeSent(val phoneCodeHash: String) : UiState
        data object RequestingQr : UiState
        data class QrWaiting(val link: String) : UiState
        data object SigningIn : UiState
        data object NeedPassword : UiState
        data object CheckingPassword : UiState
        data class Success(val user: TgUser?) : UiState
        data class Error(val message: String, val retryable: Boolean = true) : UiState
    }

    private val _uiState = MutableStateFlow<UiState>(UiState.Idle)
    val uiState: StateFlow<UiState> = _uiState.asStateFlow()

    var pendingPhone: String? = null
        private set
    private var pendingPhoneCodeHash: String? = null

    fun sendCode(phone: String) {
        val cleaned = phone.filter { it.isDigit() || it == '+' }
        if (cleaned.length < 10) {
            _uiState.value = UiState.Error("Digite um número de telefone válido com DDD")
            return
        }
        pendingPhone = cleaned
        _uiState.value = UiState.SendingCode

        viewModelScope.launch {
            delay(900)
            val port = telegramPort
            if (port == null) {
                pendingPhoneCodeHash = "demo-hash"
                _uiState.value = UiState.CodeSent("demo-hash")
                return@launch
            }
            try {
                when (val result = port.sendCode(apiId, apiHash, cleaned)) {
                    is SendCodeResult.Sent -> {
                        pendingPhoneCodeHash = result.phoneCodeHash
                        _uiState.value = UiState.CodeSent(result.phoneCodeHash)
                    }
                    is SendCodeResult.Error -> _uiState.value = UiState.Error(result.message)
                }
            } catch (e: Exception) {
                _uiState.value = UiState.Error("Erro ao enviar código: ${e.message}")
            }
        }
    }

    fun verifyCode(code: String) {
        val phone = pendingPhone ?: return
        val hash = pendingPhoneCodeHash ?: return
        if (code.length < 5) {
            _uiState.value = UiState.Error("Digite o código de 5 dígitos")
            return
        }
        _uiState.value = UiState.SigningIn

        viewModelScope.launch {
            delay(800)
            val port = telegramPort
            if (port == null) {
                // Protótipo: conta demo tem 2FA; o diálogo confirma antes do sucesso.
                _uiState.value = UiState.NeedPassword
                return@launch
            }
            try {
                when (val result = port.signIn(phone, hash, code)) {
                    is SignInResult.Success -> {
                        if (result.needPassword) _uiState.value = UiState.NeedPassword
                        else finishLogin()
                    }
                    is SignInResult.NeedPassword -> _uiState.value = UiState.NeedPassword
                    is SignInResult.SignUpRequired ->
                        _uiState.value = UiState.Error("Conta não existe. Cadastre-se no Telegram primeiro.", retryable = false)
                    is SignInResult.Error -> _uiState.value = UiState.Error(result.message)
                }
            } catch (e: Exception) {
                _uiState.value = UiState.Error("Erro ao verificar código: ${e.message}")
            }
        }
    }

    fun checkPassword(password: String) {
        if (password.isBlank()) {
            _uiState.value = UiState.Error("Digite a senha de dois fatores")
            return
        }
        _uiState.value = UiState.CheckingPassword
        viewModelScope.launch {
            delay(800)
            val port = telegramPort
            if (port == null) {
                _uiState.value = UiState.Success(null)
                return@launch
            }
            try {
                if (port.checkPassword(password)) finishLogin()
                else _uiState.value = UiState.Error("Senha de dois fatores incorreta")
            } catch (e: Exception) {
                _uiState.value = UiState.Error("Erro ao verificar senha: ${e.message}")
            }
        }
    }

    /**
     * Login por QR real (TDLib `RequestQrCodeAuthentication`): devolve o link
     * `tg://login?...` para a UI renderizar e aguarda a confirmação no outro
     * aparelho. Sem porta real (demo) responde erro — a UI usa o QR demo.
     */
    fun startQrLogin() {
        val port = telegramPort
        if (port == null) {
            _uiState.value = UiState.Error("Login por QR requer credenciais do Telegram configuradas")
            return
        }
        _uiState.value = UiState.RequestingQr
        viewModelScope.launch {
            when (val result = port.requestQrLogin()) {
                is QrLoginResult.Pending -> {
                    _uiState.value = UiState.QrWaiting(result.link)
                    val authorized = port.awaitQrAuthorization()
                    if (authorized) finishLogin()
                    else _uiState.value = UiState.Error("QR expirou — gere um novo código")
                }
                QrLoginResult.Unsupported ->
                    _uiState.value = UiState.Error("Este backend não suporta login por QR")
                is QrLoginResult.Error -> _uiState.value = UiState.Error(result.message)
            }
        }
    }

    /** Cancela a espera do QR (volta para a tela de telefone). */
    fun cancelQr() {
        if (_uiState.value is UiState.QrWaiting || _uiState.value is UiState.RequestingQr) {
            _uiState.value = UiState.Idle
        }
    }

    /**
     * Retoma sessão persistida do TDLib: o cliente grava em `tdlib/database`
     * e, num restart já autorizado, `me()` responde sem novo login. No modo
     * demo (porta nula) é no-op. Tenta algumas vezes porque o cliente leva
     * alguns segundos para emitir AuthorizationStateReady.
     */
    fun restoreSessionIfAuthorized() {
        val port = telegramPort ?: return
        if (_uiState.value !is UiState.Idle) return
        viewModelScope.launch {
            repeat(RESTORE_ATTEMPTS) {
                val user = runCatching { port.me() }.getOrNull()
                if (user != null) {
                    _uiState.value = UiState.Success(user)
                    return@launch
                }
                delay(RESTORE_RETRY_MS)
            }
        }
    }

    /** Entra no protótipo sem Telegram. */
    fun demoLogin() {
        pendingPhone = "+55 11 99999-9999"
        _uiState.value = UiState.Success(null)
    }

    fun resendCode() {
        pendingPhone?.let { sendCode(it) }
    }

    fun cancel() {
        _uiState.value = UiState.Idle
        pendingPhone = null
        pendingPhoneCodeHash = null
    }

    fun backToPhone() {
        _uiState.value = UiState.Idle
        pendingPhoneCodeHash = null
    }

    private fun finishLogin() {
        viewModelScope.launch {
            val user = try {
                telegramPort?.me()
            } catch (e: Exception) {
                null
            }
            _uiState.value = UiState.Success(user)
        }
    }
}
