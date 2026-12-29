package com.televault.ui.drive

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.DriveItem
import com.televault.ui.model.DriveKind
import com.televault.vault.VaultSession
import com.televault.vault.VaultSessionRegistry
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** DriveViewModel — navegação, busca, seleção e ordenação do Drive. */
class DriveViewModel(
    private val sessionProvider: () -> VaultSession? = { VaultSessionRegistry.current },
    private val portProvider: () -> com.televault.telegram.TelegramPort? = {
        appContextRef?.let { ctx -> com.televault.telegram.TelegramPortFactory.create(ctx) }
    },
    private val autoCreateFolderChannels: () -> Boolean = { true },
) : ViewModel() {

    companion object {
        @Volatile
        var appContextRef: android.content.Context? = null
    }

    private fun session(): VaultSession? = runCatching { sessionProvider() }.getOrNull()

    /** Mapeia nos do indice (path/type/size/mtime) p/ DriveItem. */
    private fun nodesOf(path: String): List<DriveItem> {
        val sess = session() ?: return emptyList()
        val base = if (path.isBlank()) "/" else "/" + path.trim('/')
        return sess.children(base).map { node ->
            val p = node.optString("path")
            DriveItem(
                id = p,
                name = p.substringAfterLast('/').ifBlank { p },
                kind = if (node.optString("type") == "dir") DriveKind.Folder else DriveKind.Other,
                sizeBytes = node.optLong("size"),
                modifiedAt = node.optLong("mtime"),
                childCount = sess.children(p).size,
                mimeType = "",
            )
        }
    }

    enum class SortMode { NameAsc, NameDesc, SizeDesc, SizeAsc, DateDesc, DateAsc }
    enum class ViewMode { Grid, List }

    data class State(
        val path: String = "",
        val items: List<DriveItem> = emptyList(),
        /** Pastas reais da raiz do índice (Fase 3.6: sem DemoData no caminho real). */
        val rootFolders: List<DriveItem> = emptyList(),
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

    private val _state = MutableStateFlow(State(rootFolders = rootFoldersOf()))
    val state: StateFlow<State> = _state.asStateFlow()

    private fun rootFoldersOf(): List<DriveItem> =
        nodesOf("").filter { it.kind == DriveKind.Folder }

    /** Relê a árvore real do índice (pastas da raiz para o drawer/mover). */
    fun refreshFromIndex() {
        _state.update { it.copy(rootFolders = rootFoldersOf()) }
    }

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
            val cached = folderCache.getOrPut(path) { nodesOf(path) }
            _state.update { it.copy(path = path, items = cached, loading = false, rootFolders = rootFoldersOf()) }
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
            folderCache.clear()
            _state.update {
                it.copy(
                    refreshing = false,
                    items = nodesOf(it.path),
                    rootFolders = rootFoldersOf(),
                    toast = "Pasta atualizada",
                )
            }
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
        val parent = _state.value.path
        val full = if (parent.isBlank()) "/$trimmed" else "/$parent/$trimmed"
        val sess = session()
        if (sess != null) {
            runCatching { sess.index.mkdir(full) }
                .onFailure { e ->
                    _state.update { it.copy(error = e.message ?: "Não foi possível criar a pasta") }
                    return
                }
            folderCache.remove(parent)
            val updated = nodesOf(parent)
            _state.update { it.copy(items = updated, toast = "Pasta \"$trimmed\" criada") }
            linkFolderChannel(sess, full, trimmed)
            return
        }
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

    /**
     * Fase 3.3: com `autoCreateFolderChannels` ligado, criar pasta liga um
     * canal novo no Telegram (`FolderChannelManager.ensureChannel`). Sem porta
     * (modo demo) ou com a opção desligada é no-op — a pasta local funciona.
     */
    private fun linkFolderChannel(sess: VaultSession, path: String, title: String) {
        if (!autoCreateFolderChannels()) return
        viewModelScope.launch {
            val port = runCatching { portProvider() }.getOrNull() ?: return@launch
            runCatching {
                com.televault.sync.FolderChannelManager(sess.index, { port }).ensureChannel(path, title)
            }
        }
    }

    fun rename(item: DriveItem, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isBlank()) return
        val sess = session()
        if (sess != null) {
            val parent = _state.value.path
            val from = if (item.id.startsWith("/")) item.id else if (parent.isBlank()) "/${item.id}" else "/$parent/${item.id}"
            val to = if (parent.isBlank()) "/$trimmed" else "/$parent/$trimmed"
            runCatching { sess.index.move(from, to) }
                .onFailure { e ->
                    _state.update { it.copy(error = e.message ?: "Não foi possível renomear") }
                    return
                }
            folderCache.remove(parent)
            _state.update { it.copy(items = nodesOf(parent), toast = "Renomeado para \"$trimmed\"") }
            return
        }
        _state.update {
            val updated = it.items.map { current -> if (current.id == item.id) current.copy(name = trimmed) else current }
            folderCache[it.path] = updated
            it.copy(items = updated, toast = "Renomeado para \"$trimmed\"")
        }
    }

    fun deleteSelected() {
        val sess = session()
        if (sess != null) {
            val parent = _state.value.path
            val base = if (parent.isBlank()) "/" else "/$parent"
            val count = _state.value.selectedIds.size
            _state.value.selectedIds.forEach { id ->
                val from = if (id.startsWith("/")) id else "$base/$id"
                runCatching { sess.index.remove(from) }
            }
            folderCache.remove(parent)
            _state.update {
                it.copy(
                    items = nodesOf(parent),
                    selectedIds = emptySet(),
                    toast = "$count item(ns) removido(s)",
                )
            }
            return
        }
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

    /**
     * Move um item para [targetPath] (pasta destino, vazio = raiz).
     * Espelha [rename]: usa o índice real quando houver sessão e o estado
     * em memória no modo demo.
     */
    fun move(item: DriveItem, targetPath: String) {
        val currentParent = _state.value.path
        val destination = targetPath.trim('/')
        if (destination == currentParent) {
            _state.update { it.copy(toast = "O item já está nesta pasta") }
            return
        }
        // A2: anti-ciclo — pasta não pode ir para si mesma nem para descendente.
        if (item.kind == DriveKind.Folder && isSameOrDescendant(destination, folderPathOf(item, currentParent))) {
            _state.update { it.copy(toast = "Não é possível mover uma pasta para dentro de si") }
            return
        }
        val from = pathOf(item, currentParent)
        val to = if (destination.isBlank()) "/${item.name}" else "/$destination/${item.name}"
        val sess = session()
        if (sess != null) {
            runCatching { sess.index.move(from, to) }
                .onFailure { e ->
                    _state.update { it.copy(error = e.message ?: "Não foi possível mover") }
                    return
                }
            folderCache.remove(currentParent)
            folderCache.remove(destination)
            _state.update {
                it.copy(items = nodesOf(currentParent), toast = "${item.name} movido para ${destination.ifBlank { "Início" }}")
            }
            return
        }
        // Demo: remove da origem E insere na lista cacheada do destino (A2).
        val moved = item.copy(id = to)
        _state.update { state ->
            val remaining = state.items.filterNot { current -> current.id == item.id }
            folderCache[state.path] = remaining
            val destinationItems = (folderCache[destination] ?: nodesOf(destination))
                .filterNot { current -> current.id == moved.id } + moved
            folderCache[destination] = destinationItems
            state.copy(
                items = remaining,
                toast = "${item.name} movido para ${destination.ifBlank { "Início" }}",
            )
        }
    }

    /** Caminho absoluto do item (id absoluto ou relativo à pasta atual). */
    private fun pathOf(item: DriveItem, currentParent: String): String =
        item.id.takeIf { it.startsWith("/") }
            ?: if (currentParent.isBlank()) "/${item.id}" else "/$currentParent/${item.id}"

    /** Caminho da pasta em si (para o anti-ciclo de move). */
    private fun folderPathOf(item: DriveItem, currentParent: String): String {
        if (item.id.startsWith("/")) return item.id
        return if (currentParent.isBlank()) item.name else "$currentParent/${item.name}"
    }

    /**
     * `candidate` é igual ou descendente de `ancestor`? Ambos sem `/` nas pontas.
     * Raiz (`""`) é ancestral de qualquer pasta.
     */
    private fun isSameOrDescendant(candidate: String, ancestor: String): Boolean {
        val c = candidate.trim('/')
        val a = ancestor.trim('/')
        if (c == a) return true
        if (a.isBlank()) return true
        return c.startsWith("$a/")
    }

    /** Cria uma subpasta dentro de [parent] (menu contextual "Nova subpasta"). */
    fun createSubfolder(parent: DriveItem, name: String) {
        val trimmed = name.trim()
        if (trimmed.isBlank()) return
        val parentPath = if (parent.id.startsWith("/")) {
            parent.id.trim('/')
        } else if (_state.value.path.isBlank()) {
            parent.name
        } else {
            "${_state.value.path}/${parent.name}"
        }
        val full = if (parentPath.isBlank()) "/$trimmed" else "/$parentPath/$trimmed"
        val sess = session()
        if (sess != null) {
            runCatching { sess.index.mkdir(full) }
                .onFailure { e ->
                    _state.update { it.copy(error = e.message ?: "Não foi possível criar a pasta") }
                    return
                }
            folderCache.remove(parentPath)
            folderCache.remove(_state.value.path)
            _state.update {
                it.copy(items = nodesOf(it.path), toast = "Pasta \"$trimmed\" criada em ${parent.name}")
            }
            return
        }
        // A3 (demo): a pasta nasce no ALVO (parentPath), não na pasta visível.
        val folder = DriveItem(
            id = if (parentPath.isBlank()) "/$trimmed" else "/$parentPath/$trimmed",
            name = trimmed,
            kind = DriveKind.Folder,
            modifiedAt = System.currentTimeMillis(),
        )
        _state.update { it ->
            val targetItems = (folderCache[parentPath] ?: nodesOf(parentPath))
                .filterNot { current -> current.id == folder.id } + folder
            folderCache[parentPath] = targetItems
            val visibleItems = if (parentPath == it.path) targetItems else it.items
            it.copy(items = visibleItems, toast = "Pasta \"$trimmed\" criada em ${parent.name}")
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
