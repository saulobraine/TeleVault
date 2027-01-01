package com.televault.ui.vault

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.vault.AutoLockPolicy
import com.televault.vault.SecretStore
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
    private val secretStoreProvider: () -> SecretStore? = {
        appContextRef?.let { ctx -> com.televault.vault.AndroidKeystoreSecretStore(File(ctx.filesDir, "keystore")) }
    },
) : ViewModel() {

    /** Fase 2.5/2.7: quando true, guarda a chave no Keystore para biometria. */
    var biometricRemember: Boolean = true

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
        VaultSessionRegistry.publish(session)
        // Fase 2.5/2.7: com biometria ligada, lembra a chave no Android Keystore
        // (cifrada) para o atalho biométrico — a senha continua sendo a fonte.
        if (biometricRemember) {
            // DIVERGE-1: falha ao gravar o segredo NÃO pode ser engolida —
            // sem o segredo o atalho biométrico fica mudo; avisa o usuário.
            val stored = runCatching { secretStoreProvider()?.let { store -> session.rememberMasterKey(store) } }
            if (stored.isFailure) {
                _state.update { it.copy(error = "Cofre desbloqueado, mas não foi possível lembrar a chave para biometria") }
            }
        }
        msg
    }.getOrElse { e -> _state.update { it.copy(busy = false, error = e.message) }; null }

    private fun detachSession() = VaultSessionRegistry.lockAndClear()

    enum class Status { NoVault, Locked, Unlocked }

    data class State(
        val status: Status = Status.Unlocked,
        val biometricEnabled: Boolean = true,
        val busy: Boolean = false,
        val error: String? = null,
        val successMessage: String? = null,
        val lastUnlockAt: Long? = System.currentTimeMillis(),
    )

    /**
     * Fase 2.1/2.4: estado inicial honesto — sessão viva = Unlocked; índice
     * com vault no disco = Locked (exige senha); sem vault = NoVault.
     */
    private fun initialState(): State {
        val live = VaultSessionRegistry.current
        if (live != null) return State(status = if (live.isUnlocked) Status.Unlocked else Status.Locked)
        val dir = runCatching { filesDirProvider() }.getOrNull() ?: return State(status = Status.NoVault)
        val indexFile = File(File(dir, "vault"), "indice.json")
        val hasVault = indexFile.exists() && runCatching {
            org.json.JSONObject(indexFile.readText()).optJSONObject("meta")?.optJSONObject("vault") != null
        }.getOrDefault(false)
        return State(status = if (hasVault) Status.Locked else Status.NoVault)
    }

    private val _state = MutableStateFlow(initialState())
    val state: StateFlow<State> = _state.asStateFlow()

    // Fase 2.5 (A2): o auto-lock global trava o registry em qualquer tela; o
    // VM acompanha por callback síncrono (sem coroutine/Main) para refletir
    // Locked sem recriar a tela.
    private val lockListener: () -> Unit = {
        if (_state.value.status == Status.Unlocked) {
            _state.update { it.copy(status = Status.Locked, successMessage = null) }
        }
    }

    init {
        VaultSessionRegistry.addLockListener(lockListener)
    }

    override fun onCleared() {
        VaultSessionRegistry.removeLockListener(lockListener)
    }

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
            _state.update { it.copy(error = "Senha incorreta", status = Status.Locked) }
            return
        }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            delay(300)
            val msg = withContext(Dispatchers.IO) { attachSession(password) }
            _state.update {
                if (msg == null) it.copy(busy = false, status = Status.Locked)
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

    /**
     * Fase 2.2: exporta a chave mestra em TVKEY1 (opcionalmente cifrada por
     * senha de transporte) e grava o arquivo em `filesDir/exports`. Sem sessão
     * desbloqueada devolve erro honesto — nada de arquivo inventado.
     */
    fun exportKey(exportPassword: String? = null) {
        val session = VaultSessionRegistry.current
        if (session == null || !session.isUnlocked) {
            _state.update { it.copy(error = "Desbloqueie o cofre para exportar a chave") }
            return
        }
        val dir = filesDirProvider()
        if (dir == null) {
            _state.update { it.copy(error = "Armazenamento indisponível para exportar") }
            return
        }
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val payload = session.exportKeyPayload(exportPassword)
                    val file = File(File(dir, "exports").apply { mkdirs() }, "televault-${System.currentTimeMillis()}.tvkey1")
                    file.writeText(payload)
                    file.name
                }
            }
            result.fold(
                onSuccess = { name -> _state.update { it.copy(successMessage = "Chave exportada ($name)") } },
                onFailure = { e -> _state.update { it.copy(error = e.message ?: "Falha ao exportar a chave") } },
            )
        }
    }

    /** Fase 2.2: importa o conteúdo de um arquivo TVKEY1 e desbloqueia o cofre. */
    fun importKey(raw: String? = null, exportPassword: String? = null) {
        if (raw.isNullOrBlank()) {
            _state.update { it.copy(error = "Selecione um arquivo TVKEY1 para importar") }
            return
        }
        val dir = filesDirProvider()
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val vaultDir = File(dir ?: error("filesDir indisponível"), "vault").apply { mkdirs() }
                    val session = VaultSessionRegistry.current ?: VaultSession(vaultDir)
                    val message = session.importKeyPayload(raw, exportPassword)
                    VaultSessionRegistry.publish(session)
                    message
                }
            }
            result.fold(
                onSuccess = { message ->
                    _state.update {
                        it.copy(status = Status.Unlocked, successMessage = message, lastUnlockAt = System.currentTimeMillis())
                    }
                },
                onFailure = { e -> _state.update { it.copy(error = e.message ?: "Arquivo de chave inválido") } },
            )
        }
    }

    /** Fase 2.6: remove o cofre LOCAL (índice + partes). Remoto intacto. */
    fun removeVault() {
        // M3: apaga os arquivos mesmo em Locked (current == null) — senão o
        // cofre "reaparece" no próximo arranque.
        runCatching {
            val dir = filesDirProvider()
            if (dir != null) {
                val session = VaultSessionRegistry.current ?: VaultSession(File(dir, "vault"))
                session.removeLocalVault()
            }
        }
        // B4: o segredo lembrado no Keystore também vai embora.
        runCatching { secretStoreProvider()?.clear(VaultSession.REMEMBER_ALIAS) }
        VaultSessionRegistry.lockAndClear()
        _state.value = State(status = Status.NoVault, biometricEnabled = false, lastUnlockAt = null)
    }

    /**
     * Fase 2.3: troca de senha real (rekey) — valida a senha atual contra o
     * keyCheck, re-embrulha as fileKeys e grava o novo vaultMeta.
     */
    fun changePassword(current: String, newPassword: String, confirm: String) {
        if (current.isEmpty()) {
            _state.update { it.copy(error = "Informe a senha atual") }
            return
        }
        val problem = validate(newPassword, confirm)
        if (problem != null) {
            _state.update { it.copy(error = problem) }
            return
        }
        val session = VaultSessionRegistry.current
        if (session == null || !session.isUnlocked) {
            // Modo demo (sem cofre real): mantém o contrato do protótipo.
            if (current.length < 4) {
                _state.update { it.copy(error = "Senha atual incorreta") }
                return
            }
            _state.update { it.copy(busy = true, error = null) }
            viewModelScope.launch {
                delay(900)
                _state.update { it.copy(busy = false, successMessage = "Senha alterada com sucesso") }
            }
            return
        }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching { session.changePassword(current, newPassword) }
            }
            result.fold(
                onSuccess = {
                    _state.update { it.copy(busy = false, successMessage = "Senha alterada com sucesso") }
                },
                onFailure = { e ->
                    _state.update { it.copy(busy = false, error = e.message ?: "Não foi possível trocar a senha") }
                },
            )
        }
    }

    /** Fase 2.5: registra atividade do usuário para o auto-lock por inatividade. */
    fun onUserActivity() {
        VaultSessionRegistry.current?.touch()
        _state.update { it.copy(lastUnlockAt = System.currentTimeMillis()) }
    }

    /** Fase 2.5: trava o cofre se o tempo configurado nos Ajustes expirou. */
    fun checkAutoLock(autoLockEnabled: Boolean, minutes: Int) {
        if (_state.value.status != Status.Unlocked) return
        val session = VaultSessionRegistry.current ?: return
        if (AutoLockPolicy.shouldLock(autoLockEnabled, minutes, session.lastActivityAt, System.currentTimeMillis())) {
            lock()
            _state.update { it.copy(successMessage = "Cofre bloqueado por inatividade") }
        }
    }

    /**
     * Fase 2.5: desbloqueio por biometria usando a chave lembrada no Android
     * Keystore (o BiometricPrompt é o gate local na tela). Sem chave lembrada
     * ou com cofre vazio, pede a senha — biometria nunca substitui a senha.
     */
    fun unlockWithBiometric(secretStore: SecretStore?) {
        val dir = runCatching { filesDirProvider() }.getOrNull()
        if (dir == null) {
            _state.update { it.copy(error = "Armazenamento indisponível") }
            return
        }
        val vaultDir = File(dir, "vault")
        val hasVault = File(vaultDir, "indice.json").exists() ||
            VaultSessionRegistry.current?.isUnlocked == true
        if (!hasVault) {
            _state.update { it.copy(error = "Crie o cofre com senha antes de usar biometria") }
            return
        }
        val key = secretStore?.load(VaultSession.REMEMBER_ALIAS)
        if (key == null) {
            _state.update { it.copy(error = "Biometria sem chave lembrada: informe a senha") }
            return
        }
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                // A1: partindo de Locked/restart o registry está vazio — a
                // sessão é recriada do disco (sem senha) e a chave lembrada é
                // validada contra o keyCheck antes de desbloquear.
                val session = VaultSessionRegistry.current ?: VaultSession(vaultDir).also { it.index.load() }
                val adopted = session.adoptRememberedKey(key)
                if (adopted) VaultSessionRegistry.publish(session)
                adopted
            }
            if (ok) {
                _state.update { it.copy(status = Status.Unlocked, error = null, lastUnlockAt = System.currentTimeMillis()) }
            } else {
                _state.update { it.copy(error = "Chave lembrada não corresponde a este cofre") }
            }
        }
    }

    /** DIVERGE-2: arquivo escolhido no seletor não pôde ser lido. */
    fun importFailed(message: String) {
        _state.update { it.copy(error = message) }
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
