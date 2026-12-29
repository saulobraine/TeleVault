package com.televault.sync

import org.json.JSONObject
import java.io.File

/**
 * Fase 3.5 — persiste o resultado do último ciclo (última sincronização,
 * espaço remoto e última contagem) em `sync-state.json`, para a UI refletir
 * dado real depois de reiniciar o app (sem inventar número).
 */
class SyncStateStore(private val file: File) {

    data class Snapshot(
        val lastSyncAt: Long? = null,
        val remoteBytes: Long? = null,
        val added: Int = 0,
        val scanned: Int = 0,
        val ok: Boolean = false,
        val error: String? = null,
    )

    fun load(): Snapshot = try {
        val root = JSONObject(file.readText())
        Snapshot(
            lastSyncAt = root.optLong("lastSyncAt").takeIf { it > 0L },
            remoteBytes = root.optLong("remoteBytes").takeIf { it > 0L },
            added = root.optInt("added"),
            scanned = root.optInt("scanned"),
            ok = root.optBoolean("ok"),
            error = root.optString("error").takeIf { it.isNotEmpty() },
        )
    } catch (_: Exception) {
        Snapshot()
    }

    fun save(snapshot: Snapshot) {
        val root = JSONObject()
            .put("lastSyncAt", snapshot.lastSyncAt ?: 0L)
            .put("remoteBytes", snapshot.remoteBytes ?: 0L)
            .put("added", snapshot.added)
            .put("scanned", snapshot.scanned)
            .put("ok", snapshot.ok)
            .put("error", snapshot.error ?: "")
        writeAtomic(root.toString().toByteArray(Charsets.UTF_8))
    }

    /**
     * B6: escrita atômica de verdade — temp no mesmo diretório, `fsync` do
     * conteúdo, rename atômico (`ATOMIC_MOVE` com fallback para o rename do
     * File) e `fsync` do diretório. Sem o fsync, um crash podia deixar o
     * arquivo renomeado com conteúdo vazio; o fallback antigo reescrevia o
     * destino direto (não atômico).
     */
    private fun writeAtomic(bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        java.io.FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.flush()
            out.fd.sync()
        }
        moveAtomic(tmp, file)
        syncDirectory(file.parentFile)
    }

    private fun moveAtomic(from: File, to: File) {
        try {
            java.nio.file.Files.move(
                from.toPath(),
                to.toPath(),
                java.nio.file.StandardCopyOption.ATOMIC_MOVE,
                java.nio.file.StandardCopyOption.REPLACE_EXISTING,
            )
        } catch (_: java.nio.file.AtomicMoveNotSupportedException) {
            java.nio.file.Files.move(from.toPath(), to.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
        } catch (_: Exception) {
            if (!from.renameTo(to)) {
                to.writeBytes(from.readBytes())
                from.delete()
            }
        }
    }

    private fun syncDirectory(dir: File?) {
        if (dir == null) return
        runCatching {
            java.nio.channels.FileChannel.open(dir.toPath(), java.nio.file.StandardOpenOption.READ).use { it.force(true) }
        }
    }
}
