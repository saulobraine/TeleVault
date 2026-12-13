package com.televault.ui.drive

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.DemoData
import com.televault.ui.model.DriveItem
import com.televault.ui.model.DriveKind
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** DriveViewModel — navegação, busca, seleção e ordenação do Drive. */
class DriveViewModel : ViewModel() {

    enum class SortMode { NameAsc, NameDesc, SizeDesc, SizeAsc, DateDesc, DateAsc }
    enum class ViewMode { Grid, List }

    data class State(
        val path: String = "",
        val items: List<DriveItem> = DemoData.rootItems,
        val loading: Boolean = false,
        val refreshing: Boolean = false,
        val query: String = "",
        val searchActive: Boolean = false,
        val viewMode: ViewMode = ViewMode.Grid,
        val sort: SortMode = SortMode.NameAsc,
        val selectedIds: Set<String> = emptySet(),
        val expandedFolders: Set<String> = emptySet(),
        val error: String? = null,
        val toast: String? = null,
    ) {
        val isRoot: Boolean get() = path.isBlank()
        val inSelection: Boolean get() = selectedIds.isNotEmpty()
        val breadcrumbs: List<String>
            get() = if (path.isBlank()) listOf("Início") else listOf("Início") + path.split("/").filter { it.isNotBlank() }
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    // Teto de sessao (classe freeze): cache LRU de pastas visitadas.
    // Semantica: navegacao repete paths recentes; alem de 32 pastas o mais
    // antigo evicta (DemoData.itemsFor reconstrói no proximo navigateTo).
    private val folderCache = object : LinkedHashMap<String, List<DriveItem>>(16, 0.75f, true) {
        override fun removeEldestEntry(
            eldest: MutableMap.MutableEntry<String, List<DriveItem>>?,
        ): Boolean = size > 32
    }

    fun openFolder(folder: DriveItem) {
        if (folder.kind != DriveKind.Folder) return
        val newPath = if (_state.value.path.isBlank()) folder.name else "${_state.value.path}/${folder.name}"
        navigateTo(newPath)
    }

    fun navigateTo(path: String) {
        _state.update { it.copy(loading = true, query = "", searchActive = false, selectedIds = emptySet()) }
        viewModelScope.launch {
            delay(350)
            val cached = folderCache[path] ?: DemoData.itemsFor(path)
            _state.update { it.copy(path = path, items = cached, loading = false) }
        }
    }

    fun navigateCrumb(index: Int) {
        val parts = _state.value.path.split("/").filter { it.isNotBlank() }
        val target = parts.take(index).joinToString("/")
        navigateTo(target)
    }

    fun back(): Boolean {
        val parts = _state.value.path.split("/").filter { it.isNotBlank() }
        if (parts.isEmpty()) return false
        navigateTo(parts.dropLast(1).joinToString("/"))
        return true
    }

    fun refresh() {
        if (_state.value.refreshing) return
        viewModelScope.launch {
            _state.update { it.copy(refreshing = true) }
            delay(900)
            _state.update { it.copy(refreshing = false, toast = "Pasta atualizada") }
        }
    }

    fun startSearch() {
        _state.update { it.copy(searchActive = true) }
    }

    fun stopSearch() {
        _state.update { it.copy(searchActive = false, query = "") }
    }

    fun setQuery(query: String) {
        _state.update { it.copy(query = query) }
    }

    fun toggleViewMode() {
        _state.update {
            it.copy(viewMode = if (it.viewMode == ViewMode.Grid) ViewMode.List else ViewMode.Grid)
        }
    }

    fun setSort(sort: SortMode) {
        _state.update { it.copy(sort = sort) }
    }

    fun toggleSelection(id: String) {
        _state.update {
            val next = it.selectedIds.toMutableSet()
            if (!next.add(id)) next.remove(id)
            it.copy(selectedIds = next)
        }
    }

    fun startSelection(id: String) {
        _state.update { it.copy(selectedIds = setOf(id)) }
    }

    fun clearSelection() {
        _state.update { it.copy(selectedIds = emptySet()) }
    }

    fun createFolder(name: String) {
        val trimmed = name.trim()
        if (trimmed.isBlank()) return
        val newItem = DriveItem(
            id = "new-${System.currentTimeMillis()}",
            name = trimmed,
            kind = DriveKind.Folder,
            modifiedAt = System.currentTimeMillis(),
        )
        _state.update {
            val updated = it.items + newItem
            folderCache[it.path] = updated
            it.copy(items = updated, toast = "Pasta \"$trimmed\" criada")
        }
    }

    fun rename(item: DriveItem, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isBlank()) return
        _state.update {
            val updated = it.items.map { current -> if (current.id == item.id) current.copy(name = trimmed) else current }
            folderCache[it.path] = updated
            it.copy(items = updated, toast = "Renomeado para \"$trimmed\"")
        }
    }

    fun deleteSelected() {
        _state.update {
            val remaining = it.items.filterNot { item -> item.id in it.selectedIds }
            folderCache[it.path] = remaining
            it.copy(
                items = remaining,
                selectedIds = emptySet(),
                toast = "${it.selectedIds.size} item(ns) removido(s)",
            )
        }
    }

    fun toggleFolderExpanded(id: String) {
        _state.update {
            val next = it.expandedFolders.toMutableSet()
            if (!next.add(id)) next.remove(id)
            it.copy(expandedFolders = next)
        }
    }

    fun showToast(message: String) {
        _state.update { it.copy(toast = message) }
    }

    fun consumeToast() {
        _state.update { it.copy(toast = null) }
    }

    fun visibleItems(): List<DriveItem> {
        val s = _state.value
        val filtered = if (s.query.isBlank()) s.items else {
            val q = s.query.lowercase()
            s.items.filter { it.name.lowercase().contains(q) }
        }
        return when (s.sort) {
            SortMode.NameAsc -> filtered.sortedBy { it.name.lowercase() }
            SortMode.NameDesc -> filtered.sortedByDescending { it.name.lowercase() }
            SortMode.SizeDesc -> filtered.sortedByDescending { it.sizeBytes }
            SortMode.SizeAsc -> filtered.sortedBy { it.sizeBytes }
            SortMode.DateDesc -> filtered.sortedByDescending { it.modifiedAt }
            SortMode.DateAsc -> filtered.sortedBy { it.modifiedAt }
        }.sortedByDescending { it.kind == DriveKind.Folder }
    }
}
