package com.televault.ui.drive

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ViewList
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Archive
import androidx.compose.material.icons.filled.Audiotrack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.DriveFileMove
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.InsertDriveFile
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.PictureAsPdf
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Sort
import androidx.compose.material.icons.filled.Upload
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import com.televault.ui.components.DemoFileActions
import com.televault.ui.components.InfoRow
import com.televault.ui.components.formatDate
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.televault.ui.components.TeleVaultAdaptiveScaffold
import com.televault.ui.components.ButtonVariant
import com.televault.ui.components.EmptyState
import com.televault.ui.components.SkeletonCard
import com.televault.ui.components.TeleVaultButton
import com.televault.ui.components.TeleVaultFilterChip
import com.televault.ui.components.TeleVaultTextField
import com.televault.ui.components.TeleVaultTopBar
import com.televault.ui.components.formatBytes
import com.televault.ui.components.formatDate
import com.televault.ui.model.DriveItem
import com.televault.ui.model.DriveKind
import com.televault.ui.theme.TeleVaultColors
import com.televault.ui.theme.TeleVaultShapes
import com.televault.ui.theme.TeleVaultSpacing
import com.televault.ui.theme.TeleVaultTypography

/**
 * A1: flag do drawer derivada do estado real. Fechado por gesto/scrim
 * (`currentValue == Closed`) sempre zera o pedido de abertura.
 */
internal fun syncDrawerRequest(requested: Boolean, currentValue: androidx.compose.material3.DrawerValue): Boolean =
    if (currentValue == androidx.compose.material3.DrawerValue.Closed) false else requested

/** msgId estável derivado do id do item (mesmo cálculo do preview demo). */
internal fun driveMsgIdFor(item: DriveItem): Long = (item.id.hashCode().toLong() and 0xffffff) + 1

