package com.televault.ui.settings

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * S8/P2 (Sentinel): POST_NOTIFICATIONS é runtime no Android 13+ — o pedido
 * deve acontecer só quando a permissão ainda não foi concedida. Negada, o
 * worker de sync continua rodando (só a notificação é suprimida pelo SO).
 */
class NotificationPermissionTest {

    @Test
    fun `pede permissao em API 33 ou maior quando ainda nao concedida`() {
        assertTrue(NotificationPermission.shouldRequest(33, granted = false))
        assertTrue(NotificationPermission.shouldRequest(35, granted = false))
    }

    @Test
    fun `nao pede quando ja concedida`() {
        assertFalse(NotificationPermission.shouldRequest(33, granted = true))
        assertFalse(NotificationPermission.shouldRequest(35, granted = true))
    }

    @Test
    fun `nao pede abaixo do Android 13`() {
        assertFalse(NotificationPermission.shouldRequest(32, granted = false))
        assertFalse(NotificationPermission.shouldRequest(26, granted = false))
    }
}
