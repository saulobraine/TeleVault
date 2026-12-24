package com.televault.vault

import com.televault.crypto.VaultCrypto
import com.televault.index.IndexStore
import org.json.JSONObject
import java.io.File

/**
 * Sessão do cofre no device: índice persistido em `filesDir/indice.json` e
 * parts cifradas em `filesDir/parts`. Reúne criar/unlock, escrever, listar e
 * ler — o transporte Telegram entra como outro [BlobStore]. A master key vive
 * só em memória (zero-knowledge): bloqueia quando o processo morre.
 */
class VaultSession(private val filesDir: File) {
    val index = IndexStore(File(filesDir, "indice.json"))
    private val engine = VaultEngine(FileBlobStore(File(filesDir, "parts")), index)
    private var masterKey: ByteArray? = null

    /** Fase 2.5: último toque do usuário (auto-lock por inatividade). */
    @Volatile
    var lastActivityAt: Long = System.currentTimeMillis()
        private set

    fun touch(now: Long = System.currentTimeMillis()) {
        lastActivityAt = now
    }

    companion object {
        const val REMEMBER_ALIAS = "televault_master_key"
    }

    val isUnlocked get() = masterKey != null

    /** Chave da sessao desbloqueada p/ VMs de transferencia (so memoria;
     *  copia defensiva, nunca disco/log; null quando bloqueada). */
    fun masterKeyForTransfer(): ByteArray? = masterKey?.copyOf()

    init { index.load() }

    fun unlockOrCreate(password: String): String {
        index.load()
        val vault = index.meta.optJSONObject("vault")
        return if (vault == null) {
            val created = Vault.create(password)
            index.meta.put("vault", created.vaultMeta)
            index.saveNow()
            masterKey = created.masterKey
            "Cofre criado e desbloqueado"
        } else {
            masterKey = Vault.unlock(password, vault)
            "Cofre desbloqueado"
        }
    }

    fun lock() {
        masterKey?.fill(0)
        masterKey = null
        // N2: o próximo unlock cria outro IndexStore — solta o Mutex do antigo.
        com.televault.sync.SyncLocks.release(index)
    }

    // ------------------------------------------------------- Fase 2 (vault real)

    /**
     * Fase 2.3 — troca de senha real (rekey), espelhando `vault-manager.ts`:
     * confere a senha atual contra o keyCheck, deriva a nova chave com salt
     * novo, re-embrulha TODAS as fileKeys (unwrap old → wrap new), grava o
     * novo `vaultMeta` e só então troca a chave em memória. Falha em qualquer
     * passo → rollback (masterKey antiga preservada, índice intacto).
     */
    fun changePassword(currentPassword: String, newPassword: String) {
        val oldKey = masterKey ?: throw IllegalStateException("Cofre bloqueado — desbloqueie antes de trocar a senha")
        require(currentPassword.isNotEmpty()) { "Informe a senha mestra atual" }
        require(newPassword.isNotEmpty()) { "Informe a nova senha mestra" }
        val meta = index.meta.optJSONObject("vault") ?: throw IllegalStateException("Cofre ainda não configurado")
        val derivedOld = try {
            Vault.unlock(currentPassword, meta)
        } catch (_: IllegalArgumentException) {
            throw IllegalArgumentException("Senha mestra atual incorreta")
        }
        val sameKey = derivedOld.contentEquals(oldKey)
        derivedOld.fill(0)
        if (!sameKey) throw IllegalArgumentException("Senha mestra atual incorreta")
        val newSalt = VaultCrypto.randomBytes(com.televault.crypto.CryptoConstants.SALT_SIZE)
        val params = meta.optJSONObject("scryptParams") ?: JSONObject()
            .put("N", com.televault.crypto.CryptoConstants.DEFAULT_SCRYPT_N)
            .put("r", com.televault.crypto.CryptoConstants.DEFAULT_SCRYPT_R)
            .put("p", com.televault.crypto.CryptoConstants.DEFAULT_SCRYPT_P)
        val newKey = VaultCrypto.deriveMasterKey(
            newPassword,
            newSalt,
            params.optInt("N"),
            params.optInt("r"),
            params.optInt("p"),
        )
        val snapshot = JSONObject(index.toJson().toString())
        try {
            rewrapFileKeys(oldKey, newKey)
            index.meta.put(
                "vault",
                JSONObject()
                    .put("v", 1)
                    .put("salt", VaultCrypto.b64(newSalt))
                    .put("scryptParams", JSONObject().put("N", params.optInt("N")).put("r", params.optInt("r")).put("p", params.optInt("p")))
                    .put("keyCheck", Vault.envelopeToJson(VaultCrypto.createKeyCheck(newKey)))
                    .put("updatedAt", System.currentTimeMillis()),
            )
            index.changed()
            oldKey.fill(0)
            masterKey = newKey
        } catch (error: Exception) {
            newKey.fill(0)
            index.fromJson(snapshot)
            index.saveNow()
            throw error
        }
    }

    private fun rewrapFileKeys(oldKey: ByteArray, newKey: ByteArray) {
        for (node in index.nodes.values) {
            if (node.optString("type") != "file") continue
            val wrapped = node.optJSONObject("wrappedKey") ?: continue
            val fileId = node.optString("fileId").ifEmpty { node.optString("path") }
            val fileKey = VaultCrypto.unwrapFileKey(oldKey, Vault.envelopeFromJson(wrapped), fileId)
            node.put("wrappedKey", Vault.envelopeToJson(VaultCrypto.wrapFileKey(newKey, fileKey, fileId)))
            fileKey.fill(0)
        }
    }

