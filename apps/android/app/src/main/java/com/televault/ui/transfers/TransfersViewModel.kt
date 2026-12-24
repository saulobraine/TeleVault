package com.televault.ui.transfers

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.telegram.TelegramPort
import com.televault.transfers.TransferExecutor
import com.televault.transfers.TransferJob
import com.televault.transfers.TransferPhase
import com.televault.transfers.TransferQueuePolicy
import com.televault.ui.model.TransferDirection
import com.televault.ui.model.TransferItem
import com.televault.ui.model.TransferPhaseUi
import com.televault.ui.model.TransferStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * TransfersViewModel — fila real da sessao (P0-1).
 *
 * Substitui o ticker demo: cada job roda em [TransferExecutor] (criptografa
 * por blocos -> uploadPart -> sendMedia; download via downloadFile).
 * Abas: Enviando = uploads Encrypting+Sending (criptografando FORA);
 * Baixando = downloads Sending; Concluidos = Completed; Erros = Failed
 * com causa (sucesso nunca nela). Historico terminal com teto
 * [TransferQueuePolicy.HISTORY_CAP] via reconciliacao por chave estavel.
 */
class TransfersViewModel(
    // Defaults reais (P0-2): porta da factory + chave da sessao desbloqueada
    // (so memoria; null quando demo/bloqueada -> jobs ficam Queued honestos).
    portProvider: (() -> TelegramPort?)? = null,
    masterKeyProvider: (() -> ByteArray?)? = null,
) : ViewModel() {

    private val portProvider: () -> TelegramPort? = portProvider ?: {
        val ctx = appContextRef
        if (ctx == null) null else com.televault.telegram.TelegramPortFactory.create(ctx)
    }
    private val masterKeyProvider: () -> ByteArray? = masterKeyProvider ?: {
        com.televault.vault.VaultSessionRegistry.current?.masterKeyForTransfer()
    }

    companion object {
        @Volatile
        var appContextRef: android.content.Context? = null
    }

    data class State(
        val tab: Int = 0,
        // Fase 3.6: a fila real começa vazia (sem DemoData no caminho real).
        val transfers: List<TransferItem> = emptyList(),
        val expandedId: String? = null,
        val toast: String? = null,
        /** Último item removido por swipe — habilita o "Desfeito" (5s). */
        val removed: TransferItem? = null,
    ) {
        // Criptografando FORA de Enviando: so fase Sending (e fila/pausa) conta.
        val uploading: List<TransferItem>
            get() = transfers.filter {
                it.direction == TransferDirection.Upload &&
                    it.phase != TransferPhaseUi.Encrypting &&
                    it.status != TransferStatus.Completed && it.status != TransferStatus.Failed
            }
        val encrypting: List<TransferItem>
            get() = transfers.filter { it.phase == TransferPhaseUi.Encrypting }
        val downloading: List<TransferItem>
            get() = transfers.filter {
                it.direction == TransferDirection.Download && it.status != TransferStatus.Completed && it.status != TransferStatus.Failed
            }
        val completed: List<TransferItem>
            get() = transfers.filter { it.status == TransferStatus.Completed }
        val errors: List<TransferItem>
            get() = transfers.filter { it.status == TransferStatus.Failed }
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private val jobs = ConcurrentHashMap<String, Job>()
    private val pausedFlags = ConcurrentHashMap<String, Boolean>()
    private val sourceById = ConcurrentHashMap<String, Pair<File?, Long>>()

    /** Acionador TEMP/demo (P0-1): enfileira upload de arquivo temporário
     *  com fases visíveis quando ha porta+chave; sem eles fica Queued. */
    fun enqueueDemoUpload() {
        val dir = java.io.File(
            android.os.Environment.getExternalStorageDirectory(),
            "Download",
        )
        val src = java.io.File(dir, "tele-vault-demo-upload.txt")
        runCatching {
            dir.mkdirs()
            if (!src.exists()) src.writeText("TeleVault P0-1 upload TEMP\n".repeat(4096))
        }
        enqueueUpload(src.name, src)
    }

    fun enqueueUpload(name: String, source: File): String {
        val job = TransferJob(
            name = name,
            direction = TransferDirection.Upload,
            source = source,
            totalBytes = source.length(),
        )
        sourceById[job.id] = source to job.totalBytes
        applyJob(job.copy(phase = TransferPhase.Queued))
        runJob(job)
        return job.id
    }

    fun enqueueDownload(name: String, msgId: Long, totalBytes: Long): String {
        val job = TransferJob(
            name = name,
            direction = TransferDirection.Download,
            totalBytes = totalBytes,
            msgId = msgId,
        )
        applyJob(job.copy(phase = TransferPhase.Queued))
        runJob(job)
        return job.id
    }

    /** Falha nomeada manual (TEMP/fakes): entra SO na aba Erros com a causa. */
    /** Gancho de teste de device (TEMP): aplica progresso externo da fila. */
    fun applyExternalProgressForTest(job: TransferJob) = applyJob(job)

    fun failJob(id: String, cause: String) {
        val current = _state.value.transfers.firstOrNull { it.id == id } ?: return
        jobs[id]?.cancel()
        applyItem(
            current.copy(
                status = TransferStatus.Failed,
                phase = TransferPhaseUi.Failed,
                error = cause.ifBlank { "Falha nomeada" },
            ),
        )
    }

    private fun runJob(job: TransferJob) {
        val port = portProvider()
        val key = masterKeyProvider()
        if (port == null || key == null) {
            // Sem porta/chave (demo): o ticker historico nao roda mais;
            // o item fica Queued visivel (nada de progresso falso).
            return
        }
        val executor = TransferExecutor(port, key)
        jobs[job.id] = viewModelScope.launch {
            try {
                val done = when (job.direction) {
                    TransferDirection.Upload -> executor.uploadJob(job, ::applyJob) { pausedFlags[job.id] == true }
                    TransferDirection.Download -> executor.downloadJob(job, ::applyJob) { pausedFlags[job.id] == true }
                }
                applyJob(done)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                applyJob(TransferJobCopy.fromItem(_state.value.transfers.firstOrNull { it.id == job.id }, job).copy(
                    phase = TransferPhase.Failed,
                    error = e.message ?: e.javaClass.simpleName,
                ))
            }
        }
    }

    private object TransferJobCopy {
        fun fromItem(item: TransferItem?, fallback: TransferJob): TransferJob = fallback.copy(
            partsDone = item?.partsDone ?: fallback.partsDone,
        )
    }

    private fun applyJob(job: TransferJob) {
        _state.update { current ->
            val item = job.toItem()
            val replaced = current.transfers.map { if (it.id == item.id) item else it }
            val base = if (replaced.any { it.id == item.id }) replaced else current.transfers + item
            current.copy(transfers = TransferQueuePolicy.enforceCapItems(base))
        }
    }

    private fun applyItem(item: TransferItem) {
        _state.update { current ->
            val replaced = current.transfers.map { if (it.id == item.id) item else it }
            current.copy(transfers = replaced)
        }
    }

    fun selectTab(index: Int) {
        _state.update { it.copy(tab = index) }
    }

    fun toggleExpanded(id: String) {
        _state.update { it.copy(expandedId = if (it.expandedId == id) null else id) }
    }

    fun pauseOrResume(id: String) {
        val nowPaused = pausedFlags[id] != true
        pausedFlags[id] = nowPaused
        _state.update { current ->
            current.copy(
                transfers = current.transfers.map { transfer ->
                    if (transfer.id != id) transfer else transfer.copy(
                        status = if (nowPaused) TransferStatus.Paused else TransferStatus.Active,
                        speedBytesPerSecond = if (nowPaused) 0 else transfer.speedBytesPerSecond,
                    )
                },
            )
        }
    }

    fun cancel(id: String) {
        jobs[id]?.cancel()
        pausedFlags[id] = false
        _state.update { current ->
            current.copy(
                transfers = current.transfers.map { transfer ->
                    if (transfer.id == id) transfer.copy(status = TransferStatus.Cancelled, speedBytesPerSecond = 0, progress = 0f) else transfer
                },
            )
        }
    }

    fun retry(id: String) {
        val item = _state.value.transfers.firstOrNull { it.id == id } ?: return
        pausedFlags[id] = false
        val job = TransferJob(
            id = id,
            name = item.name,
            direction = item.direction,
            source = sourceById[id]?.first,
            totalBytes = item.totalBytes,
            msgId = item.msgIdHint(),
        )
        _state.update { current ->
            current.copy(
                transfers = current.transfers.map { transfer ->
                    if (transfer.id == id) transfer.copy(
                        status = TransferStatus.Active,
                        progress = 0f,
                        speedBytesPerSecond = 2_000_000,
                        etaSeconds = 30,
                        error = null,
                        partsDone = 0,
                    ) else transfer
                },
            )
        }
        runJob(job)
    }

    fun clearCompleted() {
        _state.update {
            it.copy(
                transfers = it.transfers.filter { transfer -> transfer.status != TransferStatus.Completed },
                toast = "Histórico limpo",
            )
        }
    }

    fun clearErrors() {
        _state.update {
            it.copy(
                transfers = it.transfers.filter { transfer -> transfer.status != TransferStatus.Failed },
                toast = "Erros limpos",
            )
        }
    }

    fun remove(id: String) {
        jobs[id]?.cancel()
        pausedFlags.remove(id)
        val victim = _state.value.transfers.firstOrNull { it.id == id }
        // A6: só itens terminais/em fila viram snapshot de undo. Item ativo
        // remanescente seria "zumbi" (sem job, sem origem) se restaurado.
        val undoable = victim != null && transferSwipeAction(victim.status) == TransferSwipeAction.Remove
        if (!undoable) sourceById.remove(id)
        _state.update { current ->
            if (victim == null) return@update current
            current.copy(
                transfers = current.transfers.filterNot { transfer -> transfer.id == id },
                removed = if (undoable) victim else null,
            )
        }
    }

    /** Desfaz a última remoção (snackbar "Desfeito" do swipe). */
    fun undoRemove() {
        val restored = _state.value.removed ?: return
        _state.update { current ->
            current.copy(transfers = current.transfers + restored, removed = null)
        }
    }

    /** Descarta o snapshot de undo (snackbar expirou sem ação). */
    fun consumeUndo() {
        val dropped = _state.value.removed
        if (dropped != null) sourceById.remove(dropped.id)
        _state.update { it.copy(removed = null) }
    }

    fun consumeToast() {
        _state.update { it.copy(toast = null) }
    }

    override fun onCleared() {
        jobs.values.forEach { it.cancel() }
        super.onCleared()
    }

    private fun TransferJob.toItem(): TransferItem = TransferItem(
        id = id,
        name = name,
        direction = direction,
        status = when (phase) {
            TransferPhase.Queued -> TransferStatus.Queued
            TransferPhase.Encrypting, TransferPhase.Sending -> TransferStatus.Active
            TransferPhase.Paused -> TransferStatus.Paused
            TransferPhase.Completed -> TransferStatus.Completed
            TransferPhase.Failed -> TransferStatus.Failed
            TransferPhase.Cancelled -> TransferStatus.Cancelled
        },
        progress = progress,
        totalBytes = totalBytes,
        speedBytesPerSecond = if (phase == TransferPhase.Sending) 2_400_000 else 0,
        etaSeconds = 0,
        partsDone = partsDone,
        partsTotal = partsTotal,
        startedAt = startedAt,
        error = error,
        phase = when (phase) {
            TransferPhase.Queued -> TransferPhaseUi.Queued
            TransferPhase.Encrypting -> TransferPhaseUi.Encrypting
            TransferPhase.Sending -> TransferPhaseUi.Sending
            TransferPhase.Paused -> TransferPhaseUi.Paused
            TransferPhase.Completed -> TransferPhaseUi.Completed
            TransferPhase.Failed -> TransferPhaseUi.Failed
            TransferPhase.Cancelled -> TransferPhaseUi.Cancelled
        },
    )

    private fun TransferItem.msgIdHint(): Long? = null
}

/** Ação do gesto de swipe numa transferência, conforme o status. */
enum class TransferSwipeAction { PauseOrResume, Retry, Remove }

fun transferSwipeAction(status: TransferStatus): TransferSwipeAction = when (status) {
    TransferStatus.Active, TransferStatus.Paused -> TransferSwipeAction.PauseOrResume
    TransferStatus.Failed -> TransferSwipeAction.Retry
    else -> TransferSwipeAction.Remove
}
