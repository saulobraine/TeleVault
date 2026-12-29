package com.televault.ui.theme

import android.app.Activity
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat

/**
 * TeleVault Design System — Theme Entry Point.
 *
 * O app é dark-only (spec). `darkTheme` existe apenas para previews/testes.
 */
@Composable
fun TeleVaultTheme(
    darkTheme: Boolean = true,
    content: @Composable () -> Unit,
) {
    val view = LocalView.current

    SideEffect {
        val activity = view.context as? Activity ?: return@SideEffect
        val window = activity.window
        window.statusBarColor = TeleVaultColors.Background.toArgb()
        window.navigationBarColor = TeleVaultColors.Background.toArgb()
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
    }

    MaterialTheme(
        colorScheme = if (darkTheme) TeleVaultDarkScheme else TeleVaultLightScheme,
        typography = TeleVaultTypography.Material3TypeScale,
        shapes = TeleVaultShapes.Material3Shapes,
        content = content,
    )
}

/** Dark ColorScheme nativo TeleVault — tokens tonais do Stitch. */
val TeleVaultDarkScheme = darkColorScheme(
    primary = TeleVaultColors.AccentCyan,
    onPrimary = TeleVaultColors.OnAccentCyan,
    primaryContainer = TeleVaultColors.AccentCyan.copy(alpha = 0.15f),
    onPrimaryContainer = TeleVaultColors.AccentCyan,

    secondary = TeleVaultColors.AccentMint,
    onSecondary = TeleVaultColors.OnAccentMint,
    secondaryContainer = TeleVaultColors.AccentMint.copy(alpha = 0.15f),
    onSecondaryContainer = TeleVaultColors.AccentMint,

    tertiary = TeleVaultColors.Warning,
    onTertiary = TeleVaultColors.OnWarning,
    tertiaryContainer = TeleVaultColors.Warning.copy(alpha = 0.15f),
    onTertiaryContainer = TeleVaultColors.Warning,

    error = TeleVaultColors.Error,
    onError = TeleVaultColors.OnError,
    // L4 (review): o scheme devolve o errorContainer translúcido (estado de
    // erro de componentes M3 — texto/ícone #FFB4AB). O sólido #93000A continua
    // disponível no token TeleVaultColors.ErrorContainer, consumido apenas
    // pelo botão destrutivo preenchido (Confirmar de "Remover cofre"/Danger).
    errorContainer = TeleVaultColors.Error.copy(alpha = 0.15f),
    onErrorContainer = TeleVaultColors.Error,

    background = TeleVaultColors.Background,
    onBackground = TeleVaultColors.OnBackground,

    surface = TeleVaultColors.Surface,
    onSurface = TeleVaultColors.OnBackground,

    surfaceVariant = TeleVaultColors.SurfaceVariant,
    onSurfaceVariant = TeleVaultColors.OnSurfaceVariant,

    outline = TeleVaultColors.Outline,
    outlineVariant = TeleVaultColors.OutlineVariant,

    inverseSurface = TeleVaultColors.Tonal4,
    inverseOnSurface = TeleVaultColors.OnBackground,
    inversePrimary = TeleVaultColors.AccentCyan,

    scrim = TeleVaultColors.Scrim,

    surfaceContainer = TeleVaultColors.Tonal1,
    surfaceContainerLow = TeleVaultColors.Tonal0,
    surfaceContainerHigh = TeleVaultColors.Tonal2,
    surfaceContainerHighest = TeleVaultColors.Tonal4,
)

/** Fallback claro — só usado em previews. */
val TeleVaultLightScheme = lightColorScheme(
    primary = Color(0xFF0E7C90),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFB8F3FF),
    onPrimaryContainer = Color(0xFF00363F),
    secondary = Color(0xFF2E7D5B),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFB5F2D1),
    onSecondaryContainer = Color(0xFF002114),
    tertiary = Color(0xFF8A5A00),
    onTertiary = Color.White,
    error = Color(0xFFB3261E),
    onError = Color.White,
    background = Color(0xFFF7FAFC),
    onBackground = Color(0xFF111820),
    surface = Color.White,
    onSurface = Color(0xFF111820),
    surfaceVariant = Color(0xFFE6EBF0),
    onSurfaceVariant = Color(0xFF444C55),
    outline = TeleVaultColors.NeutralMuted,
    outlineVariant = Color(0xFFD3DAE1),
    surfaceContainer = Color(0xFFF1F5F9),
    surfaceContainerLow = Color(0xFFF7FAFC),
    surfaceContainerHigh = Color(0xFFE9EEF3),
    surfaceContainerHighest = Color(0xFFDFE6EC),
)
