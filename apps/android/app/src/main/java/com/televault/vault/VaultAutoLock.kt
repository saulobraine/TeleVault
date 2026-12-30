package com.televault.vault

import com.televault.ui.model.AppSettings

/**
 * Fase 2.5 (A2) — monitor de auto-lock GLOBAL: o timer vive na Activity, não
 * na tela do Cofre, então o cofre trava por inatividade também em Drive,
 * Transfers, Ajustes etc. A regra é [AutoLockPolicy] (tempo vem dos Ajustes).
 */
object VaultAutoLock {

    /** Toque do usuário em qualquer tela renova a atividade da sessão. */
    fun onUserActivity() {
        VaultSessionRegistry.current?.touch()
    }

    /**
     * Trava o cofre se o tempo configurado expirou. Devolve true quando
     * acabou de bloquear (a UI/observadores reagem via registry.unlocked).
     */
    fun check(settings: AppSettings, now: Long = System.currentTimeMillis()): Boolean {
        val session = VaultSessionRegistry.current ?: return false
        if (!session.isUnlocked) return false
        val expired = AutoLockPolicy.shouldLock(
            settings.autoLock,
            settings.autoLockMinutes,
            session.lastActivityAt,
            now,
        )
        if (!expired) return false
        VaultSessionRegistry.lockAndClear()
        return true
    }
}
