package com.televault.ui.settings

import androidx.lifecycle.ViewModel
import com.televault.ui.model.AppSettings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * SettingsViewModel — preferências do app.
 *
 * Fase 3.4: as opções de sincronização (auto-sync, intervalo, só Wi-Fi,
 * segundo plano) são refletidas no WorkManager pelo callback
 * [onSyncPrefsChanged] — a tela liga o callback ao [com.televault.sync.SyncScheduler].
 */
class SettingsViewModel(
    private val onSyncPrefsChanged: (com.televault.sync.SyncPrefs) -> Unit = {},
) : ViewModel() {

    private val _settings = MutableStateFlow(AppSettings())
    val settings: StateFlow<AppSettings> = _settings.asStateFlow()

    /** Spec das preferências de sync (3.4) derivada dos Ajustes. */
    fun syncPrefs(): com.televault.sync.SyncPrefs = _settings.value.toSyncPrefs()

    private fun notifySync() = onSyncPrefsChanged(syncPrefs())

    fun setCacheGb(value: Int) = _settings.update { it.copy(cacheGb = value.coerceIn(1, 50)) }
    fun setUploadConcurrency(value: Int) = _settings.update { it.copy(uploadConcurrency = value.coerceIn(1, 10)) }
    fun setDownloadConcurrency(value: Int) = _settings.update { it.copy(downloadConcurrency = value.coerceIn(1, 10)) }
    fun setDedicatedMedia(value: Boolean) = _settings.update { it.copy(dedicatedMediaConnection = value) }
    fun setThumbnails(value: Boolean) = _settings.update { it.copy(generateThumbnails = value) }
    fun setPreload(value: Boolean) = _settings.update { it.copy(preloadPreviews = value) }
    fun setAutoSync(value: Boolean) { _settings.update { it.copy(autoSync = value) }; notifySync() }
    fun setSyncInterval(minutes: Int) { _settings.update { it.copy(syncIntervalMinutes = minutes.coerceIn(5, 1_440)) }; notifySync() }
    fun setSyncWifiOnly(value: Boolean) { _settings.update { it.copy(syncWifiOnly = value) }; notifySync() }
    fun setSyncInBackground(value: Boolean) { _settings.update { it.copy(syncInBackground = value) }; notifySync() }
    fun setAutoCreateFolderChannels(value: Boolean) = _settings.update { it.copy(autoCreateFolderChannels = value) }
    fun setShowFolderChannels(value: Boolean) = _settings.update { it.copy(showFolderChannels = value) }
    fun setAutoLock(value: Boolean) = _settings.update { it.copy(autoLock = value) }
    fun setAutoLockMinutes(minutes: Int) = _settings.update { it.copy(autoLockMinutes = minutes.coerceIn(1, 60)) }
    fun setBiometric(value: Boolean) = _settings.update { it.copy(biometric = value) }
}

/**
 * Traduz os Ajustes para as preferências de agendamento (3.4). O intervalo do
 * Ajuste pode ser 5 min, mas o WorkManager impõe 15 min — [SyncPrefs] faz o clamp.
 */
internal fun AppSettings.toSyncPrefs(): com.televault.sync.SyncPrefs = com.televault.sync.SyncPrefs(
    autoSync = autoSync,
    intervalMinutes = syncIntervalMinutes,
    wifiOnly = syncWifiOnly,
    background = syncInBackground,
)
