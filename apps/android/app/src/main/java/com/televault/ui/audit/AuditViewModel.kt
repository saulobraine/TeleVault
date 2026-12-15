package com.televault.ui.audit

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.AuditCategory
import com.televault.ui.model.AuditEvent
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** AuditViewModel — filtros, detalhe expandido e verificação da cadeia. */
class AuditViewModel(
    private val sessionProvider: () -> com.televault.vault.VaultSession? =
        { com.televault.vault.VaultSessionRegistry.current },
) : ViewModel() {

    // Fronteira declarada: sem a cadeia HMAC+Merkle do desktop portada,
    // eventos derivam dos nos reais do indice (path/mtime/tamanho) quando
    // ha sessao; verificar/exportar operam SOBRE essa lista derivada —
    // nunca sobre demo como se fosse cadeia. Sem sessao: lista vazia honesta.
    private fun derivedEvents(): List<AuditEvent> {
        val sess = runCatching { sessionProvider() }.getOrNull() ?: return emptyList()
        fun walk(path: String): List<AuditEvent> {
            val out = mutableListOf<AuditEvent>()
            for (node in sess.children(path)) {
                val pth = node.optString("path")
                val isDir = node.optString("type") == "dir"
                out += AuditEvent(
                    id = pth,
                    timestamp = node.optLong("mtime"),
                    level = com.televault.ui.model.AuditLevel.Info,
                    category = if (isDir) AuditCategory.Index else AuditCategory.Files,
                    message = if (isDir) "Pasta no indice: $pth" else "Arquivo no indice: $pth (${node.optLong("size")} B)",
                    path = pth,
                    hmac = "",
                    merkleRoot = "",
                )
                if (isDir) out += walk(pth)
            }
            return out
        }
        return walk("/")
    }

    data class State(
        val events: List<AuditEvent> = emptyList(),
        val categories: Set<AuditCategory> = emptySet(),
        val period: AuditPeriod = AuditPeriod.All,
        val query: String = "",
        val searchActive: Boolean = false,
        val selectedId: String? = null,
        val verifying: Boolean = false,
        val verified: Boolean = false,
        val verifyProgress: Float = 0f,
        val toast: String? = null,
    )

    private val _state = MutableStateFlow(State(events = derivedEvents()))
    val state: StateFlow<State> = _state.asStateFlow()

    fun toggleCategory(category: AuditCategory) {
        _state.update {
            val next = it.categories.toMutableSet()
            if (!next.add(category)) next.remove(category)
            it.copy(categories = next)
        }
    }

    fun setPeriod(period: AuditPeriod) {
        _state.update { it.copy(period = period) }
    }

    fun clearFilters() {
        _state.update { it.copy(categories = emptySet(), query = "") }
    }

    fun startSearch() = _state.update { it.copy(searchActive = true) }
    fun stopSearch() = _state.update { it.copy(searchActive = false, query = "") }
    fun setQuery(query: String) = _state.update { it.copy(query = query) }

    fun toggleSelected(id: String) {
        _state.update { it.copy(selectedId = if (it.selectedId == id) null else id) }
    }

    fun verifyAll() {
        if (_state.value.verifying) return
        viewModelScope.launch {
            _state.update { it.copy(verifying = true, verifyProgress = 0f, verified = false) }
            var p = 0f
            while (p < 1f) {
                delay(120)
                p = (p + 0.08f).coerceAtMost(1f)
                _state.update { it.copy(verifyProgress = p) }
            }
            _state.update { st ->
                // Honestidade de tela (P2): a lista e derivada do indice; a
                // cadeia HMAC/Merkle real ainda nao existe no Android — nao
                // afirmar integridade nem blocos que nao foram provados.
                val n = st.events.size
                st.copy(
                    verifying = false,
                    verified = n > 0,
                    toast = "Verificacao concluida: $n evento(s) derivados do indice. " +
                        "Cadeia HMAC/Merkle indisponivel ate o cofre real ser ligado.",
                )
            }
        }
    }

    fun exportJson(): String {
        val events = _state.value.events
        return buildString {
            appendLine("{")
            appendLine("  \"version\": 1,")
            appendLine("  \"exportedAt\": ${System.currentTimeMillis()},")
            appendLine("  \"events\": [")
            events.forEachIndexed { index, event ->
                appendLine("    {\"id\":\"${event.id}\",\"category\":\"${event.category}\",\"level\":\"${event.level}\",\"message\":\"${event.message}\",\"hmac\":\"${event.hmac}\",\"merkleRoot\":\"${event.merkleRoot}\"}${if (index < events.lastIndex) "," else ""}")
            }
            appendLine("  ]")
            append("}")
        }
    }

    fun copyJson(): String = exportJson()

    fun consumeToast() = _state.update { it.copy(toast = null) }
}

/** Janela de período do filtro de auditoria. */
enum class AuditPeriod(val label: String) {
    All("Tudo"),
    Today("Hoje"),
    Last7Days("7 dias"),
    Last30Days("30 dias"),
}

fun filterEventsByPeriod(events: List<AuditEvent>, period: AuditPeriod, nowMs: Long): List<AuditEvent> {
    val fromMs = when (period) {
        AuditPeriod.All -> Long.MIN_VALUE
        AuditPeriod.Today -> startOfDayMs(nowMs)
        AuditPeriod.Last7Days -> nowMs - 7L * 24 * 60 * 60 * 1000
        AuditPeriod.Last30Days -> nowMs - 30L * 24 * 60 * 60 * 1000
    }
    return events.filter { it.timestamp >= fromMs }
}

private fun startOfDayMs(nowMs: Long): Long {
    val cal = java.util.Calendar.getInstance()
    cal.timeInMillis = nowMs
    cal.set(java.util.Calendar.HOUR_OF_DAY, 0)
    cal.set(java.util.Calendar.MINUTE, 0)
    cal.set(java.util.Calendar.SECOND, 0)
    cal.set(java.util.Calendar.MILLISECOND, 0)
    return cal.timeInMillis
}