    /**
     * Fase 2.2 — exporta a chave mestra no formato TVKEY1 (plain ou cifrado
     * por senha de transporte), compatível com o desktop.
     */
    fun exportKeyPayload(exportPassword: String? = null): String {
        val key = masterKey ?: throw IllegalStateException("Cofre bloqueado — desbloqueie para exportar a chave")
        return com.televault.crypto.VaultKeyExporter.exportPayload(key, index.meta.optJSONObject("vault"), exportPassword)
    }

    /**
     * Fase 2.2 — importa um arquivo TVKEY1: valida formato/keyCheck e adota o
     * `vault` importado no índice, deixando a sessão desbloqueada com a chave
     * do arquivo. Arquivo inválido não altera nada (lança antes de gravar).
     */
    fun importKeyPayload(raw: String, exportPassword: String? = null): String {
        if (index.stats().files > 0) {
            throw IllegalStateException("Cofre local não está vazio — remova o cofre antes de importar outra chave")
        }
        val imported = com.televault.crypto.VaultKeyExporter.importPayload(raw, exportPassword)
        val vault = imported.vault
        masterKey?.fill(0)
        masterKey = imported.masterKey
        vault?.let { index.meta.put("vault", it) }
        index.changed()
        return "Chave importada e cofre desbloqueado"
    }

    /**
     * Fase 2.6 — remove o cofre local: apaga índice + partes e zera a chave em
     * memória. Nada remoto é tocado (o backup no Telegram só muda no próximo
     * sync, com o cofre novo).
     */
    /**
     * Fase 2.5/2.7: desbloqueia usando a chave "lembrada" no Android Keystore
     * (atalho biométrico). Valida contra o keyCheck do cofre antes de adotar —
     * chave lembrada de outro cofre é rejeitada.
     */
    fun adoptRememberedKey(key: ByteArray): Boolean {
        val meta = index.meta.optJSONObject("vault") ?: return false
        val keyCheck = meta.optJSONObject("keyCheck") ?: return false
        if (!VaultCrypto.verifyMasterKey(key, Vault.envelopeFromJson(keyCheck))) return false
        masterKey?.fill(0)
        masterKey = key.copyOf()
        touch()
        return true
    }

    /** Guarda a chave mestra no cofre de segredos (Keystore) p/ atalho biométrico. */
    fun rememberMasterKey(store: com.televault.vault.SecretStore, alias: String = REMEMBER_ALIAS) {
        val key = masterKey ?: throw IllegalStateException("Cofre bloqueado")
        store.save(alias, key)
    }

    fun forgetRememberedKey(store: com.televault.vault.SecretStore, alias: String = REMEMBER_ALIAS) {
        store.clear(alias)
    }

    fun removeLocalVault(): String {
        lock()
        val indexFile = File(filesDir, "indice.json")
        val partsDir = File(filesDir, "parts")
        indexFile.delete()
        partsDir.deleteRecursively()
        index.load()
        return "Cofre removido deste aparelho"
    }

    fun listRootFiles(): List<Pair<String, Long>> = children("/")
        .filter { it.optString("type") == "file" }
        .map { it.getString("path") to it.optLong("size") }
        .sortedBy { it.first }

    fun children(path: String): List<JSONObject> {
        index.load()
        return index.list(path)
    }

    fun node(path: String): JSONObject? {
        index.load()
        return index.get(path)
    }

    fun addTestFile(): String {
        val key = masterKey ?: throw IllegalStateException("Cofre bloqueado")
        val size = 2 * 1024 * 1024 + 123
        val path = "/arquivo-${System.currentTimeMillis()}.bin"
        engine.writeFile(path, VaultCrypto.randomBytes(size), key)
        return "Gravado $path ($size bytes)"
    }

    fun readFile(path: String): ByteArray {
        val key = masterKey ?: throw IllegalStateException("Cofre bloqueado")
        return engine.readFile(path, key)
    }
}

/** Sessão ativa compartilhada entre a Activity e o DocumentsProvider (mesmo processo). */
object VaultSessionRegistry {
    @Volatile
    var current: VaultSession? = null

    /** Fase 2.5: observável para a UI refletir o lock global do auto-lock. */
    val unlocked = kotlinx.coroutines.flow.MutableStateFlow(false)

    private val lockListeners = java.util.concurrent.CopyOnWriteArrayList<() -> Unit>()

    /** Registra um callback síncrono disparado quando o cofre é bloqueado. */
    fun addLockListener(listener: () -> Unit) {
        lockListeners.add(listener)
    }

    fun removeLockListener(listener: () -> Unit) {
        lockListeners.remove(listener)
    }

    /** Publica a sessão desbloqueada (única forma de registrar current). */
    fun publish(session: VaultSession) {
        current = session
        unlocked.value = session.isUnlocked
    }

    /**
     * A3 (review): bloqueia a sessão ativa (zera a chave mestra em memória) e
     * limpa o registro. Usado no "Bloquear cofre", no auto-lock (Fase 2.5) e
     * no logout do Telegram — depois de sair da conta o próximo usuário não
     * pode herdar o cofre aberto.
     */
    fun lockAndClear() {
        current?.lock()
        current = null
        unlocked.value = false
        lockListeners.forEach { runCatching { it() } }
    }
}
