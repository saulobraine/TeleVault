package com.televault.ui.theme

import androidx.compose.ui.unit.dp

/**
 * TeleVault Design System — Spacing & Elevation Tokens
 *
 * Grid base de 4dp (space_1 = 4dp ... space_12 = 48dp) + elevação 0-5.
 * Extraído do Stitch project 3707174131632711961.
 *
 * NÃO alterar valores: tokens imutáveis para pixel-perfect.
 */
object TeleVaultSpacing {

    // ========================================================================
    // Spacing Grid (4dp base)
    // ========================================================================

    val Space1 = 4.dp
    val Space2 = 8.dp
    val Space3 = 12.dp
    val Space4 = 16.dp
    val Space5 = 20.dp
    val Space6 = 24.dp
    val Space7 = 28.dp
    val Space8 = 32.dp
    val Space9 = 36.dp
    val Space10 = 40.dp
    val Space11 = 44.dp
    val Space12 = 48.dp

    // ========================================================================
    // Semantic Spacing Aliases
    // ========================================================================

    /** Espaçamento micro (icon + text gap, chip internal) */
    val GapMicro = Space1  // 4dp

    /** Espaçamento tiny (badge + label, compact list item) */
    val GapTiny = Space2   // 8dp

    /** Espaçamento small (button padding horizontal, list item gap) */
    val GapSmall = Space3  // 12dp

    /** Espaçamento medium (card padding, section gap) — DEFAULT */
    val GapMedium = Space4 // 16dp

    /** Espaçamento large (major section gap; screen padding is ScreenPadding) */
    val GapLarge = Space6  // 24dp

    /** Espaçamento xlarge (page margins, modal padding) */
    val GapXLarge = Space8 // 32dp

    // ========================================================================
    // Component-Specific Spacing
    // ========================================================================

    /** Padding interno padrão de Card / SubCard */
    val CardPadding = GapMedium      // 16dp

    /** Padding de tela (margens laterais) */
    val ScreenPadding = Space4       // 16dp (spec fichario C3)

    /** Padding de BottomSheet / Modal */
    val SheetPadding = GapLarge      // 24dp

    /** Gap entre itens de lista simples */
    val ListItemGap = GapTiny        // 8dp

    /** Gap entre seções */
    val SectionGap = GapLarge        // 24dp

    /** Gap entre sub-cards dentro de um card */
    val SubCardGap = GapSmall        // 12dp

    /** Icon + Text gap padrão (Material 3 default) */
    val IconTextGap = GapTiny        // 8dp

    /** FAB margin from screen edge */
    val FabMargin = GapMedium        // 16dp

    // ========================================================================
    // Breakpoints (dp) — para Layout Responsivo
    // ========================================================================

    /** Compact: < 600dp (phone portrait) */
    val BreakpointCompact = 600.dp

    /** Medium: 600dp - 840dp (tablet portrait, phone landscape) */
    val BreakpointMedium = 600.dp

    /** Expanded: ≥ 840dp (tablet landscape, desktop) */
    val BreakpointExpanded = 840.dp // same as medium upper bound
}

/**
 * TeleVault Design System — Elevation Levels (0-5)
 *
 * Sombras suaves para dark theme. Não usar elevações duras.
 */
object TeleVaultElevation {

    /** Level 0 — Flat (background, surface sem sombra) */
    val Level0 = 0.dp

    /** Level 1 — Subtle (cards resting on surface) */
    val Level1 = 1.dp

    /** Level 2 — Low (raised cards, FAB resting) */
    val Level2 = 3.dp

    /** Level 3 — Medium (dialogs, bottom sheets) */
    val Level3 = 6.dp

    /** Level 4 — High (modals, dropdown menus) */
    val Level4 = 8.dp

    /** Level 5 — Max (toasts, snackbar, urgent overlays) */
    val Level5 = 12.dp
}