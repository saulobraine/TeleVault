package com.televault.vault

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Fase 2.5: auto-lock por inatividade — regra pura sobre o tempo dos Ajustes. */
class AutoLockPolicyTest {

    private val now = 1_700_000_000_000L

    @Test
    fun `trava quando o tempo configurado passou desde o ultimo toque`() {
        val fiveMinutes = 5 * 60_000L
        assertTrue(AutoLockPolicy.shouldLock(true, 5, now - fiveMinutes, now))
        assertTrue(AutoLockPolicy.shouldLock(true, 1, now - 90_000L, now))
    }

    @Test
    fun `nao trava antes do tempo nem com auto-lock desligado`() {
        assertFalse(AutoLockPolicy.shouldLock(true, 5, now - 60_000L, now))
        assertFalse(AutoLockPolicy.shouldLock(false, 5, now - 10 * 60_000L, now))
        assertFalse(AutoLockPolicy.shouldLock(true, 0, now - 10 * 60_000L, now))
    }
}
