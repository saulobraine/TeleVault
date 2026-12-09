package com.televault.ui.transfers

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.televault.ui.model.DemoData
import com.televault.ui.model.TransferDirection
import com.televault.ui.model.TransferItem
import com.televault.ui.model.TransferStatus
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** TransfersViewModel — abas, progresso simulado e ações de transferência. */
class TransfersViewModel : ViewModel() {

    data class State(
        val tab: Int = 0,
        val transfers: List<TransferItem> = DemoData.transfers,
        val expandedId: String? = null,
        val toast: String? = null,
    ) {
        val uploading: List<TransferItem> get() = transfers.filter { it.direction == TransferDirection.Upload && it.status != TransferStatus.Completed }
        val downloading: List<TransferItem> get() = transfers.filter { it.direction == TransferDirection.Download && it.status != TransferStatus.Completed }
        val completed: List<TransferItem> get() = transfers.filter { it.status == TransferStatus.Completed }
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var ticker: Job? = null

    init {
        ticker = viewModelScope.launch {
            while (true) {
                delay(650)
                _state.update { current ->
                    current.copy(
                        transfers = current.transfers.map { transfer ->
                            if (transfer.status != TransferStatus.Active) return@map transfer
                            val next = (transfer.progress + 0.022f).coerceAtMost(1f)
                            val done = next >= 1f
                            transfer.copy(
                                progress = next,
                                status = if (done) TransferStatus.Completed else TransferStatus.Active,
                                speedBytesPerSecond = if (done) 0 else transfer.speedBytesPerSecond,
                                etaSeconds = if (done) 0 else (transfer.etaSeconds - 3).coerceAtLeast(0),
                                partsDone = (next * transfer.partsTotal).toInt().coerceIn(0, transfer.partsTotal),
                            )
                        },
                    )
                }
            }
        }
    }

    fun selectTab(index: Int) {
        _state.update { it.copy(tab = index) }
    }

    fun toggleExpanded(id: String) {
        _state.update { it.copy(expandedId = if (it.expandedId == id) null else id) }
    }

    fun pauseOrResume(id: String) {
        _state.update {
            it.copy(
                transfers = it.transfers.map { transfer ->
                    if (transfer.id != id) transfer else when (transfer.status) {
                        TransferStatus.Active -> transfer.copy(status = TransferStatus.Paused, speedBytesPerSecond = 0)
                        TransferStatus.Paused -> transfer.copy(status = TransferStatus.Active, speedBytesPerSecond = 1_800_000)
                        else -> transfer
                    }
                },
            )
        }
    }

    fun cancel(id: String) {
        _state.update {
            it.copy(
                transfers = it.transfers.map { transfer ->
                    if (transfer.id == id) transfer.copy(status = TransferStatus.Cancelled, speedBytesPerSecond = 0, progress = 0f) else transfer
                },
            )
        }
    }

    fun retry(id: String) {
        _state.update {
            it.copy(
                transfers = it.transfers.map { transfer ->
                    if (transfer.id == id) transfer.copy(
                        status = TransferStatus.Active,
                        progress = 0f,
                        speedBytesPerSecond = 2_000_000,
                        etaSeconds = 30,
                        error = null,
                    ) else transfer
                },
            )
        }
    }

    fun clearCompleted() {
        _state.update {
            it.copy(
                transfers = it.transfers.filter { transfer -> transfer.status != TransferStatus.Completed },
                toast = "Histórico limpo",
            )
        }
    }

    fun remove(id: String) {
        _state.update { it.copy(transfers = it.transfers.filterNot { transfer -> transfer.id == id }) }
    }

    fun consumeToast() {
        _state.update { it.copy(toast = null) }
    }

    override fun onCleared() {
        ticker?.cancel()
        super.onCleared()
    }
}

/** Ação do gesto de swipe numa transferência, conforme o status. */
enum class TransferSwipeAction { PauseOrResume, Retry, Remove }

fun transferSwipeAction(status: TransferStatus): TransferSwipeAction = when (status) {
    TransferStatus.Active, TransferStatus.Paused -> TransferSwipeAction.PauseOrResume
    TransferStatus.Failed -> TransferSwipeAction.Retry
    else -> TransferSwipeAction.Remove
}

