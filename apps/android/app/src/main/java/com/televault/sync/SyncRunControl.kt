package com.televault.sync

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first

/**
 * Fase 3.2 — controle de pausa/retomada/cancelamento do ciclo de sync.
 *
 * O engine consulta [awaitResume] entre canais: pausar suspende o ciclo sem
 * perder o progresso (o estado é preservado) e cancelar encerra no próximo
 * ponto de checagem — o engine faz rollback do índice, nada parcial fica.
 */
class SyncRunControl : SyncControl {

    private val gate = MutableStateFlow(true) // true = pode seguir
    private var cancelledFlag = false

    override val paused: Boolean get() = !gate.value && !cancelledFlag
    override val cancelled: Boolean get() = cancelledFlag

    fun pause() {
        if (!cancelledFlag) gate.value = false
    }

    fun resume() {
        if (!cancelledFlag) gate.value = true
    }

    fun cancel() {
        cancelledFlag = true
        gate.value = true // solta o awaitResume para o engine ver cancelled
    }

    override suspend fun awaitResume() {
        if (cancelledFlag) return
        gate.first { it }
    }
}