/**
 * 03 — DriveScreen. Spec: 03-DriveScreen Spec.
 * Árvore lateral, grid/lista, breadcrumbs, busca, seleção e menu contextual.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DriveScreen(
    onOpenFolder: (String) -> Unit,
    onOpenPreview: (Long, String, String) -> Unit,
    onNavigate: (String) -> Unit,
    initialPath: String = "",
    viewModel: DriveViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val context = LocalContext.current
    val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
    val screenWidth = LocalConfiguration.current.screenWidthDp.dp
    val compactLayout = screenWidth < TeleVaultSpacing.BreakpointCompact
    var showNewFolder by rememberSaveable { mutableStateOf(false) }
    var showSort by rememberSaveable { mutableStateOf(false) }
    var pendingDelete by rememberSaveable { mutableStateOf(false) }
    // Drawer da árvore no compacto (<600dp): acessível pelo ícone de árvore da topbar.
    var showTreeDrawer by rememberSaveable { mutableStateOf(false) }
    val drawerState = androidx.compose.material3.rememberDrawerState(
        androidx.compose.material3.DrawerValue.Closed,
    )
    // A1: o pedido de abrir o drawer e o estado real vivem sincronizados —
    // fechar por gesto/scrim (currentValue == Closed) zera a flag.
    LaunchedEffect(showTreeDrawer) {
        if (showTreeDrawer) drawerState.open()
    }
    LaunchedEffect(drawerState.currentValue) {
        showTreeDrawer = syncDrawerRequest(showTreeDrawer, drawerState.currentValue)
    }

    LaunchedEffect(initialPath) {
        if (initialPath != state.path) viewModel.navigateTo(initialPath)
    }
    LaunchedEffect(state.toast) {
        state.toast?.let {
            snackbar.showSnackbar(it)
            viewModel.consumeToast()
        }
    }

    val items = remember(state.items, state.query, state.sort) { viewModel.visibleItems() }

    fun copyLink(item: DriveItem) {
        val msgId = driveMsgIdFor(item)
        clipboard.setText(
            androidx.compose.ui.text.AnnotatedString(
                // A4: name vai URL-encoded (encodeRouteSegment) — `&`, `?`, `#`,
                // espaço e acento não quebram a query do deep link.
                com.televault.ui.navigation.previewDeepLink(msgId, item.name),
            ),
        )
        viewModel.showToast("Link copiado: ${item.name}")
    }

    /** Callbacks do menu contextual completo (8 ações, deltas §4). */
    fun moveItem(item: DriveItem, targetPath: String) = viewModel.move(item, targetPath)
    fun newSubfolder(item: DriveItem, name: String) = viewModel.createSubfolder(item, name)

    androidx.compose.material3.ModalNavigationDrawer(
        drawerState = drawerState,
        gesturesEnabled = compactLayout,
        drawerContent = {
            if (compactLayout) {
                androidx.compose.material3.ModalDrawerSheet(
                    drawerContainerColor = TeleVaultColors.Tonal1,
                    modifier = Modifier.width(240.dp),
                ) {
                    FolderTree(
                        rootItems = state.rootFolders,
                        currentPath = state.path,
                        expanded = state.expandedFolders,
                        onToggle = viewModel::toggleFolderExpanded,
                        onSelect = { name ->
                            viewModel.navigateTo(name)
                            showTreeDrawer = false
                        },
                        width = 240.dp,
                        compact = false,
                    )
                }
            }
        },
    ) {
    TeleVaultAdaptiveScaffold(
        currentRoute = "drive",
        onNavigate = onNavigate,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            DriveTopBar(
                state = state,
                sortMenuOpen = showSort,
                onOpenSort = { showSort = true },
                onCloseSort = { showSort = false },
                onSort = { viewModel.setSort(it) },
                onBack = { viewModel.back() },
                onToggleView = viewModel::toggleViewMode,
                onSearch = viewModel::startSearch,
                onStopSearch = viewModel::stopSearch,
                onQuery = viewModel::setQuery,
                onClearSelection = viewModel::clearSelection,
                onDelete = { pendingDelete = true },
                showTree = compactLayout,
                onOpenTree = { showTreeDrawer = true },
            )
        },
        floatingActionButton = {
            if (!state.inSelection && !state.searchActive) {
                androidx.compose.material3.ExtendedFloatingActionButton(
                    onClick = { showNewFolder = true },
                    icon = { Icon(Icons.Default.Add, contentDescription = null) },
                    text = { Text("Nova pasta", style = TeleVaultTypography.LabelLarge) },
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                )
            }
        },
    ) { padding ->
        Box(modifier = Modifier.fillMaxSize().padding(padding)) {
            val expanded = screenWidth >= 840.dp
            val showRail = screenWidth >= 600.dp
            Row(modifier = Modifier.fillMaxSize()) {
                if (showRail) {
                    FolderTree(
                        rootItems = state.rootFolders,
                        currentPath = state.path,
                        expanded = state.expandedFolders,
                        onToggle = viewModel::toggleFolderExpanded,
                        onSelect = { name -> viewModel.navigateTo(name) },
                        // Rail medium 72dp (deltas §4); expanded mantem 280dp.
                        width = if (expanded) 280.dp else 72.dp,
                        compact = !expanded,
                    )
                    androidx.compose.material3.VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }

                Column(modifier = Modifier.weight(1f).fillMaxHeight()) {
                    if (state.searchActive) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            com.televault.ui.components.SearchField(
                                query = state.query,
                                onQueryChange = viewModel::setQuery,
                                onClose = viewModel::stopSearch,
                                placeholder = "Buscar em ${if (state.isRoot) "Início" else state.path}",
                            )
                        }
                    } else {
                        Breadcrumbs(state.breadcrumbs) { index -> viewModel.navigateCrumb(index) }
                    }

                    PullToRefreshBox(
                        isRefreshing = state.refreshing,
                        onRefresh = viewModel::refresh,
                        modifier = Modifier.fillMaxSize(),
                    ) {
                    when {
                        state.loading -> Column(
                            modifier = Modifier.fillMaxSize().padding(TeleVaultSpacing.ScreenPadding),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            repeat(5) { SkeletonCard() }
                        }

                        items.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            if (state.query.isNotBlank()) {
                                EmptyState(
                                    icon = Icons.Default.Search,
                                    title = "Nenhum resultado",
                                    description = "Nada encontrado para \"${state.query}\".",
                                )
                            } else {
                                EmptyState(
                                    icon = Icons.Default.FolderOpen,
                                    title = if (state.isRoot) "Nenhum arquivo" else "Pasta vazia",
                                    description = "Envie arquivos ou crie uma pasta para começar.",
                                    actionLabel = "Nova pasta",
                                    onAction = { showNewFolder = true },
                                )
                            }
                        }

                        state.viewMode == DriveViewModel.ViewMode.Grid -> DriveGrid(
                            items = items,
                            selected = state.selectedIds,
                            // FAB sobrepoe o conteudo por desenho do Scaffold; reserva
                            // o espaco dele (56dp + 16dp) p/ o ultimo item nao ficar sob o FAB.
                            bottomReserveDp = if (!state.inSelection && !state.searchActive) 72.dp else 0.dp,
                            columns = when {
                                screenWidth >= 840.dp -> 4
                                screenWidth >= 600.dp -> 3
                                else -> 2
                            },
                            onClick = { item ->
                                if (state.inSelection) viewModel.toggleSelection(item.id)
                                else handleOpen(item, viewModel, onOpenFolder, onOpenPreview)
                            },
                            onLongClick = { item -> viewModel.startSelection(item.id) },
                            onRename = { item, name -> viewModel.rename(item, name) },
                            onDelete = { viewModel.startSelection(it.id); pendingDelete = true },
                            onToggleSelect = { viewModel.toggleSelection(it.id) },
                            onOpenItem = { item ->
                                if (state.inSelection) viewModel.toggleSelection(item.id)
                                else handleOpen(item, viewModel, onOpenFolder, onOpenPreview)
                            },
                            onDownloadItem = { item ->
                                val file = DemoFileActions.writeDemoFile(context, item.name, item.mimeType)
                                DemoFileActions.download(context, file)
                                viewModel.showToast("Download concluído: ${item.name}")
                            },
                            onShareItem = { item ->
                                val file = DemoFileActions.writeDemoFile(context, item.name, item.mimeType)
                                DemoFileActions.share(context, file, item.mimeType)
                            },
                            onMoveItem = { item, target -> moveItem(item, target) },
                            onCopyLinkItem = { item -> copyLink(item) },
                            onNewSubfolderItem = { item, name -> newSubfolder(item, name) },
                            scrollResetKey = state.path + "|" + state.query + "|" + state.sort,
                            rootFolders = state.rootFolders,
                        )

                        else -> DriveList(
                            items = items,
                            selected = state.selectedIds,
                            bottomReserveDp = if (!state.inSelection && !state.searchActive) 72.dp else 0.dp,
                            onClick = { item ->
                                if (state.inSelection) viewModel.toggleSelection(item.id)
                                else handleOpen(item, viewModel, onOpenFolder, onOpenPreview)
                            },
                            onLongClick = { item -> viewModel.startSelection(item.id) },
                            onRename = { item, name -> viewModel.rename(item, name) },
                            onDelete = { viewModel.startSelection(it.id); pendingDelete = true },
                            onToggleSelect = { viewModel.toggleSelection(it.id) },
                            onOpenItem = { item ->
                                if (state.inSelection) viewModel.toggleSelection(item.id)
                                else handleOpen(item, viewModel, onOpenFolder, onOpenPreview)
                            },
                            onDownloadItem = { item ->
                                val file = DemoFileActions.writeDemoFile(context, item.name, item.mimeType)
                                DemoFileActions.download(context, file)
                                viewModel.showToast("Download concluído: ${item.name}")
                            },
                            onShareItem = { item ->
                                val file = DemoFileActions.writeDemoFile(context, item.name, item.mimeType)
                                DemoFileActions.share(context, file, item.mimeType)
                            },
                            onMoveItem = { item, target -> moveItem(item, target) },
                            onCopyLinkItem = { item -> copyLink(item) },
                            onNewSubfolderItem = { item, name -> newSubfolder(item, name) },
                            scrollResetKey = state.path + "|" + state.query + "|" + state.sort,
                            rootFolders = state.rootFolders,
                        )
                    }
                    }
                }
            }
        }
    }
    }

    if (showNewFolder) {
        TextPromptDialog(
            title = "Nova pasta",
            label = "Nome da pasta",
            initial = "",
            confirmLabel = "Criar",
            onDismiss = { showNewFolder = false },
            onConfirm = { name ->
                showNewFolder = false
                viewModel.createFolder(name)
            },
        )
    }

    if (pendingDelete) {
        AlertDialog(
            onDismissRequest = { pendingDelete = false },
            title = { Text("Apagar ${state.selectedIds.size} item(ns)?") },
            text = { Text("Os itens vão para a lixeira do Telegram e podem ser restaurados por 5s.") },
            confirmButton = {
                TextButton(onClick = { pendingDelete = false; viewModel.deleteSelected() }) {
                    Text("Apagar", color = TeleVaultColors.Error)
                }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = false }) { Text("Cancelar") } },
            containerColor = TeleVaultColors.Surface,
            shape = TeleVaultShapes.Medium,
        )
    }
}

