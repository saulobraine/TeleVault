package com.televault.sync

/**
 * Estado observável de um ciclo de sincronização (Fase 3, itens 3.1/3.2).
 *
 * `Done` carrega as contagens REAIS do que foi gravado no índice (`added`) e do
 * que foi visto remotamente (`scanned`) — nunca o que foi apenas enfileirado.
 */
sealed interface SyncState {
    data object Idle : SyncState
    data class Running(val progress: Int) : SyncState
    data class Done(val added: Int, val scanned: Int) : SyncState
    data class Failed(val message: String) : SyncState
}

/** Resultado de um ciclo de sync. `failed` resume o estado em um booleano. */
data class SyncReport(
    val added: Int,
    val scanned: Int,
    val failed: Boolean = false,
    val error: String? = null,
) {
    companion object {
        fun ok(added: Int, scanned: Int): SyncReport = SyncReport(added, scanned)
        fun failure(message: String): SyncReport = SyncReport(0, 0, failed = true, error = message)
    }
}

/**
 * Mídia remota que ainda não está no índice local: a UI de "mídia faltante"
 * mostra estes itens reais (Fase 3.2).
 */
data class MissingMedia(
    val msgId: Long,
    val name: String,
    val chatTitle: String,
    val sizeBytes: Long,
)

/**
 * Controle de pausa/cancelamento cooperativo (Fase 3.2). O engine consulta
 * entre canais e blocos: pausar não perde progresso e cancelar encerra sem
 * gravar índice parcial.
 */
interface SyncControl {
    val paused: Boolean
    val cancelled: Boolean

    /** Suspende enquanto pausado; retorna assim que retomar (ou cancelar). */
    suspend fun awaitResume() {}
}

/** Controle nulo: ciclo roda até o fim (usado por workers e testes). */
object NoSyncControl : SyncControl {
    override val paused: Boolean get() = false
    override val cancelled: Boolean get() = false
}
