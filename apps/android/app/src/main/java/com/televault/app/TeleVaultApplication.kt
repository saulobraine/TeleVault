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
        // Fase 3.2: tela de Sync usa indice + porta + snapshot persistido.
        com.televault.ui.sync.SyncViewModel.appContextRef = applicationContext
        // Fase 3.3: criar pasta liga canal novo (FolderChannelManager).
        com.televault.ui.drive.DriveViewModel.appContextRef = applicationContext
        registerSyncRuntime()
    }

    /**
     * Fase 3.4: liga os workers do WorkManager (SyncWorker / FolderCycleWorker)
     * às dependências reais. Sem cofre desbloqueado os providers devolvem null
     * e o worker termina sem tocar a rede (modo demo é no-op honesto).
     */
    private fun registerSyncRuntime() {
        val app = applicationContext
        com.televault.sync.SyncRuntime.engineFactory = {
            val index = com.televault.vault.VaultSessionRegistry.current?.index
            val port = com.televault.telegram.TelegramPortFactory.create(app)
            if (index == null || port == null) null
            else com.televault.sync.SyncEngine(port, index)
        }
        com.televault.sync.SyncRuntime.folderManagerFactory = {
            val index = com.televault.vault.VaultSessionRegistry.current?.index
            if (index == null) null
            else com.televault.sync.FolderChannelManager(
                index,
                portProvider = { com.televault.telegram.TelegramPortFactory.create(app) },
            )
        }
    }
}
