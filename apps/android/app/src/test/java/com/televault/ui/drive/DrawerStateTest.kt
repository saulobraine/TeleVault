package com.televault.ui.drive

import androidx.compose.material3.DrawerValue
import com.televault.ui.model.DriveItem
import com.televault.ui.model.DriveKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A1 (review): o flag `showTreeDrawer` ficava true quando o drawer fechava
 * por gesto/scrim (o estado real virava Closed e a flag continuava ligada).
 * A regra pura [syncDrawerRequest] espelha o `LaunchedEffect(drawerState.currentValue)`.
 */
class DrawerStateTest {

    @Test
    fun `drawer fechado zera o pedido de abertura`() {
        assertFalse(syncDrawerRequest(requested = true, currentValue = DrawerValue.Closed))
        assertFalse(syncDrawerRequest(requested = false, currentValue = DrawerValue.Closed))
    }

    @Test
    fun `drawer aberto preserva o pedido`() {
        assertTrue(syncDrawerRequest(requested = true, currentValue = DrawerValue.Open))
    }

    @Test
    fun `msgId do item e estavel para o mesmo id`() {
        val item = DriveItem(id = "/fotos/2026", name = "2026", kind = DriveKind.Folder)
        assertEquals(driveMsgIdFor(item), driveMsgIdFor(item.copy(name = "outro")))
        assertTrue(driveMsgIdFor(item) >= 1)
    }
}
