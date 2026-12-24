package com.televault.sync

import com.televault.ui.model.AppSettings
import com.televault.ui.settings.toSyncPrefs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Fase 3.4: regras de agendamento (piso de 15 min, Wi-Fi, foreground). */
class SyncWorkSpecTest {

    @Test
    fun `intervalo abaixo do piso do workmanager vira 15 minutos`() {
        val prefs = SyncPrefs(autoSync = true, intervalMinutes = 5)
        val spec = syncWorkSpecFor(prefs)
        assertEquals("WorkManager impõe 15 min como mínimo", 15, spec.intervalMinutes)
    }

    @Test
    fun `intervalo valido e preservado`() {
        val spec = syncWorkSpecFor(SyncPrefs(autoSync = true, intervalMinutes = 120))
        assertEquals(120, spec.intervalMinutes)
    }

    @Test
    fun `so wifi exige rede unmetered e segundo plano vira foreground`() {
        val wifi = syncWorkSpecFor(SyncPrefs(autoSync = true, intervalMinutes = 60, wifiOnly = true, background = true))
        assertTrue(wifi.requiresUnmetered)
        assertTrue(wifi.foreground)

        val anyNetwork = syncWorkSpecFor(SyncPrefs(autoSync = true, intervalMinutes = 60, wifiOnly = false, background = false))
        assertFalse(anyNetwork.requiresUnmetered)
        assertFalse(anyNetwork.foreground)
    }

    @Test
    fun `ajustes refletem nas preferencias de sync`() {
        val settings = AppSettings(autoSync = true, syncIntervalMinutes = 30, syncWifiOnly = false, syncInBackground = false)
        val prefs = settings.toSyncPrefs()

        assertTrue(prefs.autoSync)
        assertEquals(30, prefs.intervalMinutes)
        assertFalse("só Wi-Fi desligado nos Ajustes", prefs.wifiOnly)
        assertFalse("segundo plano desligado nos Ajustes", prefs.background)
        assertEquals("spec deriva do Ajustes", 30, syncWorkSpecFor(prefs).intervalMinutes)
        assertFalse(syncWorkSpecFor(prefs).requiresUnmetered)
    }
}
