package com.televault.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 9 da matriz (deltas §9): dropdowns de intervalo e bloqueio
 * automático usam rótulo legível ("1 hora", "5 min") e opções fixas
 * da spec — nada de slider para valor discreto.
 */
class SettingsLabelsTest {

    @Test
    fun `intervalo de uma hora e escrito por extenso`() {
        assertEquals("1 hora", formatIntervalLabel(60))
        assertEquals("24 horas", formatIntervalLabel(1_440))
        assertEquals("6 horas", formatIntervalLabel(360))
        assertEquals("30 min", formatIntervalLabel(30))
        assertEquals("15 min", formatIntervalLabel(15))
    }

    @Test
    fun `opcoes do dropdown de intervalo seguem a spec`() {
        assertEquals(listOf(15, 30, 60, 360, 1_440), SyncIntervalOptions)
    }

    @Test
    fun `opcoes de bloqueio automatico seguem a spec`() {
        assertEquals(listOf(1, 5, 15, 30), AutoLockOptions)
        assertTrue(AutoLockOptions.all { it in 1..30 })
    }
}
