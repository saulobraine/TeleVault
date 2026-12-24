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
class VaultSession(filesDir: File) {
    val index = IndexStore(File(filesDir, "indice.json"))
    private val engine = VaultEngine(FileBlobStore(File(filesDir, "parts")), index)
    private var masterKey: ByteArray? = null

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

    /**
     * A3 (review): bloqueia a sessão ativa (zera a chave mestra em memória) e
     * limpa o registro. Usado no "Bloquear cofre" e no logout do Telegram —
     * depois de sair da conta o próximo usuário não pode herdar o cofre aberto.
     */
    fun lockAndClear() {
        current?.lock()
        current = null
    }
}