private fun handleOpen(
    item: DriveItem,
    viewModel: DriveViewModel,
    onOpenFolder: (String) -> Unit,
    onOpenPreview: (Long, String, String) -> Unit,
) {
    if (item.kind == DriveKind.Folder) {
        val path = if (viewModel.state.value.path.isBlank()) item.name else "${viewModel.state.value.path}/${item.name}"
        onOpenFolder(path)
    } else {
        val msgId = (item.id.hashCode().toLong() and 0xffffff) + 1
        onOpenPreview(msgId, item.name, item.mimeType)
    }
}

@Composable
private fun DriveTopBar(
    state: DriveViewModel.State,
    sortMenuOpen: Boolean,
    onOpenSort: () -> Unit,
    onCloseSort: () -> Unit,
    onSort: (DriveViewModel.SortMode) -> Unit,
    onBack: () -> Unit,
    onToggleView: () -> Unit,
    onSearch: () -> Unit,
    onStopSearch: () -> Unit,
    onQuery: (String) -> Unit,
    onClearSelection: () -> Unit,
    onDelete: () -> Unit,
    showTree: Boolean,
    onOpenTree: () -> Unit,
) {
    if (state.inSelection) {
        TeleVaultTopBar(
            title = "${state.selectedIds.size} selecionado(s)",
            onBack = onClearSelection,
            actions = {
                IconButton(onClick = onDelete) { Icon(Icons.Default.Delete, contentDescription = "Apagar", tint = TeleVaultColors.Error) }
                IconButton(onClick = {}) { Icon(Icons.Default.DriveFileMove, contentDescription = "Mover") }
                IconButton(onClick = {}) { Icon(Icons.Default.Download, contentDescription = "Baixar") }
            },
        )
        return
    }
    TeleVaultTopBar(
        title = if (state.isRoot) "Drive" else state.breadcrumbs.last(),
        subtitle = if (state.isRoot) "Cofre criptografado" else state.path,
        onBack = if (state.isRoot) null else onBack,
        actions = {
            // Compacto: árvore no drawer (deltas §4 — ícone de árvore na topbar).
            if (showTree) {
                IconButton(onClick = onOpenTree) {
                    Icon(Icons.Default.AccountTree, contentDescription = "Árvore de pastas")
                }
            }
            IconButton(onClick = onSearch) { Icon(Icons.Default.Search, contentDescription = "Buscar") }
            IconButton(onClick = onToggleView) {
                Icon(
                    if (state.viewMode == DriveViewModel.ViewMode.Grid) Icons.AutoMirrored.Filled.ViewList else Icons.Default.GridView,
                    contentDescription = "Alternar visualização",
                )
            }
            Box {
                IconButton(onClick = onOpenSort) { Icon(Icons.Default.Sort, contentDescription = "Ordenar") }
                DropdownMenu(expanded = sortMenuOpen, onDismissRequest = onCloseSort) {
                    SortOption("Nome (A-Z)", DriveViewModel.SortMode.NameAsc, state.sort, onSort, onCloseSort)
                    SortOption("Nome (Z-A)", DriveViewModel.SortMode.NameDesc, state.sort, onSort, onCloseSort)
                    SortOption("Tamanho (maior)", DriveViewModel.SortMode.SizeDesc, state.sort, onSort, onCloseSort)
                    SortOption("Tamanho (menor)", DriveViewModel.SortMode.SizeAsc, state.sort, onSort, onCloseSort)
                    SortOption("Data (recente)", DriveViewModel.SortMode.DateDesc, state.sort, onSort, onCloseSort)
                    SortOption("Data (antiga)", DriveViewModel.SortMode.DateAsc, state.sort, onSort, onCloseSort)
                }
            }
        },
    )
}

