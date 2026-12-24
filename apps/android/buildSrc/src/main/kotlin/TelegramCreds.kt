/**
 * Credenciais do Telegram lidas no build (ver app/build.gradle.kts).
 *
 * Fica em `buildSrc` para ser testável em JVM (buildSrc/src/test): o escape
 * de literais é contrato do `buildConfigField` e não pode quebrar com aspas,
 * barras ou caracteres de controle vindos de local.properties/env/-P.
 */
object TelegramCreds {

    /**
     * Escapa [raw] para virar literal de string Java/Kotlin (aspas, barra
     * invertida, \n, \r, \t e demais caracteres de controle como \u00XX).
     */
    fun escapeForBuildConfigLiteral(raw: String): String = buildString {
        for (ch in raw) {
            when (ch) {
                '\\' -> append("\\\\")
                '"' -> append("\\\"")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                else -> if (ch.code < 0x20 || ch.code == 0x7F) {
                    append(String.format("\\u%04x", ch.code))
                } else {
                    append(ch)
                }
            }
        }
    }

    /** api_id só vale quando é inteiro positivo; qualquer outra coisa vira 0 (demo). */
    fun resolveApiId(raw: String?): Int = raw?.trim()?.toIntOrNull()?.takeIf { it > 0 } ?: 0

    /** Precedência: -P > ambiente > local.properties (já coletados pelo script). */
    fun firstNonBlank(vararg values: String?): String =
        values.firstOrNull { !it.isNullOrBlank() }?.trim().orEmpty()
}
