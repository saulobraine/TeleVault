package com.televault.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.unit.dp

/**
 * TeleVault Design System — Shapes (Border Radius Tokens)
 *
 * Grid de 4 tokens + none + full, extraídos do Stitch project
 * 3707174131632711961 e do fichário "Design System - TeleVault Android".
 *
 * NÃO alterar valores: tokens imutáveis para pixel-perfect.
 */
object TeleVaultShapes {

    /** 0dp — Sem arredondamento (dividers, full-width banners) */
    val None = RoundedCornerShape(0.dp)

    /** 4dp — Pequeno (chips, badges, botões compactos, inputs) */
    val Small = RoundedCornerShape(4.dp)

    /** 8dp — Médio (cards, dialogs, bottom sheets, FAB) */
    val Medium = RoundedCornerShape(8.dp)

    /** 12dp — Grande (sheets expandidas, containers principais) */
    val Large = RoundedCornerShape(12.dp)

    /** 9999dp — Full / Pill (chips circulares, avatar, FAB extended) */
    val Full = RoundedCornerShape(9999.dp)

    // ========================================================================
    // Mapeamento para Material3 Shapes
    // ========================================================================

    /** Material3: CornerSizeExtraSmall → 4dp (chips, badges) */
    val ExtraSmall = Small

    /** Material3: CornerSizeSmall → 8dp (cards, buttons) */
    val CornerSmall = Medium

    /** Material3: CornerSizeMedium → 12dp (dialogs, sheets) */
    val CornerMedium = Large

    /** Material3: CornerSizeLarge → 16dp (não usado no nosso DS, mas mantido) */
    val CornerLarge = RoundedCornerShape(16.dp)

    /** Material3: CornerSizeExtraLarge → 28dp (não usado) */
    val CornerExtraLarge = RoundedCornerShape(28.dp)

    /** Material3: CornerSizeFull → Full (pill) */
    val CornerFull = Full

    // ========================================================================
    // Convenience: Shapes do MaterialTheme
    // ========================================================================

    val Material3Shapes = androidx.compose.material3.Shapes(
        extraSmall = ExtraSmall,
        small = CornerSmall,
        medium = CornerMedium,
        large = CornerLarge,
        extraLarge = CornerExtraLarge,
    )
}