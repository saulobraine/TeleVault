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
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(root.toString())
        if (!tmp.renameTo(file)) {
            file.writeText(tmp.readText())
            tmp.delete()
        }
    }
}
