package com.televault.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Item 9 da matriz (deltas §9): Settings usa dropdowns com opções fixas e
 * steppers 1–10. Regressão que isto trava: um preset do dropdown ser
 * silenciosamente alterado pelo clamp do setter (o menu mostraria "1 hora"
 * mas o estado guardaria outro valor), ou o default não pertencer ao menu.
 */
class SettingsPresetsTest {

    @Test
    fun `todo preset de intervalo sobrevive ao setter sem clamp`() {
        val vm = SettingsViewModel()
        for (option in SyncIntervalOptions) {
            vm.setSyncInterval(option)
            assertEquals("preset $option foi alterado pelo clamp", option, vm.settings.value.syncIntervalMinutes)
        }
    }

    @Test
    fun `todo preset de bloqueio automatico sobrevive ao setter sem clamp`() {
        val vm = SettingsViewModel()
        for (option in AutoLockOptions) {
            vm.setAutoLockMinutes(option)
            assertEquals("preset $option foi alterado pelo clamp", option, vm.settings.value.autoLockMinutes)
        }
    }

    @Test
    fun `presets de cache seguem a spec e sobrevivem ao setter`() {
        val cacheOptions = listOf(1, 5, 10, 20, 50)
        val vm = SettingsViewModel()
        for (option in cacheOptions) {
            vm.setCacheGb(option)
            assertEquals(option, vm.settings.value.cacheGb)
        }
    }

    @Test
    fun `defaults da spec pertencem aos menus`() {
        val settings = SettingsViewModel().settings.value
        assertEquals(10, settings.cacheGb)
        assertTrue(settings.syncIntervalMinutes in SyncIntervalOptions)
        assertTrue(settings.autoLockMinutes in AutoLockOptions)
        assertEquals(60, settings.syncIntervalMinutes)
        assertEquals(5, settings.autoLockMinutes)
    }

    @Test
    fun `steppers de concorrencia cobrem 1 a 10 e respeitam o default`() {
        val settings = SettingsViewModel().settings.value
        assertTrue(settings.uploadConcurrency in 1..10)
        assertTrue(settings.downloadConcurrency in 1..10)
        assertTrue(SettingsViewModel().let { it.setUploadConcurrency(1); it.settings.value.uploadConcurrency == 1 })
        assertTrue(SettingsViewModel().let { it.setDownloadConcurrency(10); it.settings.value.downloadConcurrency == 10 })
    }
}
