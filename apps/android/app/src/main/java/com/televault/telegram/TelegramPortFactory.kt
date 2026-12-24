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
 * Credenciais: lidas no build de `-PtelegramApiId/-PtelegramApiHash`,
 * `TELEGRAM_API_ID/TELEGRAM_API_HASH` (ambiente) ou `local.properties`
 * (`app/build.gradle.kts` injeta via `buildConfigField` quando presentes;
 * sem elas os defaults 0/"" mantêm o demo). A decisão de modo é a função
 * pura [TelegramCredentials.resolve] — testada sem TDLib.
 * ponytail: sem Keystore/DataStore para apiHash nesta frente — hash sai do
 * BuildConfig local; migrar para armazenamento seguro quando houver login
 * persistido de verdade.
 */
object TelegramPortFactory {

    private const val TAG = "TelegramPortFactory"

    @Volatile
    private var cached: TelegramPort? = null

    /** Modo efectivo para as credenciais dadas (puro; usado nos testes). */
    internal fun modeFor(apiId: Int, apiHash: String?): TelegramMode =
        TelegramCredentials.resolve(apiId, apiHash).mode

    /** Porta real ou null (demo). Segura para chamar de qualquer thread. */
    fun create(context: Context): TelegramPort? = create(
        context = context,
        apiId = BuildConfig.TELEGRAM_API_ID,
        apiHash = BuildConfig.TELEGRAM_API_HASH,
    )

    /**
     * Overload com credenciais explícitas (diagnóstico/teste). Sem
     * credenciais válidas devolve `null` (modo demo) sem tocar em TDLib.
     */
    internal fun create(context: Context, apiId: Int, apiHash: String?): TelegramPort? {
        // B1: porta fechada (logout/Close) nunca é reaproveitada.
        cached?.takeIf { it.isAlive() }?.let { return it }
        if (cached != null) cached = null
        val credentials = TelegramCredentials.resolve(apiId, apiHash)
        if (!credentials.isReal) {
            Log.i(TAG, "Credenciais Telegram ausentes (API_ID=0 ou hash vazio) — modo demo")
            return null
        }
        return synchronized(this) {
            cached ?: try {
                val appContext = context.applicationContext
                val dbDir = File(appContext.filesDir, "tdlib/database").apply { mkdirs() }
                val filesDir = File(appContext.filesDir, "tdlib/files").apply { mkdirs() }
                TDLibTelegramPort(
                    apiId = credentials.apiId,
                    apiHash = credentials.apiHash,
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

    /**
     * B1 (review): o logout fecha o Client TDLib — uma instância em cache
     * apontaria para o cliente morto e o próximo login falharia com erro 500
     * até reiniciar o app. Invalida o cache (e descarta a porta, se viva).
     */
    fun invalidate() {
        synchronized(this) { cached = null }
    }

    /** Só para testes determinísticos do wiring (não usar em produção). */
    internal fun resetForTest() {
        synchronized(this) { cached = null }
    }

    /** Hook de teste: injeta uma porta no cache (B1 — invalidate). */
    internal fun setCachedForTest(port: TelegramPort?) {
        synchronized(this) { cached = port }
    }

    /** Hook de teste: lê o cache atual. */
    internal fun cachedForTest(): TelegramPort? = cached
}
