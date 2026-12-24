package com.televault.sync

import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Fase 3.2: pausa/retomada/cancelamento cooperativos do ciclo de sync. */
class SyncRunControlTest {

    @Test
    fun `pausar suspende awaitResume e retomar libera`() = runTest {
        val control = SyncRunControl()
        assertFalse(control.paused)

        control.pause()
        assertTrue("pausado", control.paused)
        val waiting = async { control.awaitResume() }
        runCurrent()
        assertFalse("ainda suspenso enquanto pausado", waiting.isCompleted)

        control.resume()
        runCurrent()
        assertTrue("retomar libera o ciclo", waiting.isCompleted)
        assertFalse(control.paused)
    }

    @Test
    fun `cancelar marca cancelled e solta o ciclo pausado`() = runTest {
        val control = SyncRunControl()
        control.pause()
        val waiting = async { control.awaitResume() }
        runCurrent()

        control.cancel()
        runCurrent()

        assertTrue("cancelled propagado", control.cancelled)
        assertFalse("cancelar não deixa pendurado", control.paused)
        assertTrue("awaitResume retorna para o engine ver cancelled", waiting.isCompleted)
    }
}
