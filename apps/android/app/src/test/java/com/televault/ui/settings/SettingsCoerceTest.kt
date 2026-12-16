package com.televault.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Regressão C2/settings (onda final): `setSyncInterval` e
 * `setAutoLockMinutes` gravavam sem clamp — qualquer Int (negativo/zero)
 * entrava no estado e quebrava a semântica dos dropdowns (opções fixas
 * 15..360 min / 1..30 min). Fix: coerceIn espelhando os setters vizinhos
 * (cache 1..50, concorrência 1..10). Sem scope/Main: setters são
 * `MutableStateFlow.update` síncronos — testáveis em JVM puro.
 */
class SettingsCoerceTest {

    @Test
    fun `intervalo de sync clampado`() {
        val vm = SettingsViewModel()
        vm.setSyncInterval(-10)
        assertEquals(5, vm.settings.value.syncIntervalMinutes)
        vm.setSyncInterval(9_999)
        assertEquals(1_440, vm.settings.value.syncIntervalMinutes)
        vm.setSyncInterval(60)
        assertEquals(60, vm.settings.value.syncIntervalMinutes)
    }

    @Test
    fun `minutos de auto-lock clampados`() {
        val vm = SettingsViewModel()
        vm.setAutoLockMinutes(0)
        assertEquals(1, vm.settings.value.autoLockMinutes)
        vm.setAutoLockMinutes(500)
        assertEquals(60, vm.settings.value.autoLockMinutes)
        vm.setAutoLockMinutes(5)
        assertEquals(5, vm.settings.value.autoLockMinutes)
    }

    @Test
    fun `setters vizinhos mantem clamps existentes`() {
        val vm = SettingsViewModel()
        vm.setCacheGb(0)
        assertEquals(1, vm.settings.value.cacheGb)
        vm.setCacheGb(99)
        assertEquals(50, vm.settings.value.cacheGb)
        vm.setUploadConcurrency(0)
        assertEquals(1, vm.settings.value.uploadConcurrency)
        vm.setDownloadConcurrency(99)
        assertEquals(10, vm.settings.value.downloadConcurrency)
    }
}
