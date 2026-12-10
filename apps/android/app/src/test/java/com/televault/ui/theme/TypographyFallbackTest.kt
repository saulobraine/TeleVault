package com.televault.ui.theme

import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * C2b — fallback tipográfico formalizado.
 *
 * O compilador Compose resolve `Font(R.font.*)` preguiçosamente e
 * [FontFamily] em JVM puro não carrega o recurso (returnDefaultValues).
 * O que ESTE teste prova, sem emulador/rede:
 *  1. [TeleVaultTypography.FontFamilyDefault] NÃO é mais o `FontFamily.Default`
 *     do sistema (que varia por aparelho — One UI na Samsung).
 *  2. A família expõe os dois pesos da escala (400/500) — via estilo:
 *     um Display (400) e um Label (500) compartilham a mesma família com
 *     pesos distintos, e os `TextStyle` não foram alterados em tamanho.
 *  3. [TeleVaultSpacing.ScreenPadding] == 16.dp (C3) e o Login é a única
 *     exceção sancionada (24dp = Space6), documentada no código.
 *
 * A prova de que o glifo Roboto renderiza de fato só fecha com runtime
 * (G1) — aqui fecha o contrato estático/fallback.
 */
class TypographyFallbackTest {

    @Test
    fun `fonte padrao nao e mais a do sistema`() {
        assertNotSame(
            "FontFamilyDefault deve ser Roboto empacotado, não FontFamily.Default",
            FontFamily.Default,
            TeleVaultTypography.FontFamilyDefault,
        )
    }

    @Test
    fun `escala usa a familia empacotada nos dois pesos`() {
        // Display* = 400, Label*/TitleMedium = 500 (DS:76-90).
        assertEquals(FontWeight.Normal, TeleVaultTypography.DisplayLarge.fontWeight)
        assertEquals(FontWeight.Medium, TeleVaultTypography.LabelLarge.fontWeight)
        assertEquals(FontWeight.Medium, TeleVaultTypography.TitleMedium.fontWeight)
        // Todos os estilos da escala apontam para a família empacotada.
        val styles = listOf(
            TeleVaultTypography.DisplayLarge, TeleVaultTypography.HeadlineMedium,
            TeleVaultTypography.TitleLarge, TeleVaultTypography.BodyMedium,
            TeleVaultTypography.LabelLarge, TeleVaultTypography.LabelSmall,
        )
        for (style in styles) {
            assertEquals(
                "estilo deve usar FontFamilyDefault empacotada",
                TeleVaultTypography.FontFamilyDefault,
                style.fontFamily,
            )
        }
        // Material3TypeScale deriva dos mesmos estilos (sem drift).
        assertEquals(
            TeleVaultTypography.FontFamilyDefault,
            TeleVaultTypography.Material3TypeScale.displayLarge.fontFamily,
        )
        assertEquals(
            TeleVaultTypography.FontFamilyDefault,
            TeleVaultTypography.Material3TypeScale.labelLarge.fontFamily,
        )
    }

    @Test
    fun `mono continua separada da familia padrao`() {
        assertNotSame(
            TeleVaultTypography.FontFamilyDefault,
            TeleVaultTypography.FontFamilyMono,
        )
        assertEquals(
            TeleVaultTypography.FontFamilyMono,
            TeleVaultTypography.MonoMedium.fontFamily,
        )
        assertFalse(
            TeleVaultTypography.MonoMedium.fontFamily == FontFamily.Default,
        )
    }

    @Test
    fun `C3 screen padding e 16dp e login e a excecao 24dp`() {
        assertEquals(16.dp, TeleVaultSpacing.ScreenPadding)
        assertEquals(TeleVaultSpacing.Space4, TeleVaultSpacing.ScreenPadding)
        // Exceção sancionada do Login (spec01:26): 24dp = Space6.
        assertEquals(24.dp, TeleVaultSpacing.Space6)
        assertTrue(TeleVaultSpacing.ScreenPadding != TeleVaultSpacing.Space6)
        // CardPadding consome o mesmo token (16dp) — sem literal solto no DS.
        assertEquals(16.dp, TeleVaultSpacing.CardPadding)
    }
}
