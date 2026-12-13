package com.televault.transfers

import com.televault.ui.model.TransferDirection
import java.io.File
import java.util.UUID

/**
 * Fila real de transferências da sessão (P0-1).
 *
 * Fases por item: Queued -> Encrypting (criptografando, FORA de Enviando)
 * -> Sending (enviando) -> Completed | Failed | Cancelled; Paused congela
 * a fase atual. Progresso monotono por partes (done/total) dentro da fase.
 *
 * Teto nomeado (heranca freeze): historico terminal (Completed+Failed+
 * Cancelled) limitado a [HISTORY_CAP] itens por reconciliacao por chave
 * estavel — sem rebuild cego por tick: cada update toca so o item.
 * Nada de checkpoint entre sessoes (fora do escopo nomeado).
 */
enum class TransferPhase { Queued, Encrypting, Sending, Paused, Completed, Failed, Cancelled }

data class TransferJob(
    val id: String = UUID.randomUUID().toString(),
    val name: String,
    val direction: TransferDirection,
    val source: File? = null,
    val totalBytes: Long,
    val msgId: Long? = null,
    val phase: TransferPhase = TransferPhase.Queued,
    val partsDone: Int = 0,
    val partsTotal: Int = 1,
    val error: String? = null,
    val startedAt: Long = System.currentTimeMillis(),
) {
    val progress: Float
        get() = if (partsTotal <= 0) 0f else (partsDone.toFloat() / partsTotal).coerceIn(0f, 1f)
    val isTerminal: Boolean
        get() = phase == TransferPhase.Completed || phase == TransferPhase.Failed || phase == TransferPhase.Cancelled
    val isActive: Boolean
        get() = phase == TransferPhase.Encrypting || phase == TransferPhase.Sending
    val failed: Boolean get() = phase == TransferPhase.Failed
}

object TransferQueuePolicy {
    /** Teto do historico terminal; alem disso o mais antigo sai (FIFO). */
    const val HISTORY_CAP = 200

    /** Aplica [next] por chave estavel e impõe o teto ao historico terminal. */
    fun reconcile(current: List<TransferJob>, next: TransferJob): List<TransferJob> {
        val replaced = current.map { if (it.id == next.id) next else it }
        val base = if (replaced.any { it.id == next.id }) replaced else current + next
        return enforceCap(base)
    }

    fun enforceCap(jobs: List<TransferJob>): List<TransferJob> {
        val terminal = jobs.filter { it.isTerminal }
        if (terminal.size <= HISTORY_CAP) return jobs
        val dropIds = terminal.take(terminal.size - HISTORY_CAP).map { it.id }.toSet()
        if (dropIds.isEmpty()) return jobs
        return jobs.filterNot { it.id in dropIds }
    }

    /** Mesmo teto sobre a lista de UI (TransferItem): Completed+Failed+Cancelled. */
    fun enforceCapItems(
        items: List<com.televault.ui.model.TransferItem>,
    ): List<com.televault.ui.model.TransferItem> {
        val terminal = items.filter {
            it.status == com.televault.ui.model.TransferStatus.Completed ||
                it.status == com.televault.ui.model.TransferStatus.Failed ||
                it.status == com.televault.ui.model.TransferStatus.Cancelled
        }
        if (terminal.size <= HISTORY_CAP) return items
        val dropIds = terminal.take(terminal.size - HISTORY_CAP).map { it.id }.toSet()
        return items.filterNot { it.id in dropIds }
    }
}
