package com.televault.ui.navigation

import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.televault.ui.audit.AuditScreen
import com.televault.ui.drive.DriveScreen
import com.televault.ui.login.LoginScreen
import com.televault.ui.logs.LogsScreen
import com.televault.ui.preview.PreviewScreen
import com.televault.ui.settings.SettingsScreen
import com.televault.ui.sync.SyncScreen
import com.televault.ui.transfers.TransfersScreen
import com.televault.ui.vault.VaultScreen

/**
 * Rotas tipadas do TeleVault. Strings são a fonte da verdade para o
 * NavController; os objetos selados dão type-safety na chamada.
 */
sealed interface TeleVaultRoute {
    val route: String

    data object Login : TeleVaultRoute {
        override val route = "login"
    }

    data object Vault : TeleVaultRoute {
        override val route = "vault"
    }

    data object Drive : TeleVaultRoute {
        override val route = "drive"
    }

    data class DriveFolder(val path: String) : TeleVaultRoute {
        override val route = "drive?path=${Uri.encode(path)}"
    }

    data object Sync : TeleVaultRoute {
        override val route = "sync"
    }

    data object Transfers : TeleVaultRoute {
        override val route = "transfers"
    }

    data object Audit : TeleVaultRoute {
        override val route = "audit"
    }

    data object Logs : TeleVaultRoute {
        override val route = "logs"
    }

    data object Settings : TeleVaultRoute {
        override val route = "settings"
    }

    data class Preview(
        val msgId: Long,
        val name: String? = null,
        val mime: String? = null,
        val part: Long = 0,
    ) : TeleVaultRoute {
        override val route = "preview/$msgId?name=${Uri.encode(name ?: "")}&mime=${Uri.encode(mime ?: "")}&part=$part"
    }
}

/** Top-level destinations reachable from the bottom bar. */
val TopLevelRoutes = setOf("drive", "sync", "transfers", "audit", "settings")

private const val DRIVE_ROUTE = "drive?path={path}"
private const val PREVIEW_ROUTE = "preview/{msgId}?name={name}&mime={mime}&part={part}"

@Composable
fun TeleVaultNavHost(
    startRoute: String = TeleVaultRoute.Login.route,
    navController: NavHostController = rememberNavController(),
) {
    NavHost(navController = navController, startDestination = startRoute) {

        composable(TeleVaultRoute.Login.route) {
            LoginScreen(onLoginSuccess = {
                navController.navigate(TeleVaultRoute.Vault.route) {
                    popUpTo(TeleVaultRoute.Login.route) { inclusive = true }
                }
            })
        }

        composable(TeleVaultRoute.Vault.route) {
            VaultScreen(
                onUnlocked = {
                    navController.navigate(TeleVaultRoute.Drive.route) {
                        popUpTo(TeleVaultRoute.Vault.route) { inclusive = true }
                    }
                },
                onNavigate = { route -> navController.navigateTopLevel(route) },
                onBackToLogin = {
                    navController.navigate(TeleVaultRoute.Login.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
            )
        }

        composable(
            route = DRIVE_ROUTE,
            arguments = listOf(
                navArgument("path") { type = NavType.StringType; defaultValue = "" },
            ),
        ) { entry ->
            val path = entry.arguments?.getString("path").orEmpty()
            DriveScreen(
                initialPath = path,
                onOpenFolder = { folderPath ->
                    navController.navigate(TeleVaultRoute.DriveFolder(folderPath).route)
                },
                onOpenPreview = { msgId, name, mime ->
                    navController.navigate(TeleVaultRoute.Preview(msgId, name, mime).route)
                },
                onNavigate = { route -> navController.navigateTopLevel(route) },
            )
        }

        composable(
            route = PREVIEW_ROUTE,
            arguments = listOf(
                navArgument("msgId") { type = NavType.LongType; defaultValue = 1L },
                navArgument("name") { type = NavType.StringType; defaultValue = "" },
                navArgument("mime") { type = NavType.StringType; defaultValue = "" },
                navArgument("part") { type = NavType.LongType; defaultValue = 0L },
            ),
        ) { entry ->
            PreviewScreen(
                msgId = entry.arguments?.getLong("msgId") ?: 1L,
                name = entry.arguments?.getString("name").orEmpty().ifBlank { null },
                mime = entry.arguments?.getString("mime").orEmpty().ifBlank { null },
                part = entry.arguments?.getLong("part") ?: 0L,
                onClose = { navController.popBackStack() },
            )
        }

        composable(TeleVaultRoute.Sync.route) {
            SyncScreen(onNavigate = { route -> navController.navigateTopLevel(route) })
        }

        composable(TeleVaultRoute.Transfers.route) {
            TransfersScreen(onNavigate = { route -> navController.navigateTopLevel(route) })
        }

        composable(TeleVaultRoute.Audit.route) {
            AuditScreen(onNavigate = { route -> navController.navigateTopLevel(route) })
        }

        composable(TeleVaultRoute.Logs.route) {
            LogsScreen(onBack = { navController.popBackStack() })
        }

        composable(TeleVaultRoute.Settings.route) {
            SettingsScreen(
                onNavigate = { route -> navController.navigateTopLevel(route) },
                onOpenLogs = { navController.navigate(TeleVaultRoute.Logs.route) },
                onLockVault = {
                    navController.navigate(TeleVaultRoute.Vault.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
            )
        }
    }
}

/** Bottom-bar navigation: mantém a raiz (drive) e evita empilhar telas. */
fun NavHostController.navigateTopLevel(route: String) {
    if (TopLevelRoutes.contains(route)) {
        val target = if (route == "drive") DRIVE_ROUTE_BASE else route
        navigate(target) {
            popUpTo(DRIVE_ROUTE) { saveState = true; inclusive = false }
            launchSingleTop = true
            restoreState = true
        }
    } else {
        navigate(route)
    }
}

private const val DRIVE_ROUTE_BASE = "drive?path="

// ==========================================================================
// Deep links
// ==========================================================================

object TeleVaultDeepLinks {
    const val SCHEME = "televault"

    fun parse(uri: Uri): String? = when (uri.host) {
        "login" -> TeleVaultRoute.Login.route
        "vault" -> TeleVaultRoute.Vault.route
        "drive" -> TeleVaultRoute.Drive.route
        "preview" -> uri.pathSegments.firstOrNull()?.toLongOrNull()?.let {
            TeleVaultRoute.Preview(
                msgId = it,
                name = uri.getQueryParameter("name"),
                mime = uri.getQueryParameter("mime"),
                part = (uri.getQueryParameter("part")?.toLongOrNull() ?: 0L).coerceAtLeast(0L),
            ).route
        }
        "sync" -> TeleVaultRoute.Sync.route
        "transfers" -> TeleVaultRoute.Transfers.route
        "audit" -> TeleVaultRoute.Audit.route
        "logs" -> TeleVaultRoute.Logs.route
        "settings" -> TeleVaultRoute.Settings.route
        else -> null
    }
}
