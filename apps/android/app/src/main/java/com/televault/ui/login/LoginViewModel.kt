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
import kotlinx.coroutines.Job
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

    /**
     * N5: `apiHash` é credencial — qualquer dump/toString/log do VM não pode
     * imprimi-la. O apiId (público) e o formato aparecem; o hash sai como ***.
     */
    override fun toString(): String =
        "LoginViewModel(hasPort=${telegramPort != null}, apiId=$apiId, apiHash=${if (apiHash.isBlank()) "" else "***"})"


    companion object {
        // M2: o cliente TDLib pode levar ~15s para emitir Ready num cold start.
        private const val RESTORE_ATTEMPTS = 6
        private const val RESTORE_RETRY_MS = 3_000L

        // A1: o TDLib renova o link do QR a cada ~30s; teto de 3 min.
        private const val QR_AUTH_TIMEOUT_MS = 180_000L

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
                        else finishLogin { it is UiState.SigningIn }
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
                if (port.checkPassword(password)) finishLogin { it is UiState.CheckingPassword }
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
    /** A2: job do login por QR — cancelado em cancelQr() para não vazar 120s. */
    private var qrJob: Job? = null

    fun startQrLogin() {
        val port = telegramPort
        if (port == null) {
            _uiState.value = UiState.Error("Login por QR requer credenciais do Telegram configuradas")
            return
        }
        qrJob?.cancel()
        _uiState.value = UiState.RequestingQr
        qrJob = viewModelScope.launch {
            when (val result = port.requestQrLogin()) {
                is QrLoginResult.Pending -> {
                    if (_uiState.value !is UiState.RequestingQr) return@launch
                    _uiState.value = UiState.QrWaiting(result.link)
                    // A1: cada link novo reemite o estado e a UI redesenha o QR.
                    val authorized = port.awaitQrAuthorization(
                        timeoutMs = QR_AUTH_TIMEOUT_MS,
                        onLink = { link ->
                            if (_uiState.value is UiState.QrWaiting) _uiState.value = UiState.QrWaiting(link)
                        },
                    )
                    // A2: se o usuário cancelou (ou o estado mudou), não escreve nada.
                    if (_uiState.value !is UiState.QrWaiting) return@launch
                    if (authorized) finishLogin { it is UiState.QrWaiting }
                    else _uiState.value = UiState.Error("QR expirou — gere um novo código")
                }
                QrLoginResult.Unsupported ->
                    if (_uiState.value is UiState.RequestingQr) {
                        _uiState.value = UiState.Error("Este backend não suporta login por QR")
                    }
                is QrLoginResult.Error ->
                    if (_uiState.value is UiState.RequestingQr) {
                        _uiState.value = UiState.Error(result.message)
                    }
            }
        }
    }

    /** Cancela a espera do QR: cancela o job e volta para a tela de telefone. */
    fun cancelQr() {
        if (_uiState.value is UiState.QrWaiting || _uiState.value is UiState.RequestingQr) {
            qrJob?.cancel()
            qrJob = null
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

    /**
     * Conclui o login publicando `Success(user)`. N3: o [guard] é reavaliado
     * DEPOIS do `me()` (que é assíncrono) — se o usuário cancelou/fechou o QR
     * nesse meio-tempo, o estado não é sobrescrito.
     */
    private fun finishLogin(guard: (UiState) -> Boolean = { true }) {
        viewModelScope.launch {
            val user = try {
                telegramPort?.me()
            } catch (e: Exception) {
                null
            }
            if (!guard(_uiState.value)) return@launch
            _uiState.value = UiState.Success(user)
        }
    }
}
