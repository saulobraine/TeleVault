package com.televault.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import com.televault.ui.theme.TeleVaultTheme

@Preview(name = "Compacto - bottom bar", widthDp = 412, heightDp = 915)
@Composable
private fun AdaptiveScaffoldCompactPreview() {
    TeleVaultTheme {
        TeleVaultAdaptiveScaffold(currentRoute = "drive", onNavigate = {}) { padding ->
            Box(modifier = Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                Text("Drive")
            }
        }
    }
}

@Preview(name = "Medio - rail", widthDp = 800, heightDp = 960)
@Composable
private fun AdaptiveScaffoldMediumPreview() {
    TeleVaultTheme {
        TeleVaultAdaptiveScaffold(currentRoute = "sync", onNavigate = {}) { padding ->
            Box(modifier = Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                Text("Sincronizacao")
            }
        }
    }
}

@Preview(name = "Expandido - rail", widthDp = 1280, heightDp = 800)
@Composable
private fun AdaptiveScaffoldExpandedPreview() {
    TeleVaultTheme {
        TeleVaultAdaptiveScaffold(currentRoute = "settings", onNavigate = {}) { padding ->
            Box(modifier = Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                Text("Ajustes")
            }
        }
    }
}
