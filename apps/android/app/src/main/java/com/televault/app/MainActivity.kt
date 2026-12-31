package com.televault.app

import android.content.Intent
import android.os.Bundle
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import androidx.fragment.app.FragmentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.navigation.NavHostController
import androidx.navigation.compose.rememberNavController
import com.televault.ui.navigation.TeleVaultDeepLinks
import com.televault.ui.navigation.TeleVaultNavHost
import com.televault.ui.theme.TeleVaultTheme

/**
 * MainActivity — entry point do TeleVault Android.
 *
 * Monta o Design System (TeleVaultTheme) e o Navigation Graph tipado.
 * O login usa TDLib quando disponível; caso contrário abre o modo demo.
 * Deep links `televault://` (C6): o intent inicial navega após a composição
 * (mantendo Login como raiz); intents seguintes chegam por [onNewIntent].
 */
class MainActivity : FragmentActivity() {

    private var activeNavController: NavHostController? = null

    /**
     * Fase 2.5 (A2): monitor de auto-lock GLOBAL — qualquer toque renova a
     * atividade da sessão e o timer (15 s) trava o cofre por inatividade em
     * qualquer tela, lendo o tempo dos Ajustes ([SettingsHolder]).
     */
    override fun dispatchTouchEvent(ev: android.view.MotionEvent?): Boolean {
        com.televault.vault.VaultAutoLock.onUserActivity()
        return super.dispatchTouchEvent(ev)
    }

    private fun startAutoLockMonitor() {
        lifecycleScope.launch {
            while (isActive) {
                kotlinx.coroutines.delay(15_000)
                com.televault.vault.VaultAutoLock.check(
                    com.televault.ui.settings.SettingsHolder.settings.value,
                )
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startAutoLockMonitor()
        enableEdgeToEdge()
        val initialRoute = if (savedInstanceState == null) intent?.data?.let { TeleVaultDeepLinks.parse(it) } else null
        setContent {
            TeleVaultTheme {
                val navController = rememberNavController()
                SideEffect { activeNavController = navController }
                LaunchedEffect(initialRoute) {
                    if (initialRoute != null) {
                        navController.navigate(initialRoute) { launchSingleTop = true }
                    }
                }
                TeleVaultNavHost(navController = navController)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val route = intent.data?.let { TeleVaultDeepLinks.parse(it) } ?: return
        activeNavController?.navigate(route) { launchSingleTop = true }
    }
}
