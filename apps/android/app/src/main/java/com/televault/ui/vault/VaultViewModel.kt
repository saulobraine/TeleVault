package com.televault.ui.vault

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** VaultViewModel — estados do cofre no protótipo (criar/desbloquear/bloquear). */
class VaultViewModel : ViewModel() {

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
            delay(1_200)
            _state.update {
                it.copy(
                    status = Status.Unlocked,
                    busy = false,
                    successMessage = "Cofre criado com sucesso",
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
            delay(900)
            _state.update {
                it.copy(
                    status = Status.Unlocked,
                    busy = false,
                    lastUnlockAt = System.currentTimeMillis(),
                    successMessage = "Cofre desbloqueado",
                )
            }
        }
    }

    fun lock() {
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
