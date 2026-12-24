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

    // Cada VM começa dos defaults (isola telas/testes), mas publica cada
    // mudança no SettingsHolder para o monitor global de auto-lock (A2/M1).
    private val _settings: MutableStateFlow<AppSettings> = MutableStateFlow(AppSettings())
    val settings: StateFlow<AppSettings> = _settings.asStateFlow()

    /** Spec das preferências de sync (3.4) derivada dos Ajustes. */
    fun syncPrefs(): com.televault.sync.SyncPrefs = _settings.value.toSyncPrefs()

    private fun notifySync() = onSyncPrefsChanged(syncPrefs())

    private fun mutate(transform: (AppSettings) -> AppSettings) {
        _settings.update(transform)
        SettingsHolder.settings.value = _settings.value
    }

    fun setCacheGb(value: Int) = mutate { it.copy(cacheGb = value.coerceIn(1, 50)) }
    fun setUploadConcurrency(value: Int) = mutate { it.copy(uploadConcurrency = value.coerceIn(1, 10)) }
    fun setDownloadConcurrency(value: Int) = mutate { it.copy(downloadConcurrency = value.coerceIn(1, 10)) }
    fun setDedicatedMedia(value: Boolean) = mutate { it.copy(dedicatedMediaConnection = value) }
    fun setThumbnails(value: Boolean) = mutate { it.copy(generateThumbnails = value) }
    fun setPreload(value: Boolean) = mutate { it.copy(preloadPreviews = value) }
    fun setAutoSync(value: Boolean) { mutate { it.copy(autoSync = value) }; notifySync() }
    fun setSyncInterval(minutes: Int) { mutate { it.copy(syncIntervalMinutes = minutes.coerceIn(5, 1_440)) }; notifySync() }
    fun setSyncWifiOnly(value: Boolean) { mutate { it.copy(syncWifiOnly = value) }; notifySync() }
    fun setSyncInBackground(value: Boolean) { mutate { it.copy(syncInBackground = value) }; notifySync() }
    fun setAutoCreateFolderChannels(value: Boolean) = mutate { it.copy(autoCreateFolderChannels = value) }
    fun setShowFolderChannels(value: Boolean) = mutate { it.copy(showFolderChannels = value) }
    fun setAutoLock(value: Boolean) = mutate { it.copy(autoLock = value) }
    fun setAutoLockMinutes(minutes: Int) = mutate { it.copy(autoLockMinutes = minutes.coerceIn(1, 60)) }
    fun setBiometric(value: Boolean) = mutate { it.copy(biometric = value) }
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


/**
 * Fase 2.5/M1: estado dos Ajustes compartilhado no processo. O monitor global
 * de auto-lock (MainActivity) lê `autoLock`/`autoLockMinutes` daqui, então
 * mudar os Ajustes afeta o cofre em qualquer tela — não só na VaultScreen.
 */
object SettingsHolder {
    val settings: MutableStateFlow<AppSettings> = MutableStateFlow(AppSettings())
}
