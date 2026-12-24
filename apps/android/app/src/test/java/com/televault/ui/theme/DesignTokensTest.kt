package com.televault.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Item 1 da matriz pixel-perfect (deltas visuais §1): os tokens do DS
 * são contrato de conformidade — qualquer regressão aqui reabre o tema.
 *  - mint = #8FFFB5 (o valor antigo #8FFFBE não pode voltar);
 *  - surfaceContainerHighest = Tonal4 (#31353D);
 *  - ScreenPadding = 16dp (Login é a única exceção sancionada, 24dp).
 */
class DesignTokensTest {

    @Test
    fun `mint e o hex 8FFFB5`() {
        assertEquals(Color(0xFF8FFFB5), TeleVaultColors.AccentMint)
    }

    @Test
    fun `tonal4 e o surfaceContainerHighest do scheme escuro`() {
        assertEquals(Color(0xFF31353D), TeleVaultColors.Tonal4)
        assertEquals(TeleVaultColors.Tonal4, TeleVaultDarkScheme.surfaceContainerHighest)
    }

    @Test
    fun `tonal0 a tonal4 seguem a paleta Stitch`() {
        assertEquals(Color(0xFF0A0E15), TeleVaultColors.Tonal0)
        assertEquals(Color(0xFF181C23), TeleVaultColors.Tonal1)
        assertEquals(Color(0xFF1C2027), TeleVaultColors.Tonal2)
        assertEquals(Color(0xFF262A32), TeleVaultColors.Tonal3)
        assertEquals(Color(0xFF31353D), TeleVaultColors.Tonal4)
    }

    @Test
    fun `screen padding e 16dp`() {
        assertEquals(16.dp, TeleVaultSpacing.ScreenPadding)
    }

    @Test
    fun `acentos primarios seguem o scheme escuro`() {
        assertEquals(TeleVaultColors.AccentCyan, TeleVaultDarkScheme.primary)
        assertEquals(TeleVaultColors.AccentMint, TeleVaultDarkScheme.secondary)
    }

    @Test
    fun `semanticos batem com os hex dos frames`() {
        // deltas §0.1: erro-texto #FFB4AB, error-container #93000A,
        // warning #FFD34D, on-primary #001F25, outline #3B494C.
        assertEquals(Color(0xFFFFB4AB), TeleVaultColors.Error)
        assertEquals(Color(0xFF93000A), TeleVaultColors.ErrorContainer)
        assertEquals(Color(0xFFFFD34D), TeleVaultColors.Warning)
        assertEquals(Color(0xFF001F25), TeleVaultColors.OnAccentCyan)
        assertEquals(Color(0xFF3B494C), TeleVaultColors.Outline)
    }

    @Test
    fun `titulo de secao e mono 10sp semibold com tracking`() {
        val style = TeleVaultTypography.SectionTitle
        assertEquals(TeleVaultTypography.FontFamilyMono, style.fontFamily)
        assertEquals(10f, style.fontSize.value)
        assertEquals(0.6f, style.letterSpacing.value)
        assertEquals(androidx.compose.ui.text.font.FontWeight.SemiBold, style.fontWeight)
    }
}
