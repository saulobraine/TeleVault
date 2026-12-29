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

    /** Outline / borda de chip, field e dialog (#3B494C — deltas §0.1) */
    val Outline = Color(0xFF3B494C)

    /** Outline variant (mesma família, alpha reduzido para divisores/bordas de card) */
    val OutlineVariant = Outline.copy(alpha = 0.35f)

    // ========================================================================
    // Conteúdo (On-colors)
    // ========================================================================

    /** Texto primário sobre Background/Surface (#DFE2ED — branco 92% sobre T0) */
    val OnBackground = Color(0xFFDFE2ED)

    /** Texto secundário / hint (#BAC9CD — deltas §0.1) */
    val OnBackgroundSecondary = Color(0xFFBAC9CD)

    /**
     * Texto terciário / hints fracos. L1 (review): o comentário antigo citava
     * alpha 0.60f de um valor que não existe mais — hoje é o mesmo hex do
     * secundário (#BAC9CD, deltas §0.1) de propósito: o contraste AA é ~7:1
     * sobre T0 e a hierarquia vem do tamanho/peso tipográfico (LabelSmall/
     * BodySmall), não de um alpha sub-AA. Token separado para o dia em que o
     * DS definir um valor próprio.
     */
    val OnBackgroundTertiary = Color(0xFFBAC9CD)

    /** Texto sobre AccentCyan (#001F25 — deltas §0.1 on-primary) */
    val OnAccentCyan = Color(0xFF001F25)

    /** Texto sobre AccentMint (preto para contraste) */
    val OnAccentMint = Color.Black

    /** Texto sobre SurfaceVariant */
    val OnSurfaceVariant = Color.White.copy(alpha = 0.87f)

    // ========================================================================
    // Estados
    // ========================================================================

    /** Error (texto/ícone) — #FFB4AB nos frames (deltas §0.1) */
    val Error = Color(0xFFFFB4AB)
    // Error é cor de TEXTO/ÍCONE (#FFB4AB) sobre fundo escuro — não é usado
    // como container sólido. Para preenchimento destrutivo existe ErrorContainer
    // (#93000A) com OnErrorContainer. OnError fica como fallback do scheme.
    val OnError = Color.Black

    /** Error container — fundo do botão destrutivo preenchido (#93000A) */
    val ErrorContainer = Color(0xFF93000A)

    /** Texto sobre ErrorContainer (#FFB4AB) */
    val OnErrorContainer = Color(0xFFFFB4AB)

    /** Warning — âmbar (#FFD34D nos frames, deltas §0.1) */
    val Warning = Color(0xFFFFD34D)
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