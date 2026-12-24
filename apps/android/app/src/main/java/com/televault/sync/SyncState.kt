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

/**
 * Resultado de um ciclo de sync.
 *
 * - `failed` resume o estado em um booleano;
 * - `noSession` = modo demo (sem porta): nada foi para a rede e não é erro;
 * - `truncated` = o backend parou no teto de páginas (M2) — a UI avisa.
 */
data class SyncReport(
    val added: Int,
    val scanned: Int,
    val failed: Boolean = false,
    val error: String? = null,
    val noSession: Boolean = false,
    val truncated: Boolean = false,
) {
    companion object {
        fun ok(added: Int, scanned: Int, truncated: Boolean = false): SyncReport =
            SyncReport(added, scanned, truncated = truncated)

        fun failure(message: String): SyncReport = SyncReport(0, 0, failed = true, error = message)

        fun demo(): SyncReport = SyncReport(0, 0, noSession = true)
    }
}

/**
 * Mídia remota que ainda não está no índice local (UI de "mídia faltante").
 * A1: o `chat` viaja junto — (chatId, msgId) é a identidade real da mídia.
 */
data class MissingMedia(
    val msgId: Long,
    val name: String,
    val chatTitle: String,
    val sizeBytes: Long,
    val chatType: String = "channel",
    val chatId: String? = null,
) {
    fun chat(): com.televault.telegram.ChatRef =
        com.televault.telegram.ChatRef(type = chatType, id = chatId)
}

/**
 * Controle de pausa/cancelamento cooperativo (Fase 3.2). O engine consulta
 * entre canais: pausar não perde progresso e cancelar encerra sem gravar
 * índice parcial.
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
