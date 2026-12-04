package com.televault.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.televault.ui.navigation.TeleVaultNavHost
import com.televault.ui.theme.TeleVaultTheme

/**
 * MainActivity — entry point do TeleVault Android.
 *
 * Monta o Design System (TeleVaultTheme) e o Navigation Graph tipado.
 * O login usa TDLib quando disponível; caso contrário abre o modo demo.
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            TeleVaultTheme {
                TeleVaultNavHost()
            }
        }
    }
}
