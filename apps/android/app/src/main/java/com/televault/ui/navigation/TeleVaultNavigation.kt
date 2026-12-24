package com.televault.ui.navigation

import android.net.Uri
import androidx.compose.runtime.Composable
import kotlinx.coroutines.launch
import com.televault.telegram.TelegramPortFactory
import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.remember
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
        // Rota-alvo da spec (deltas §11): drive/folder/{path}.
        override val route = "drive/folder/${encodeRouteSegment(path)}"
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
        val part: Long = 0,
    ) : TeleVaultRoute {
        // Rota-alvo da spec (deltas §11): preview/{msgId}?part={part}&name={name}.
        override val route = "preview/$msgId?part=$part&name=${encodeRouteSegment(name ?: "")}"
    }
}

/**
 * Encoder de segmento de rota (RFC 3986 unreserved) — mesmo resultado de
 * `Uri.encode`, mas sem depender de android.net.Uri (testável em JVM pura).
 */
internal fun encodeRouteSegment(raw: String): String {
    val keep = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~"
    val out = StringBuilder(raw.length)
    for (byte in raw.toByteArray(Charsets.UTF_8)) {
        val char = (byte.toInt() and 0xFF).toChar()
        if (char in keep) {
            out.append(char)
            continue
        }
        out.append('%')
        out.append("0123456789ABCDEF"[(byte.toInt() shr 4) and 0x0F])
        out.append("0123456789ABCDEF"[byte.toInt() and 0x0F])
    }
    return out.toString()
}

/** Top-level destinations reachable from the bottom bar. */
val TopLevelRoutes = setOf("drive", "sync", "transfers", "audit", "settings")

private const val DRIVE_ROUTE = "drive"
// N4: `%2F` no path foi verificado em aparelho (23/12/2026, emulator-5554):
// `televault://drive/folder/fotos%2F2026` abre o Drive em `fotos/2026`
// (breadcrumb Início > fotos > 2026). Navigation 2.8.4 decodifica o arg.
private const val DRIVE_FOLDER_ROUTE = "drive/folder/{path}"
private const val PREVIEW_ROUTE = "preview/{msgId}?part={part}&name={name}"

