package com.televault.telegram

/** Modo de operação do transporte: TDLib real ou demonstração offline. */
enum class TelegramMode { Real, Demo }

/**
 * Estado das credenciais do Telegram (api_id + api_hash) injetadas no build.
 *
 * Fonte: `app/build.gradle.kts` lê `-PtelegramApiId/-PtelegramApiHash`,
 * `TELEGRAM_API_ID/TELEGRAM_API_HASH` (ambiente) ou `local.properties` e
 * grava em `BuildConfig`. Sem credenciais válidas (id > 0 e hash não vazio)
 * o app roda em [TelegramMode.Demo].
 */
data class TelegramCredentialState(
    val apiId: Int,
    val apiHash: String,
) {
    /**
     * Redige o hash (Vektor): um toString() logado em crash/logcat não pode
     * vazar a credencial. Só o api_id (público) e o formato aparecem.
     */
    override fun toString(): String =
        "TelegramCredentialState(apiId=$apiId, apiHash=${if (apiHash.isBlank()) "" else "***"})"

    /** Credenciais utilizáveis: id inteiro positivo e hash não vazio. */
    val isValid: Boolean get() = apiId > 0 && apiHash.isNotBlank()

    val mode: TelegramMode get() = if (isValid) TelegramMode.Real else TelegramMode.Demo

    val isReal: Boolean get() = mode == TelegramMode.Real
}

/** Resolução pura das credenciais (testável em JVM, sem TDLib). */
object TelegramCredentials {

    fun resolve(apiId: Int, apiHash: String?): TelegramCredentialState {
        val id = if (apiId > 0) apiId else 0
        val hash = apiHash?.trim().orEmpty()
        // id inválido zera o hash também: evita estado meio-configurado.
        return TelegramCredentialState(apiId = id, apiHash = if (id > 0) hash else "")
    }
}
