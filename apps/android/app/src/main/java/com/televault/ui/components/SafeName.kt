package com.televault.ui.components

/**
 * B1 (review): nome de arquivo vindo de fonte não confiável — query `name`
 * de deep link (`televault://preview/1?name=../../../indice.json`) ou nome de
 * item de mídia — NUNCA pode virar caminho no filesystem: `File(dir, name)`
 * com `..` escapa do cache e o `FileProvider.getUriForFile` lança
 * IllegalArgumentException (crash).
 *
 * Contrato: só basename, allowlist estrita ([A-Za-z0-9À-ÿ ._-()]), sem
 * separadores, sem `..`, sem controle, comprimento limitado. Se nada sobrar,
 * cai no nome padrão.
 */
object SafeName {

    const val DEFAULT = "arquivo-demo"

    private const val MAX_LENGTH = 120

    /** Allowlist: letras (com acento), dígitos, espaço, ponto, sublinhado, traço, parênteses. */
    private val FORBIDDEN = Regex("[^A-Za-z0-9À-ÿ ._\\-()\\[\\]]")

    fun sanitize(raw: String?, fallback: String = DEFAULT): String {
        if (raw.isNullOrBlank()) return fallback
        val basename = raw.substringAfterLast('/').substringAfterLast('\\')
        val cleaned = basename.replace(FORBIDDEN, "_").trim().trim('.').trim()
        if (cleaned.isBlank() || cleaned == "." || cleaned == "..") return fallback
        return cleaned.take(MAX_LENGTH)
    }
}
