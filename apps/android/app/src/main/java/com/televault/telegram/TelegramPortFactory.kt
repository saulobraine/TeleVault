package com.televault.telegram

import android.content.Context
import android.util.Log
import com.televault.app.BuildConfig
import java.io.File

/**
 * Fábrica do [TelegramPort] real (TDLib) para o app.
 *
 * Retorna `null` (modo demo) quando as credenciais não estão configuradas
 * (`BuildConfig.TELEGRAM_API_ID == 0` ou hash vazio) ou quando o `.so`
 * nativo não carrega — assim o APK continua abrindo telas offline sem
 * credenciais, mas com credenciais o Login usa o transporte real.
 *
 * Credenciais: via `local.properties` (`TELEGRAM_API_ID`/`TELEGRAM_API_HASH`)
 * lidas no build (`app/build.gradle.kts` injeta via `buildConfigField`
 * quando presentes; sem elas os defaults 0/"" mantêm o demo).
 * ponytail: sem Keystore/DataStore para apiHash nesta frente — hash sai do
 * BuildConfig local; migrar para armazenamento seguro quando houver login
 * persistido de verdade.
 */
object TelegramPortFactory {

    private const val TAG = "TelegramPortFactory"

    @Volatile
    private var cached: TelegramPort? = null

    /** Porta real ou null (demo). Segura para chamar de qualquer thread. */
    fun create(context: Context): TelegramPort? {
        cached?.let { return it }
        val apiId = BuildConfig.TELEGRAM_API_ID
        val apiHash = BuildConfig.TELEGRAM_API_HASH
        if (apiId == 0 || apiHash.isBlank()) {
            Log.i(TAG, "Credenciais Telegram ausentes (API_ID=0 ou hash vazio) — modo demo")
            return null
        }
        return synchronized(this) {
            cached ?: try {
                val appContext = context.applicationContext
                val dbDir = File(appContext.filesDir, "tdlib/database").apply { mkdirs() }
                val filesDir = File(appContext.filesDir, "tdlib/files").apply { mkdirs() }
                TDLibTelegramPort(
                    apiId = apiId,
                    apiHash = apiHash,
                    databaseDirectory = dbDir.absolutePath,
                    filesDirectory = filesDir.absolutePath,
                    systemLanguageCode = "pt-BR",
                    deviceModel = "Android",
                    applicationVersion = BuildConfig.VERSION_NAME,
                ).also { cached = it }
            } catch (e: UnsatisfiedLinkError) {
                Log.e(TAG, "libtdjni.so não carregou — modo demo", e)
                null
            } catch (e: Exception) {
                Log.e(TAG, "Falha ao criar TDLibTelegramPort — modo demo", e)
                null
            }
        }
    }

    /** Só para testes determinísticos do wiring (não usar em produção). */
    internal fun resetForTest() {
        synchronized(this) { cached = null }
    }
}
