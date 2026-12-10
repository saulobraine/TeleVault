package com.televault.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * TeleVault Design System — Paleta Tonal Oficial (Pixel-Perfect)
 *
 * Extraída do Stitch project 3707174131632711961 e do fichário
 * "Android — Design e Telas" > "Design System - TeleVault Android".
 *
 * NÃO alterar estes valores: são tokens de design imutáveis para
 * garantir fidelidade 100% entre Stitch, Android e Web.
 */
object TeleVaultColors {

    // ========================================================================
    // Cores Tonais Base (Dark Theme Nativo — não invertido)
    // ========================================================================

    /** #0a0e15 — Surface mais escura, background principal */
    val Tonal0 = Color(0xFF0A0E15)

    /** #181c23 — Surface elevada (cards, sheets) */
    val Tonal1 = Color(0xFF181C23)

    /** #1c2027 — Surface container (sub-cards, containers internos) */
    val Tonal2 = Color(0xFF1C2027)

    /** #262a32 — Surface container high (dividers, bordas sutis) */
    val Tonal3 = Color(0xFF262A32)

    /** #31353d — Surface container highest (elementos interativos hover/pressed) */
    val Tonal4 = Color(0xFF31353D)

    // ========================================================================
    // Cores de Marca (Accent) — Ciano e Mint
    // ========================================================================

    /** #22e1ff — Primary Accent (Ciano vibrante) — ações primárias, links, foco */
    val AccentCyan = Color(0xFF22E1FF)

    /** #8fffb5 — Secondary Accent (Mint) — sucesso, badges positivos, indicadores */
    val AccentMint = Color(0xFF8FFFB5)

    // ========================================================================
    // Cores Semânticas (mapeadas das tonais acima)
    // ========================================================================

    /** Background principal da aplicação */
    val Background = Tonal0

    /** Surface padrão (cards, dialogs, bottom sheets) */
    val Surface = Tonal1

    /** Surface variant (sub-cards, containers aninhados) */
    val SurfaceVariant = Tonal2

    /** Outline / divider sutil */
    val Outline = Tonal3.copy(alpha = 0.6f)

    /** Outline variant (mais sutil) */
    val OutlineVariant = Tonal3.copy(alpha = 0.3f)

    // ========================================================================
    // Conteúdo (On-colors)
    // ========================================================================

    /** Texto primário sobre Background/Surface */
    val OnBackground = Color.White.copy(alpha = 0.92f)

    /** Texto secundário / hint */
    val OnBackgroundSecondary = Color.White.copy(alpha = 0.60f)

    /**
     * Texto terciário / hints fracos. ponytail: 0.38f media 3.54:1 sobre T0 (FAIL AA
     * texto normal); 0.60f media ~7.25:1 — mesmo alpha do secundario, hierarquia
     * preservada pelo tamanho/peso tipografico, nao por contraste sub-AA.
     * Upgrade path: token de cor dedicado so se o DS exigir valor distinto AA-safe.
     */
    val OnBackgroundTertiary = Color.White.copy(alpha = 0.60f)

    /** Texto sobre AccentCyan (preto para contraste) */
    val OnAccentCyan = Color.Black

    /** Texto sobre AccentMint (preto para contraste) */
    val OnAccentMint = Color.Black

    /** Texto sobre SurfaceVariant */
    val OnSurfaceVariant = Color.White.copy(alpha = 0.87f)

    // ========================================================================
    // Estados
    // ========================================================================

    /** Error — vermelho suave para dark theme */
    val Error = Color(0xFFCF6679)
    // Branco sobre Error media 3.60:1 (FAIL AA); preto media ~5.8:1. Token sem uso
    // como fundo solido hoje (erro e usado como texto/icone sobre fundo escuro).
    val OnError = Color.Black

    /** Warning — âmbar */
    val Warning = Color(0xFFF2C94C)
    val OnWarning = Color.Black

    /** Success — usa AccentMint */
    val Success = AccentMint
    val OnSuccess = OnAccentMint

    /** Info — usa AccentCyan */
    val Info = AccentCyan
    val OnInfo = OnAccentCyan

    // ========================================================================
    // Overlays / Scrims
    // ========================================================================

    val Scrim = Color.Black.copy(alpha = 0.5f)
    val ModalBottomSheetBackground = Tonal1
    val TooltipBackground = Tonal4

    val PreviewBackground = Color.Black
    val PreviewBarBackground = Tonal0.copy(alpha = 0.8f)
    val KindVideo = Color(0xFFB39DFF)
    val KindAudio = Color(0xFFFFC46B)
    val NeutralMuted = Color(0xFF9AA4AE)
    val AuditCritical = Color(0xFFFF6B6B)
}

/**
 * MaterialTheme colors extension para uso direto no compose:
 *
 * ```kotlin
 * MaterialTheme.colorScheme.background
 * MaterialTheme.colorScheme.primary // = AccentCyan
 * MaterialTheme.colorScheme.secondary // = AccentMint
 * ```
 */