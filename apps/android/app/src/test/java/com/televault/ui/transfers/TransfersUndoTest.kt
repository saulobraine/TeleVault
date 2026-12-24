package com.televault.ui.transfers

import com.televault.ui.model.TransferDirection
import com.televault.ui.model.TransferItem
import com.televault.ui.model.TransferPhaseUi
import com.televault.ui.model.TransferStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 6 da matriz (deltas §6): swipe nos concluídos remove com snackbar
 * "Desfeito". A remoção precisa guardar um snapshot para o undo sobreviver
 * ao tempo do snackbar; consumir o undo sem ação descarta o snapshot.
 */
class TransfersUndoTest {

    private fun job(id: String, name: String, totalBytes: Long) =
        com.televault.transfers.TransferJob(
            id = id,
            name = name,
            direction = TransferDirection.Upload,
            totalBytes = totalBytes,
        )

    private fun completed(id: String) = TransferItem(
        id = id,
        name = "arquivo-$id.zip",
        direction = TransferDirection.Upload,
        status = TransferStatus.Completed,
        progress = 1f,
        totalBytes = 1_000,
        speedBytesPerSecond = 0,
        etaSeconds = 0,
        partsDone = 2,
        partsTotal = 2,
        startedAt = 0,
        error = null,
        phase = TransferPhaseUi.Completed,
    )

    @Test
    fun `remover guarda snapshot e undo restaura o item`() {
        val vm = TransfersViewModel()
        val target = completed("c1")
        vm.applyExternalProgressForTest(job(target.id, target.name, target.totalBytes))
        val before = vm.state.value.transfers
        assertTrue("item de teste deve entrar na fila", before.any { it.id == "c1" })
        val item = before.first { it.id == "c1" }
        vm.remove("c1")
        assertTrue(vm.state.value.transfers.none { it.id == "c1" })
        assertNotNull("snapshot do item removido deve existir", vm.state.value.removed)
        vm.undoRemove()
        assertTrue("undo deve restaurar o item removido", vm.state.value.transfers.any { it.id == item.id })
        assertNull("undo consome o snapshot", vm.state.value.removed)
    }

    @Test
    fun `consumir undo sem acao descarta o snapshot`() {
        val vm = TransfersViewModel()
        vm.applyExternalProgressForTest(job("c2", "outro.zip", 10))
        vm.remove("c2")
        assertNotNull(vm.state.value.removed)
        vm.consumeUndo()
        assertNull(vm.state.value.removed)
        vm.undoRemove()
        assertTrue("sem snapshot, undo é no-op", vm.state.value.transfers.none { it.id == "c2" })
    }

    @Test
    fun `linha de metricas usa -- quando nao esta ativo`() {
        val paused = completed("p1").copy(status = TransferStatus.Paused, progress = 0.32f)
        assertEquals("-- · -- · 32%", transferMetrics(paused))
    }

    @Test
    fun `linha de metricas ativa traz velocidade ETA e percentual`() {
        val active = completed("a1").copy(
            status = TransferStatus.Active,
            progress = 0.66f,
            speedBytesPerSecond = 2_400_000,
            etaSeconds = 192,
        )
        val metrics = transferMetrics(active)
        assertTrue("deve conter velocidade: $metrics", metrics.contains("MB/s"))
        assertTrue("deve conter ETA: $metrics", metrics.contains("min"))
        assertTrue("deve conter percentual: $metrics", metrics.endsWith("· 66%"))
    }

    @Test
    fun `A6 remover item ativo nao gera snapshot de undo`() {
        val vm = TransfersViewModel()
        vm.applyExternalProgressForTest(
            com.televault.transfers.TransferJob(
                id = "ativo",
                name = "grande.zip",
                direction = TransferDirection.Upload,
                totalBytes = 100,
                phase = com.televault.transfers.TransferPhase.Sending,
            ),
        )
        vm.remove("ativo")
        assertNull("item ativo removido não pode ser restaurado como zumbi", vm.state.value.removed)
    }

    @Test
    fun `A6 remover id inexistente nao apaga snapshot pendente`() {
        val vm = TransfersViewModel()
        vm.applyExternalProgressForTest(job("c9", "ok.zip", 1))
        vm.remove("c9")
        assertNotNull(vm.state.value.removed)
        vm.remove("nao-existe")
        assertNotNull("snapshot anterior permanece", vm.state.value.removed)
    }
}
