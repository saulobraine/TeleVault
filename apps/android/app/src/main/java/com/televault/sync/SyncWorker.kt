package com.televault.sync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters

/**
 * Fase 3.4 — runtime que liga os workers do WorkManager às dependências reais
 * do processo (sessão do cofre + porta Telegram). A Application registra os
 * providers; sem sessão desbloqueada o worker termina sem tocar a rede.
 */
object SyncRuntime {
    @Volatile
    var engineFactory: () -> SyncEngine? = { null }

    @Volatile
    var folderManagerFactory: () -> FolderChannelManager? = { null }

    @Volatile
    var prefsProvider: () -> SyncPrefs = { SyncPrefs() }
}

private const val CHANNEL_ID = "televault-sync"
private const val NOTIFICATION_ID = 4201

/** Worker do sync automático (3.4): respeita pausa/cancelamento do ciclo. */
class SyncWorker(
    context: Context,
    params: WorkerParameters,
) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val prefs = SyncRuntime.prefsProvider()
        if (prefs.background) applyForeground()
        val engine = SyncRuntime.engineFactory() ?: return Result.success()
        val report = engine.sync()
        if (report.failed) return Result.retry()
        return Result.success()
    }

    /**
     * B3: sobe o foreground service com tipo `dataSync` (API 29+). Em API 31+
     * o SO pode negar o start (ForegroundServiceStartNotAllowedException) —
     * nesse caso o sync segue sem notificação em vez de falhar inteiro, e o
     * cancelamento de coroutine continua propagado.
     */
    private suspend fun applyForeground() {
        try {
            setForeground(buildForegroundInfo())
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // sem foreground permitido: segue em background normal
        }
    }

    private fun buildForegroundInfo(): ForegroundInfo {
        ensureChannel(applicationContext)
        val notification: Notification = NotificationCompat.Builder(applicationContext, CHANNEL_ID)
            .setContentTitle("TeleVault")
            .setContentText("Sincronizando em segundo plano")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .build()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(NOTIFICATION_ID, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(NOTIFICATION_ID, notification)
        }
    }

    private fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Sincronização", NotificationManager.IMPORTANCE_LOW),
        )
    }
}

/** Worker do ciclo de pastas vinculadas (3.3 + 3.4). */
class FolderCycleWorker(
    context: Context,
    params: WorkerParameters,
) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val manager = SyncRuntime.folderManagerFactory() ?: return Result.success()
        val report = runCatching { manager.cycle() }.getOrNull() ?: return Result.retry()
        if (!report.ok) return Result.retry()
        return Result.success()
    }
}
