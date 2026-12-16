package com.televault.ui.settings

import androidx.lifecycle.ViewModel
import com.televault.ui.model.AppSettings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** SettingsViewModel — preferências do protótipo em memória. */
class SettingsViewModel : ViewModel() {

    private val _settings = MutableStateFlow(AppSettings())
    val settings: StateFlow<AppSettings> = _settings.asStateFlow()

    fun setCacheGb(value: Int) = _settings.update { it.copy(cacheGb = value.coerceIn(1, 50)) }
    fun setUploadConcurrency(value: Int) = _settings.update { it.copy(uploadConcurrency = value.coerceIn(1, 10)) }
    fun setDownloadConcurrency(value: Int) = _settings.update { it.copy(downloadConcurrency = value.coerceIn(1, 10)) }
    fun setDedicatedMedia(value: Boolean) = _settings.update { it.copy(dedicatedMediaConnection = value) }
    fun setThumbnails(value: Boolean) = _settings.update { it.copy(generateThumbnails = value) }
    fun setPreload(value: Boolean) = _settings.update { it.copy(preloadPreviews = value) }
    fun setAutoSync(value: Boolean) = _settings.update { it.copy(autoSync = value) }
    fun setSyncInterval(minutes: Int) = _settings.update { it.copy(syncIntervalMinutes = minutes.coerceIn(5, 1_440)) }
    fun setSyncWifiOnly(value: Boolean) = _settings.update { it.copy(syncWifiOnly = value) }
    fun setSyncInBackground(value: Boolean) = _settings.update { it.copy(syncInBackground = value) }
    fun setAutoCreateFolderChannels(value: Boolean) = _settings.update { it.copy(autoCreateFolderChannels = value) }
    fun setShowFolderChannels(value: Boolean) = _settings.update { it.copy(showFolderChannels = value) }
    fun setAutoLock(value: Boolean) = _settings.update { it.copy(autoLock = value) }
    fun setAutoLockMinutes(minutes: Int) = _settings.update { it.copy(autoLockMinutes = minutes.coerceIn(1, 60)) }
    fun setBiometric(value: Boolean) = _settings.update { it.copy(biometric = value) }
}
