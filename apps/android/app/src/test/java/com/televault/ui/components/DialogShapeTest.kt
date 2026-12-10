package com.televault.ui.components

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.unit.dp
import com.televault.ui.theme.TeleVaultShapes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/**
 * T20 (Loom): os 7 AlertDialog (Drive 3, Login 2, Vault 2) usavam o shape
 * default do M3 (extraLarge 28dp) em vez do token do DS. Contrato:
 *  - [TeleVaultShapes.Medium] == RoundedCornerShape(8.dp) — dialogs do DS.
 *  - O tema Material3Shapes.extraLarge segue 28dp (nao remapeado p/ nao
 *    afetar outros componentes); a correcao e localizada: shape = Medium
 *    explicito em cada dialogo (DriveScreen/Login/Vault).
 * A prova visual (raio renderizado) fecha com G1/recaptura da Iris;
 * aqui fecha o contrato estatico do token.
 */
class DialogShapeTest {

    @Test
    fun `token Medium e RoundedCornerShape 8dp`() {
        assertEquals(RoundedCornerShape(8.dp), TeleVaultShapes.Medium)
    }

    @Test
    fun `Medium difere do extraLarge default do tema`() {
        assertEquals(
            RoundedCornerShape(28.dp),
            TeleVaultShapes.Material3Shapes.extraLarge,
        )
        assertNotEquals(
            TeleVaultShapes.Material3Shapes.extraLarge,
            TeleVaultShapes.Medium,
        )
    }
}
