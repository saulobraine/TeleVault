package com.televault.ui.components

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography

/** Tipo de chrome de navegação principal conforme a largura da janela. */
enum class TeleVaultNavType { Bar, Rail }

/**
 * Compacto (< 600dp, telefone em pé) usa Navigation Bar inferior.
 * Médio/expandido (>= 600dp) usa Navigation Rail lateral.
 * Limiar = [TeleVaultSpacing.BreakpointCompact], token do Design System.
 */
fun navTypeForWidth(widthDp: Dp): TeleVaultNavType = when {
    widthDp < TeleVaultSpacing.BreakpointCompact -> TeleVaultNavType.Bar
    else -> TeleVaultNavType.Rail
}

/** Rail lateral: mesmos destinos e cores do [AppBottomBar]. */
@Composable
fun AppRail(
    currentRoute: String,
    onNavigate: (String) -> Unit,
    destinations: List<BottomDestination> = DefaultBottomDestinations,
) {
    NavigationRail(containerColor = MaterialTheme.colorScheme.surfaceContainerLow) {
        destinations.forEach { dest ->
            val selected = currentRoute == dest.route
            NavigationRailItem(
                selected = selected,
                onClick = { if (!selected) onNavigate(dest.route) },
                icon = { Icon(dest.icon, contentDescription = dest.label, modifier = Modifier.size(22.dp)) },
                // Mesmo padrao da bottom bar: 1 linha + ellipsis em fontScale alto.
                label = {
                    Text(
                        text = dest.label,
                        style = TeleVaultTypography.LabelSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        softWrap = false,
                    )
                },
                colors = NavigationRailItemDefaults.colors(
                    selectedIconColor = MaterialTheme.colorScheme.onPrimaryContainer,
                    selectedTextColor = MaterialTheme.colorScheme.primary,
                    indicatorColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.16f),
                    unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                ),
            )
        }
    }
}

/**
 * Scaffold das rotas top-level (drive/sync/transfers/audit/settings).
 * Compacto: bottom bar como hoje. Médio/expandido: rail + scaffold sem bottom bar.
 * O PaddingValues repassado ao conteúdo é o do Scaffold em ambos os modos.
 */
@Composable
fun TeleVaultAdaptiveScaffold(
    currentRoute: String,
    onNavigate: (String) -> Unit,
    modifier: Modifier = Modifier,
    topBar: @Composable () -> Unit = {},
    snackbarHost: @Composable () -> Unit = {},
    floatingActionButton: @Composable () -> Unit = {},
    content: @Composable (PaddingValues) -> Unit,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        when (navTypeForWidth(maxWidth)) {
            TeleVaultNavType.Bar -> Scaffold(
                containerColor = TeleVaultColors.Background,
                topBar = topBar,
                bottomBar = { AppBottomBar(currentRoute = currentRoute, onNavigate = onNavigate) },
                snackbarHost = snackbarHost,
                floatingActionButton = floatingActionButton,
            ) { padding -> content(padding) }

            TeleVaultNavType.Rail -> Row(modifier = Modifier.fillMaxSize()) {
                AppRail(currentRoute = currentRoute, onNavigate = onNavigate)
                Scaffold(
                    modifier = Modifier.weight(1f),
                    containerColor = TeleVaultColors.Background,
                    topBar = topBar,
                    snackbarHost = snackbarHost,
                    floatingActionButton = floatingActionButton,
                ) { padding -> content(padding) }
            }
        }
    }
}
