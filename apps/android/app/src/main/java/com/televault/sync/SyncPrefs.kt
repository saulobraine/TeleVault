package com.televault.sync

/**
 * Fase 3.4 — preferências que governam o agendamento do sync automático.
 * Espelham os Ajustes (`AppSettings`): o scheduler lê daqui e o worker aplica.
 */
data class SyncPrefs(
    val autoSync: Boolean = false,
    val intervalMinutes: Int = 60,
    val wifiOnly: Boolean = true,
    val background: Boolean = true,
) {
    /** O WorkManager impõe 15 min como piso de PeriodicWorkRequest. */
    val effectiveIntervalMinutes: Int get() = intervalMinutes.coerceAtLeast(MIN_INTERVAL_MINUTES)

    companion object {
        const val MIN_INTERVAL_MINUTES = 15
    }
}

/**
 * Especificação pura do agendamento (testável sem Android): o worker Android
 * só traduz isto para `PeriodicWorkRequest`.
 */
data class SyncWorkSpec(
    val intervalMinutes: Int,
    val requiresUnmetered: Boolean,
    val foreground: Boolean,
)

/** Traduz as preferências no spec de trabalho (regra única, sem depender do SO). */
fun syncWorkSpecFor(prefs: SyncPrefs): SyncWorkSpec = SyncWorkSpec(
    intervalMinutes = prefs.effectiveIntervalMinutes,
    requiresUnmetered = prefs.wifiOnly,
    foreground = prefs.background,
)
