package com.televault.ui.vault

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.vault.VaultSession
import com.televault.vault.VaultSessionRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** VaultViewModel — estados do cofre no protótipo (criar/desbloquear/bloquear). */
class VaultViewModel(
    // Contexto do app p/ filesDir — setado pela Application (mesmo padrao da
    // factory de transferencias).
    private val filesDirProvider: () -> File? = { appContextRef?.filesDir },
) : ViewModel() {

    companion object {
        @Volatile
        var appContextRef: android.content.Context? = null
    }

    private fun attachSession(password: String): String? = runCatching {
        val dir = filesDirProvider() ?: error("filesDir indisponivel")
        val vaultDir = File(dir, "vault").apply { mkdirs() }
        val session = VaultSessionRegistry.current ?: VaultSession(vaultDir)
        val msg = session.unlockOrCreate(password)
        // Publica SO sessao desbloqueada (nenhuma corrida com o unlock).
        VaultSessionRegistry.current = session
        msg
    }.getOrElse { e -> _state.update { it.copy(busy = false, error = e.message) }; null }

    private fun detachSession() {
        VaultSessionRegistry.current?.lock()
        VaultSessionRegistry.current = null
    }

    enum class Status { NoVault, Locked, Unlocked }

    data class State(
        val status: Status = Status.Unlocked,
        val biometricEnabled: Boolean = true,
        val busy: Boolean = false,
        val error: String? = null,
        val successMessage: String? = null,
        val lastUnlockAt: Long? = System.currentTimeMillis(),
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    fun createVault(password: String, confirm: String) {
        val problem = validate(password, confirm)
        if (problem != null) {
            _state.update { it.copy(error = problem) }
            return
        }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            delay(400)
            val msg = withContext(Dispatchers.IO) { attachSession(password) }
            _state.update {
                if (msg == null) it.copy(busy = false)
                else it.copy(
                    status = Status.Unlocked,
                    busy = false,
                    successMessage = msg,
                    lastUnlockAt = System.currentTimeMillis(),
                )
            }
        }
    }

    fun unlock(password: String) {
        if (password.length < 4) {
            _state.update { it.copy(error = "Senha incorreta") }
            return
        }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            delay(300)
            val msg = withContext(Dispatchers.IO) { attachSession(password) }
            _state.update {
                if (msg == null) it.copy(busy = false)
                else it.copy(
                    status = Status.Unlocked,
                    busy = false,
                    lastUnlockAt = System.currentTimeMillis(),
                    successMessage = msg,
                )
            }
        }
    }

    fun lock() {
        detachSession()
        _state.update { it.copy(status = Status.Locked, successMessage = null) }
    }

    fun setBiometric(enabled: Boolean) {
        _state.update { it.copy(biometricEnabled = enabled) }
    }

    fun exportKey() {
        _state.update { it.copy(successMessage = "Chave exportada (televault-2026-12-03.tvkey1)") }
    }

    fun importKey() {
        _state.update { it.copy(successMessage = "Chave importada; desbloqueie para validar") }
    }

    fun removeVault() {
        detachSession()
        _state.value = State(status = Status.NoVault, biometricEnabled = false, lastUnlockAt = null)
    }

    fun changePassword(current: String, newPassword: String, confirm: String) {
        if (current.length < 4) {
            _state.update { it.copy(error = "Senha atual incorreta") }
            return
        }
        val problem = validate(newPassword, confirm)
        if (problem != null) {
            _state.update { it.copy(error = problem) }
            return
        }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            delay(900)
            _state.update { it.copy(busy = false, successMessage = "Senha alterada com sucesso") }
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(successMessage = null, error = null) }
    }

    fun validate(password: String, confirm: String): String? = when {
        password.length < 8 -> "A senha deve ter no mínimo 8 caracteres"
        password != confirm -> "As senhas não conferem"
        else -> null
    }
}

/**
 * Zona de risco (deltas §3): a remoção do cofre só é liberada com o texto
 * exato `REMOVER` — sem variação de caixa e sem espaço sobrando. Predicado
 * puro para a regra não vazar para dentro do composable.
 */
internal fun canConfirmVaultRemoval(text: String): Boolean = text == "REMOVER"