@Composable
private fun SortOption(
    label: String,
    mode: DriveViewModel.SortMode,
    current: DriveViewModel.SortMode,
    onSort: (DriveViewModel.SortMode) -> Unit,
    onClose: () -> Unit,
) {
    DropdownMenuItem(
        text = { Text(label, style = TeleVaultTypography.BodyMedium) },
        onClick = { onSort(mode); onClose() },
        trailingIcon = { if (current == mode) Icon(Icons.Default.Check, contentDescription = null) },
    )
}

@Composable
private fun Breadcrumbs(crumbs: List<String>, onNavigate: (Int) -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = TeleVaultSpacing.ScreenPadding, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        crumbs.forEachIndexed { index, crumb ->
            val isLast = index == crumbs.lastIndex
            TextButton(onClick = { if (!isLast) onNavigate(index) }, enabled = !isLast) {
                Text(
                    text = crumb,
                    style = TeleVaultTypography.LabelMedium,
                    color = if (isLast) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.primary,
                )
            }
            if (!isLast) Icon(Icons.Default.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp))
        }
    }
}

@Composable
private fun FolderTree(
    rootItems: List<DriveItem>,
    currentPath: String,
    expanded: Set<String>,
    onToggle: (String) -> Unit,
    onSelect: (String) -> Unit,
    width: androidx.compose.ui.unit.Dp,
    compact: Boolean,
) {
    Column(
        modifier = Modifier
            .width(width)
            .fillMaxHeight()
            .background(TeleVaultColors.Tonal1)
            .verticalScroll(rememberScrollState())
            .padding(vertical = 8.dp),
    ) {
        TreeRow(
            icon = Icons.Default.Folder,
            label = "Início",
            selected = currentPath.isBlank(),
            compact = compact,
            onClick = { onSelect("") },
        )
        rootItems.filter { it.kind == DriveKind.Folder }.forEach { folder ->
            TreeRow(
                icon = if (expanded.contains(folder.id)) Icons.Default.FolderOpen else Icons.Default.Folder,
                label = folder.name,
                selected = currentPath == folder.name,
                compact = compact,
                badge = folder.childCount,
                onClick = { onSelect(folder.name) },
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TreeRow(
    icon: ImageVector,
    label: String,
    selected: Boolean,
    compact: Boolean,
    onClick: () -> Unit,
    badge: Int? = null,
) {
    val tint = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
    val labelColor = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    val background = if (selected) MaterialTheme.colorScheme.primary.copy(alpha = 0.10f) else Color.Transparent
    if (compact) {
        // Rail 72dp: ícone 22dp + label mono abaixo (deltas §4).
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 2.dp)
                .clip(TeleVaultShapes.Small)
                .background(background)
                .combinedClickable(onClick = onClick, onLongClick = {})
                .padding(vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp))
            Text(
                text = label,
                style = TeleVaultTypography.MonoSmall,
                color = labelColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        return
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TeleVaultShapes.Small)
            .background(background)
            .combinedClickable(onClick = onClick, onLongClick = {})
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp))
        Text(
            text = label,
            style = TeleVaultTypography.BodyMedium,
            color = labelColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (badge != null) {
            Text(badge.toString(), style = TeleVaultTypography.MonoSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DriveGrid(
    items: List<DriveItem>,
    selected: Set<String>,
    bottomReserveDp: androidx.compose.ui.unit.Dp = 0.dp,
    columns: Int,
    onClick: (DriveItem) -> Unit,
    onLongClick: (DriveItem) -> Unit,
    onRename: (DriveItem, String) -> Unit,
    onDelete: (DriveItem) -> Unit,
    onToggleSelect: (DriveItem) -> Unit,
    onOpenItem: (DriveItem) -> Unit,
    onDownloadItem: (DriveItem) -> Unit,
    onShareItem: (DriveItem) -> Unit,
    onMoveItem: (DriveItem, String) -> Unit,
    onCopyLinkItem: (DriveItem) -> Unit,
    onNewSubfolderItem: (DriveItem, String) -> Unit,
    scrollResetKey: String,
    rootFolders: List<DriveItem> = emptyList(),
) {
    val gridState = rememberLazyGridState()
    LaunchedEffect(scrollResetKey) {
        if (items.isNotEmpty()) gridState.scrollToItem(0)
    }
    LazyVerticalGrid(
        state = gridState,
        columns = GridCells.Fixed(columns),
        // ponytail: reserva inferior p/ FAB; subir p/ Scaffold PaddingValues quando
        // o chrome centralizar a reserva (hoje so o Drive tem FAB).
        contentPadding = PaddingValues(
            start = TeleVaultSpacing.ScreenPadding,
            top = TeleVaultSpacing.ScreenPadding,
            end = TeleVaultSpacing.ScreenPadding,
            bottom = TeleVaultSpacing.ScreenPadding + bottomReserveDp,
        ),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        items(items, key = { it.id }) { item ->
            GridCard(
                item = item,
                selected = item.id in selected,
                onClick = { onClick(item) },
                onLongClick = { onLongClick(item) },
                onRename = onRename,
                onDelete = onDelete,
                onToggleSelect = { onToggleSelect(item) },
                onOpenItem = onOpenItem,
                onDownloadItem = onDownloadItem,
                onShareItem = onShareItem,
                onMoveItem = onMoveItem,
                onCopyLinkItem = onCopyLinkItem,
                onNewSubfolderItem = onNewSubfolderItem,
                rootFolders = rootFolders,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun GridCard(
    item: DriveItem,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    onRename: (DriveItem, String) -> Unit,
    onDelete: (DriveItem) -> Unit,
    onToggleSelect: () -> Unit,
    onOpenItem: (DriveItem) -> Unit,
    onDownloadItem: (DriveItem) -> Unit,
    onShareItem: (DriveItem) -> Unit,
    onMoveItem: (DriveItem, String) -> Unit,
    onCopyLinkItem: (DriveItem) -> Unit,
    onNewSubfolderItem: (DriveItem, String) -> Unit,
    rootFolders: List<DriveItem> = emptyList(),
) {
    var renameOpen by remember { mutableStateOf(false) }
    var infoOpen by remember { mutableStateOf(false) }
    var moveOpen by remember { mutableStateOf(false) }
    var newSubfolderOpen by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .clip(TeleVaultShapes.Medium)
            .background(if (selected) MaterialTheme.colorScheme.primary.copy(alpha = 0.12f) else TeleVaultColors.Tonal1)
            .border(
                1.dp,
                if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
                TeleVaultShapes.Medium,
            )
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(10.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(1.4f)
                .clip(TeleVaultShapes.Small)
                .background(TeleVaultColors.Tonal2),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                item.icon(),
                contentDescription = null,
                tint = item.tint(),
                modifier = Modifier.size(36.dp),
            )
            Row(
                modifier = Modifier.fillMaxWidth().padding(6.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ItemActionMenu(
                    item = item,
                    // Icone visivel 26dp (tamanho do botao default), alvo de
                    // toque 48dp via size(48dp) no IconButton (sem redesenho).
                    buttonModifier = Modifier.size(48.dp),
                    onOpen = { onOpenItem(item) },
                    onDownload = { onDownloadItem(item) },
                    onShare = { onShareItem(item) },
                    onRename = { renameOpen = true },
                    onMove = { moveOpen = true },
                    onCopyLink = { onCopyLinkItem(item) },
                    onNewSubfolder = { newSubfolderOpen = true },
                    onInfo = { infoOpen = true },
                    onDelete = { onDelete(item) },
                )
                if (selected) {
                    Icon(Icons.Default.Check, contentDescription = "Selecionado", tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Text(item.name, style = TeleVaultTypography.BodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(item.meta(), style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    if (renameOpen) {
        TextPromptDialog(
            title = "Renomear",
            label = "Novo nome",
            initial = item.name,
            confirmLabel = "Salvar",
            onDismiss = { renameOpen = false },
            onConfirm = { renameOpen = false; onRename(item, it) },
        )
    }
    if (infoOpen) {
        ItemInfoDialog(item = item, onDismiss = { infoOpen = false })
    }
    if (moveOpen) {
        MoveDialog(item = item, rootFolders = rootFolders, onDismiss = { moveOpen = false }, onMove = { target -> moveOpen = false; onMoveItem(item, target) })
    }
    if (newSubfolderOpen) {
        TextPromptDialog(
            title = "Nova subpasta",
            label = "Nome da pasta",
            initial = "",
            confirmLabel = "Criar",
            onDismiss = { newSubfolderOpen = false },
            onConfirm = { name -> newSubfolderOpen = false; onNewSubfolderItem(item, name) },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DriveList(
    items: List<DriveItem>,
    selected: Set<String>,
    bottomReserveDp: androidx.compose.ui.unit.Dp = 0.dp,
    onClick: (DriveItem) -> Unit,
    onLongClick: (DriveItem) -> Unit,
    onRename: (DriveItem, String) -> Unit,
    onDelete: (DriveItem) -> Unit,
    onToggleSelect: (DriveItem) -> Unit,
    onOpenItem: (DriveItem) -> Unit,
    onDownloadItem: (DriveItem) -> Unit,
    onShareItem: (DriveItem) -> Unit,
    onMoveItem: (DriveItem, String) -> Unit,
    onCopyLinkItem: (DriveItem) -> Unit,
    onNewSubfolderItem: (DriveItem, String) -> Unit,
    scrollResetKey: String,
    rootFolders: List<DriveItem> = emptyList(),
) {
    val listState = rememberLazyListState()
    LaunchedEffect(scrollResetKey) {
        if (items.isNotEmpty()) listState.scrollToItem(0)
    }
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = TeleVaultSpacing.ScreenPadding,
            top = TeleVaultSpacing.ScreenPadding,
            end = TeleVaultSpacing.ScreenPadding,
            bottom = TeleVaultSpacing.ScreenPadding + bottomReserveDp,
        ),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        items(items, key = { it.id }) { item ->
            ListRow(
                item = item,
                rootFolders = rootFolders,
                selected = item.id in selected,
                onClick = { onClick(item) },
                onLongClick = { onLongClick(item) },
                onRename = onRename,
                onDelete = onDelete,
                onOpenItem = onOpenItem,
                onDownloadItem = onDownloadItem,
                onShareItem = onShareItem,
                onMoveItem = onMoveItem,
                onCopyLinkItem = onCopyLinkItem,
                onNewSubfolderItem = onNewSubfolderItem,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ListRow(
    item: DriveItem,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    onRename: (DriveItem, String) -> Unit,
    onDelete: (DriveItem) -> Unit,
    onOpenItem: (DriveItem) -> Unit,
    onDownloadItem: (DriveItem) -> Unit,
    onShareItem: (DriveItem) -> Unit,
    onMoveItem: (DriveItem, String) -> Unit,
    onCopyLinkItem: (DriveItem) -> Unit,
    onNewSubfolderItem: (DriveItem, String) -> Unit,
    rootFolders: List<DriveItem> = emptyList(),
) {
    var renameOpen by remember { mutableStateOf(false) }
    var infoOpen by remember { mutableStateOf(false) }
    var moveOpen by remember { mutableStateOf(false) }
    var newSubfolderOpen by remember { mutableStateOf(false) }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TeleVaultShapes.Medium)
            .background(if (selected) MaterialTheme.colorScheme.primary.copy(alpha = 0.12f) else TeleVaultColors.Tonal1)
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier.size(40.dp).clip(TeleVaultShapes.Small).background(TeleVaultColors.Tonal2),
            contentAlignment = Alignment.Center,
        ) {
            Icon(item.icon(), contentDescription = null, tint = item.tint(), modifier = Modifier.size(22.dp))
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(item.name, style = TeleVaultTypography.BodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(item.meta(), style = TeleVaultTypography.BodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        ItemActionMenu(
            item = item,
            onOpen = { onOpenItem(item) },
            onDownload = { onDownloadItem(item) },
            onShare = { onShareItem(item) },
            onRename = { renameOpen = true },
            onMove = { moveOpen = true },
            onCopyLink = { onCopyLinkItem(item) },
            onNewSubfolder = { newSubfolderOpen = true },
            onInfo = { infoOpen = true },
            onDelete = { onDelete(item) },
        )
    }
    if (renameOpen) {
        TextPromptDialog(
            title = "Renomear",
            label = "Novo nome",
            initial = item.name,
            confirmLabel = "Salvar",
            onDismiss = { renameOpen = false },
            onConfirm = { renameOpen = false; onRename(item, it) },
        )
    }
    if (infoOpen) {
        ItemInfoDialog(item = item, onDismiss = { infoOpen = false })
    }
    if (moveOpen) {
        MoveDialog(item = item, rootFolders = rootFolders, onDismiss = { moveOpen = false }, onMove = { target -> moveOpen = false; onMoveItem(item, target) })
    }
    if (newSubfolderOpen) {
        TextPromptDialog(
            title = "Nova subpasta",
            label = "Nome da pasta",
            initial = "",
            confirmLabel = "Criar",
            onDismiss = { newSubfolderOpen = false },
            onConfirm = { name -> newSubfolderOpen = false; onNewSubfolderItem(item, name) },
        )
    }
}

/**
 * Menu contextual completo (deltas §4): Abrir, Renomear, Mover, Compartilhar,
 * Baixar, Copiar link, Nova subpasta, Apagar (destrutivo #FFB4AB).
 */
@Composable
private fun ItemActionMenu(
    item: DriveItem,
    onOpen: () -> Unit,
    onDownload: () -> Unit,
    onShare: () -> Unit,
    onRename: () -> Unit,
    onMove: () -> Unit,
    onCopyLink: () -> Unit,
    onNewSubfolder: () -> Unit,
    onInfo: () -> Unit,
    onDelete: () -> Unit,
    buttonModifier: Modifier = Modifier,
) {
    var open by remember { mutableStateOf(false) }
    val isFolder = item.kind == DriveKind.Folder
    Box {
        IconButton(onClick = { open = true }, modifier = buttonModifier) {
            Icon(Icons.Default.MoreVert, contentDescription = "Mais opções")
        }
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            containerColor = TeleVaultColors.Surface,
            shape = TeleVaultShapes.Medium,
        ) {
            MenuItem("Abrir") { open = false; onOpen() }
            MenuItem("Renomear") { open = false; onRename() }
            MenuItem("Mover") { open = false; onMove() }
            if (!isFolder) MenuItem("Compartilhar") { open = false; onShare() }
            if (!isFolder) MenuItem("Baixar") { open = false; onDownload() }
            MenuItem("Copiar link") { open = false; onCopyLink() }
            if (isFolder) MenuItem("Nova subpasta") { open = false; onNewSubfolder() }
            MenuItem("Apagar", danger = true) { open = false; onDelete() }
        }
    }
}

@Composable
private fun MenuItem(label: String, danger: Boolean = false, onClick: () -> Unit) {
    DropdownMenuItem(
        text = {
            Text(
                text = label,
                style = TeleVaultTypography.BodyMedium,
                color = if (danger) TeleVaultColors.Error else TeleVaultColors.OnBackground,
            )
        },
        onClick = onClick,
        modifier = Modifier.heightIn(min = 48.dp),
    )
}

/** Dialog de Mover: escolhe a pasta destino entre as pastas raiz do Drive. */
@Composable
private fun MoveDialog(item: DriveItem, rootFolders: List<DriveItem>, onDismiss: () -> Unit, onMove: (String) -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Mover \"${item.name}\"") },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                listOf("" to "Início").plus(
                    rootFolders
                        .filter { it.kind == DriveKind.Folder }
                        .map { it.name to it.name },
                ).forEach { (path, label) ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clickable { onMove(path) }
                            .padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Default.Folder, contentDescription = null, tint = TeleVaultColors.AccentCyan, modifier = Modifier.size(20.dp))
                        Text(label, style = TeleVaultTypography.BodyMedium, color = TeleVaultColors.OnBackground)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
        containerColor = TeleVaultColors.Surface,
        shape = TeleVaultShapes.Medium,
    )
}

@Composable
private fun ItemInfoDialog(item: DriveItem, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Informações") },
        text = {
            Column {
                InfoRow("Nome", item.name)
                if (item.kind == DriveKind.Folder) {
                    InfoRow("Itens", item.childCount.toString())
                } else {
                    InfoRow("Tamanho", formatBytes(item.sizeBytes))
                    if (item.mimeType.isNotBlank()) InfoRow("Tipo", item.mimeType)
                }
                InfoRow("Modificado", formatDate(item.modifiedAt))
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("OK") }
        },
        containerColor = TeleVaultColors.Surface,
        shape = TeleVaultShapes.Medium,
    )
}

@Composable
fun TextPromptDialog(
    title: String,
    label: String,
    initial: String,
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: (String) -> Unit,
) {
    var value by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { TeleVaultTextField(value = value, onValueChange = { value = it }, label = label) },
        confirmButton = { TextButton(onClick = { onConfirm(value) }, enabled = value.isNotBlank()) { Text(confirmLabel) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
        containerColor = TeleVaultColors.Surface,
        shape = TeleVaultShapes.Medium,
    )
}

private fun DriveItem.meta(): String =
    if (kind == DriveKind.Folder) "$childCount itens • ${formatDate(modifiedAt)}"
    else "${formatBytes(sizeBytes)} • ${formatDate(modifiedAt)}"

private fun DriveItem.icon(): ImageVector = when (kind) {
    DriveKind.Folder -> Icons.Default.Folder
    DriveKind.Image -> Icons.Default.Image
    DriveKind.Video -> Icons.Default.Movie
    DriveKind.Pdf -> Icons.Default.PictureAsPdf
    DriveKind.Audio -> Icons.Default.Audiotrack
    DriveKind.Archive -> Icons.Default.Archive
    DriveKind.Other -> Icons.Default.InsertDriveFile
}

private fun DriveItem.tint(): Color = when (kind) {
    DriveKind.Folder -> TeleVaultColors.AccentCyan
    DriveKind.Image -> TeleVaultColors.AccentMint
    DriveKind.Video -> TeleVaultColors.KindVideo
    DriveKind.Pdf -> TeleVaultColors.Error
    DriveKind.Audio -> TeleVaultColors.KindAudio
    DriveKind.Archive -> TeleVaultColors.NeutralMuted
    DriveKind.Other -> TeleVaultColors.NeutralMuted
}
