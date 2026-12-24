package com.televault.vault

/**
 * Fase 2.5 — auto-lock por inatividade (tempo configurável dos Ajustes).
 * Regra pura: o cofre trava quando o auto-lock está ligado e o tempo desde o
 * último toque passou do limite em minutos.
 */
object AutoLockPolicy {

    fun shouldLock(enabled: Boolean, minutes: Int, lastActivityAt: Long, now: Long): Boolean {
        if (!enabled) return false
        if (minutes <= 0) return false
        return now - lastActivityAt >= minutes * 60_000L
    }
}
