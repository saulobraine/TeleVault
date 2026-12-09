package com.televault.ui.components

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

class AdaptiveNavigationTest {

    @Test
    fun `navTypeForWidth retorna Bar em largura compacta de telefone`() {
        assertEquals(TeleVaultNavType.Bar, navTypeForWidth(412.dp))
        assertEquals(TeleVaultNavType.Bar, navTypeForWidth(599.dp))
    }

    @Test
    fun `navTypeForWidth retorna Rail a partir de 600dp`() {
        assertEquals(TeleVaultNavType.Rail, navTypeForWidth(600.dp))
    }

    @Test
    fun `navTypeForWidth retorna Rail em medio e expandido`() {
        assertEquals(TeleVaultNavType.Rail, navTypeForWidth(840.dp))
        assertEquals(TeleVaultNavType.Rail, navTypeForWidth(1280.dp))
    }
}