@Composable
fun TeleVaultNavHost(
    startRoute: String = TeleVaultRoute.Login.route,
    navController: NavHostController = rememberNavController(),
) {
    // M3: escopo do NavHost (não do destino) para o logout sobreviver à
    // navegação de volta ao Login.
    val hostScope = rememberCoroutineScope()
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

        composable(route = DRIVE_ROUTE) {
            DriveDestination(path = "", navController = navController)
        }

        composable(
            route = DRIVE_FOLDER_ROUTE,
            arguments = listOf(
                navArgument("path") { type = NavType.StringType; defaultValue = "" },
            ),
        ) { entry ->
            val path = entry.arguments?.getString("path").orEmpty()
            DriveDestination(path = path, navController = navController)
        }

        composable(
            route = PREVIEW_ROUTE,
            arguments = listOf(
                navArgument("msgId") { type = NavType.LongType; defaultValue = 1L },
                navArgument("part") { type = NavType.LongType; defaultValue = 0L },
                navArgument("name") { type = NavType.StringType; defaultValue = "" },
            ),
        ) { entry ->
            val msgId = entry.arguments?.getLong("msgId") ?: 1L
            // N1: take() consome no primeiro bind desta rota (remember por msgId).
            val previewMime = remember(msgId) { PreviewTypeHandoff.take(msgId) }
            PreviewScreen(
                msgId = msgId,
                // N2: nome preservado como veio (título do arquivo, não caminho).
                name = entry.arguments?.getString("name").orEmpty().ifBlank { null },
                // M11: mime vem do handoff em memória, não da URL.
                mime = previewMime,
                part = entry.arguments?.getLong("part") ?: 0L,
                onClose = { navController.popBackStack() },
                onOpenDrive = {
                    navController.navigate(TeleVaultRoute.Drive.route) {
                        popUpTo(DRIVE_ROUTE) { inclusive = false }
                        launchSingleTop = true
                    }
                },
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
            val context = LocalContext.current
            SettingsScreen(
                onNavigate = { route -> navController.navigateTopLevel(route) },
                onOpenLogs = { navController.navigate(TeleVaultRoute.Logs.route) },
                onLockVault = {
                    navController.navigate(TeleVaultRoute.Vault.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
                onLogout = {
                    // Fase 1/B1/A3: logout real — fecha o client TDLib, invalida
                    // o cache da factory (próximo login cria client novo), bloqueia
                    // o cofre local e só então volta ao Login. Escopo do NavHost.
                    hostScope.launch {
                        runCatching { TelegramPortFactory.create(context)?.logOut() }
                        TelegramPortFactory.invalidate()
                        com.televault.vault.VaultSessionRegistry.lockAndClear()
                        navController.navigate(TeleVaultRoute.Login.route) {
                            popUpTo(0) { inclusive = true }
                        }
                    }
                },
            )
        }
    }
}

/** Bottom-bar navigation: mantém a raiz (drive) e evita empilhar telas. */
fun NavHostController.navigateTopLevel(route: String) {
    if (TopLevelRoutes.contains(route)) {
        navigate(route) {
            popUpTo(DRIVE_ROUTE) { saveState = true; inclusive = false }
            launchSingleTop = true
            restoreState = true
        }
        return
    }
    navigate(route)
}

/** Destino do Drive (raiz e pasta) — mesma tela, path inicial diferente. */
@Composable
private fun DriveDestination(
    path: String,
    navController: NavHostController,
) {
    DriveScreen(
        initialPath = path,
        onOpenFolder = { folderPath ->
            navController.navigate(TeleVaultRoute.DriveFolder(folderPath).route)
        },
        onOpenPreview = { msgId, name, mime ->
            PreviewTypeHandoff.put(msgId, mime)
            navController.navigate(TeleVaultRoute.Preview(msgId, name).route)
        },
        onNavigate = { route -> navController.navigateTopLevel(route) },
    )
}

// ==========================================================================
// Deep links
// ==========================================================================

object TeleVaultDeepLinks {
    const val SCHEME = "televault"

    fun parse(uri: Uri): String? = parse(
        host = uri.host,
        segments = uri.pathSegments,
        query = { key -> uri.getQueryParameter(key) },
    )

    /**
     * Parser puro (host + segmentos + query) — testável em JVM sem [Uri].
     * `televault://preview/8841203?part=2&name=a.jpg` → preview/8841203?part=2&name=a.jpg
     * `televault://drive/folder/fotos%2F2026` → drive/folder/fotos%2F2026
     */
    fun parse(host: String?, segments: List<String>, query: (String) -> String?): String? = when (host) {
        "login" -> TeleVaultRoute.Login.route
        "vault" -> TeleVaultRoute.Vault.route
        "drive" -> parseDrive(segments)
        "preview" -> segments.firstOrNull()?.toLongOrNull()?.let { msgId ->
            TeleVaultRoute.Preview(
                msgId = msgId,
                // N2: o nome é EXIBIÇÃO — preserva &, +, :, #, ' e unicode. A
                // fronteira de filesystem sanitiza em materializeDemoFile/
                // writeDemoFile (SafeName), e a rota já vai URL-encoded.
                name = query("name"),
                part = (query("part")?.toLongOrNull() ?: 0L).coerceAtLeast(0L),
            ).route
        }
        "sync" -> TeleVaultRoute.Sync.route
        "transfers" -> TeleVaultRoute.Transfers.route
        "audit" -> TeleVaultRoute.Audit.route
        "logs" -> TeleVaultRoute.Logs.route
        "settings" -> TeleVaultRoute.Settings.route
        else -> null
    }

    private fun parseDrive(segments: List<String>): String {
        if (segments.firstOrNull() != "folder") return TeleVaultRoute.Drive.route
        val path = segments.drop(1).joinToString("/")
        if (path.isBlank()) return TeleVaultRoute.Drive.route
        return TeleVaultRoute.DriveFolder(path).route
    }
}

/**
 * M11 (review): a rota da spec é `preview/{msgId}?part&name` e perdeu o
 * `mime`. O tipo viaja em memória (handoff do Drive para o Preview) em vez
 * de sujar a URL — o `msgId` é a chave estável do item aberto.
 *
 * N1 (review): LRU de 16 entradas (LinkedHashMap accessOrder) e acesso
 * sincronizado; `take` consome no primeiro bind da rota para o mapa não
 * crescer nem vazar mime entre aberturas.
 */
object PreviewTypeHandoff {

    private const val MAX_ENTRIES = 16

    private val mimeByMsgId = object : LinkedHashMap<Long, String>(MAX_ENTRIES, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Long, String>?): Boolean =
            size > MAX_ENTRIES
    }

    fun put(msgId: Long, mime: String?) {
        if (mime.isNullOrBlank()) return
        synchronized(mimeByMsgId) { mimeByMsgId[msgId] = mime }
    }

    /** Lê e remove a entrada (consumo no primeiro bind). */
    fun take(msgId: Long): String? = synchronized(mimeByMsgId) { mimeByMsgId.remove(msgId) }

    /** Só lê, sem consumir (debug/teste). */
    fun peek(msgId: Long): String? = synchronized(mimeByMsgId) { mimeByMsgId[msgId] }

    fun clear() = synchronized(mimeByMsgId) { mimeByMsgId.clear() }
}

/** Deep link do item para "Copiar link" (A4): nome sempre URL-encoded. */
fun previewDeepLink(msgId: Long, name: String, part: Long = 0): String =
    "${TeleVaultDeepLinks.SCHEME}://preview/$msgId?part=$part&name=${encodeRouteSegment(name)}"
