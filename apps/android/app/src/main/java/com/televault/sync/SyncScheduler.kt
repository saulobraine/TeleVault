package com.televault.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

/**
 * Fase 3.4 — agendamento do sync automático no WorkManager.
 *
 * - intervalo mínimo de 15 min (piso do PeriodicWorkRequest);
 * - "só Wi-Fi" vira `NetworkType.UNMETERED`;
 * - background habilitado → o worker sobe como foreground service com
 *   notificação (ver [SyncWorker]);
 * - `UPDATE` (mesmo nome) garante que mudar os Ajustes reagenda sem duplicar;
 * - desligar o auto-sync cancela o trabalho periódico.
 */
object SyncScheduler {

    const val SYNC_WORK = "televault-sync-periodic"
    const val FOLDER_CYCLE_WORK = "televault-folder-cycle-periodic"
    const val FOLDER_CYCLE_MINUTES = 6 * 60

    fun apply(context: Context, prefs: SyncPrefs) {
        val workManager = WorkManager.getInstance(context)
        if (!prefs.autoSync) {
            workManager.cancelUniqueWork(SYNC_WORK)
            workManager.cancelUniqueWork(FOLDER_CYCLE_WORK)
            return
        }
        val spec = syncWorkSpecFor(prefs)
        workManager.enqueueUniquePeriodicWork(
            SYNC_WORK,
            ExistingPeriodicWorkPolicy.UPDATE,
            periodicRequest(SyncWorker::class.java, spec),
        )
        workManager.enqueueUniquePeriodicWork(
            FOLDER_CYCLE_WORK,
            ExistingPeriodicWorkPolicy.UPDATE,
            periodicRequest(FolderCycleWorker::class.java, spec.copy(intervalMinutes = FOLDER_CYCLE_MINUTES)),
        )
    }

    /** Dispara uma sincronização imediata em background (ação "Sincronizar agora"). */
    fun syncNow(context: Context, prefs: SyncPrefs) {
        val workManager = WorkManager.getInstance(context)
        workManager.enqueue(OneTimeWorkRequest.Builder(SyncWorker::class.java).build())
    }

    private fun periodicRequest(
        workerClass: Class<out androidx.work.ListenableWorker>,
        spec: SyncWorkSpec,
    ): PeriodicWorkRequest = PeriodicWorkRequest.Builder(
        workerClass,
        spec.intervalMinutes.coerceAtLeast(SyncPrefs.MIN_INTERVAL_MINUTES).toLong(),
        TimeUnit.MINUTES,
    ).setConstraints(
        Constraints.Builder()
            .setRequiredNetworkType(if (spec.requiresUnmetered) NetworkType.UNMETERED else NetworkType.CONNECTED)
            .build(),
    ).build()
}
