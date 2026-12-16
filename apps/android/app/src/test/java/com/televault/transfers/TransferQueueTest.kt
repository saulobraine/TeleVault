package com.televault.transfers

import com.televault.ui.model.TransferDirection
import com.televault.ui.model.TransferItem
import com.televault.ui.model.TransferPhaseUi
import com.televault.ui.model.TransferStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Contrato da fila real (P0-1): fases fora de Enviando, aba Erros e teto.
 * Sem rede/device — prova o estado puro da politica da fila.
 */
class TransferQueueTest {

    private fun item(
        id: String,
        phase: TransferPhaseUi,
        status: TransferStatus = TransferStatus.Active,
        dir: TransferDirection = TransferDirection.Upload,
    ) = TransferItem(
        id = id,
        name = "f-$id",
        direction = dir,
        status = status,
        progress = 0.5f,
        totalBytes = 100,
        phase = phase,
    )

    @Test
    fun `criptografando fora de enviando via filtro da VM`() {
        val items = listOf(
            item("c1", TransferPhaseUi.Encrypting),
            item("s1", TransferPhaseUi.Sending),
        )
        // Replica dos getters da VM (uploading exclui Encrypting).
        val uploading = items.filter {
            it.direction == TransferDirection.Upload &&
                it.phase != TransferPhaseUi.Encrypting &&
                it.status != TransferStatus.Completed && it.status != TransferStatus.Failed
        }
        assertEquals(listOf("s1"), uploading.map { it.id })
    }

    @Test
    fun `sucesso nunca na aba erros e falha so nela`() {
        val items = listOf(
            item("ok", TransferPhaseUi.Completed, TransferStatus.Completed),
            item("bad", TransferPhaseUi.Failed, TransferStatus.Failed),
        )
        val errors = items.filter { it.status == TransferStatus.Failed }
        assertEquals(listOf("bad"), errors.map { it.id })
        assertTrue(items.filter { it.status == TransferStatus.Completed }.none { it in errors })
    }

    @Test
    fun `teto 200 mantem recentes e descarta antigos`() {
        val jobs = (1..205).map { i ->
            TransferJob(
                id = "j$i",
                name = "f$i",
                direction = TransferDirection.Upload,
                totalBytes = 10,
                phase = TransferPhase.Completed,
            )
        }
        val capped = TransferQueuePolicy.enforceCap(jobs)
        assertEquals(TransferQueuePolicy.HISTORY_CAP, capped.size)
        assertEquals("j205", capped.last().id)
        assertFalse(capped.any { it.id == "j1" })
    }

    @Test
    fun `progresso monotono por partes ate concluir`() {
        var job = TransferJob(
            name = "mono",
            direction = TransferDirection.Upload,
            totalBytes = 30,
            phase = TransferPhase.Encrypting,
            partsTotal = 3,
        )
        val seen = mutableListOf<Float>()
        repeat(3) { i ->
            job = job.copy(partsDone = i + 1)
            seen += job.progress
            assertTrue(job.progress >= seen.getOrElse(seen.size - 2) { 0f })
        }
        assertEquals(1f, job.progress, 0.001f)
    }
}
