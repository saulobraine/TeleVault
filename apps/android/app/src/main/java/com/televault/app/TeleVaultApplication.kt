package com.televault.app

import android.app.Application
import dagger.hilt.android.HiltAndroidApp

/** TeleVaultApplication — raiz Hilt do app. */
@HiltAndroidApp
class TeleVaultApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        // Contexto p/ factories (TelegramPort) fora da Activity (VMs).
        com.televault.ui.transfers.TransfersViewModel.appContextRef = applicationContext
        // Sessao do cofre (P2): filesDir p/ VaultSession criada no unlock.
        com.televault.ui.vault.VaultViewModel.appContextRef = applicationContext
    }
}
