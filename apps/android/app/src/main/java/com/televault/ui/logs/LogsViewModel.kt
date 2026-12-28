package com.televault.ui.logs

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.DemoData
import com.televault.ui.model.LogEntry
import com.televault.ui.model.LogLevel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** LogsViewModel — tail em memória, filtros por nível, pausa e busca. */
class LogsViewModel : ViewModel() {

    data class State(
        val logs: List<LogEntry> = DemoData.initialLogs(),
        val levels: Set<LogLevel> = LogLevel.values().toSet(),
        val autoScroll: Boolean = true,
        val paused: Boolean = false,
        val query: String = "",
        val searchActive: Boolean = false,
        val selectedId: Long? = null,
    ) {
        val visible: List<LogEntry>
            get() = logs.filter { log ->
                log.level in levels && (query.isBlank() || log.message.contains(query, ignoreCase = true) || log.tag.contains(query, ignoreCase = true))
            }
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var stream: Job? = null

    init {
        stream = viewModelScope.launch {
            var id = 100L
            while (true) {
                delay(3_500)
                if (_state.value.paused) continue
                _state.update { current ->
                    val entry = LogEntry(
                        id = id++,
                        timestamp = System.currentTimeMillis(),
                        level = listOf(LogLevel.Info, LogLevel.Ok, LogLevel.Info, LogLevel.Warn).random(),
                        tag = listOf("app", "crypto", "network", "files").random(),
                        message = listOf(
                            "Heartbeat do TDLib (dc=2, ping=84ms)",
                            "Índice local persistido (bloco 8.843)",
                            "TransferManager: parte concluída com sucesso",
                            "SyncScheduler: nenhuma alteração remota detectada",
                            "Cache de miniaturas: 128 entradas aquecidas",
                        ).random(),
                        thread = "io-${(0..2).random()}",
                    )
                    current.copy(logs = (current.logs + entry).takeLast(2_000))
                }
            }
        }
    }

    fun toggleLevel(level: LogLevel) {
        _state.update {
            val next = it.levels.toMutableSet()
            if (!next.add(level)) next.remove(level)
            it.copy(levels = next)
        }
    }

    fun selectAllLevels() {
        _state.update { it.copy(levels = LogLevel.values().toSet()) }
    }

    fun setAutoScroll(enabled: Boolean) {
        _state.update { it.copy(autoScroll = enabled, paused = !enabled) }
    }

    fun togglePaused() {
        _state.update { it.copy(paused = !it.paused, autoScroll = it.paused) }
    }

    fun startSearch() = _state.update { it.copy(searchActive = true) }
    fun stopSearch() = _state.update { it.copy(searchActive = false, query = "") }
    fun setQuery(query: String) = _state.update { it.copy(query = query) }

    /** Seleciona uma linha para expandir; tocar de novo (ou outra linha) fecha a anterior. */
    fun select(id: Long?) = _state.update {
        it.copy(selectedId = if (id != null && it.selectedId == id) null else id)
    }

    fun clear() {
        _state.update { it.copy(logs = emptyList()) }
    }

    fun exportText(): String {
        val visible = _state.value.visible
        return buildString {
            appendLine("# TeleVault logs — ${System.currentTimeMillis()}")
            visible.forEach { log ->
                appendLine("${log.timestamp} [${log.level}] (${log.thread}) ${log.tag}: ${log.message}")
            }
        }
    }

    override fun onCleared() {
        stream?.cancel()
        super.onCleared()
    }
}
