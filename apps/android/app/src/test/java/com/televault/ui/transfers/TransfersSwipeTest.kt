package com.televault.ui.transfers

import com.televault.ui.model.TransferStatus
import org.junit.Assert.assertEquals
import org.junit.Test

class TransfersSwipeTest {

    @Test
    fun `swipe em ativo ou pausado pausa ou retoma`() {
        assertEquals(TransferSwipeAction.PauseOrResume, transferSwipeAction(TransferStatus.Active))
        assertEquals(TransferSwipeAction.PauseOrResume, transferSwipeAction(TransferStatus.Paused))
    }

    @Test
    fun `swipe em falho tenta novamente`() {
        assertEquals(TransferSwipeAction.Retry, transferSwipeAction(TransferStatus.Failed))
    }

    @Test
    fun `swipe em concluido fila ou cancelado remove`() {
        assertEquals(TransferSwipeAction.Remove, transferSwipeAction(TransferStatus.Completed))
        assertEquals(TransferSwipeAction.Remove, transferSwipeAction(TransferStatus.Queued))
        assertEquals(TransferSwipeAction.Remove, transferSwipeAction(TransferStatus.Cancelled))
    }
}
