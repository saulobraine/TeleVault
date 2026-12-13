package com.televault.transfers

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import com.televault.ui.theme.TeleVaultTheme
import com.televault.ui.transfers.TransfersScreen
import com.televault.ui.transfers.TransfersViewModel

/** Host vazio (so teste device) p/ montar TransfersScreen com a VM fake
 *  sem colidir com o setContent da MainActivity real. */
class TransfersHostActivity : ComponentActivity() {

    lateinit var vm: TransfersViewModel
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingVm?.let { mount(it) }
    }

    /** Injeta a VM de teste apos a criacao (a regra sobe a activity antes). */
    fun setVmForTest(viewModel: TransfersViewModel) {
        pendingVm = viewModel
        mount(viewModel)
    }

    private fun mount(viewModel: TransfersViewModel) {
        vm = viewModel
        setContent {
            TeleVaultTheme {
                TransfersScreen(onNavigate = {}, viewModel = vm)
            }
        }
    }

    companion object {
        @Volatile var pendingVm: TransfersViewModel? = null
    }
}
