package com.televault.ui.logs

import com.televault.ui.model.LogLevel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Item 8 da matriz (deltas §8): o antigo ícone pause/play virou Switch
 * rotulado "Auto-scroll". O contrato de estado é o mesmo: desligar o auto
 * pausa o stream (senão o Switch seria só decoração) e religar retoma.
 * Só `MutableStateFlow.update` síncrono — nada de esperar o ticker de 3,5s.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LogsAutoScrollTest {

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())
    @After fun tearDown() = Dispatchers.resetMain()

    @Test
    fun `desligar auto-scroll pausa o stream e religar retoma`() {
        val vm = LogsViewModel()
        val initial = vm.state.value.autoScroll
        assertTrue("auto-scroll liga por padrao", initial)
        vm.setAutoScroll(false)
        assertFalse(vm.state.value.autoScroll)
        assertTrue("pausar acompanha o auto-scroll", vm.state.value.paused)
        vm.setAutoScroll(true)
        assertTrue(vm.state.value.autoScroll)
        assertFalse(vm.state.value.paused)
    }

    @Test
    fun `filtro de nivel e multi-select e todos restaura`() {
        val vm = LogsViewModel()
        vm.toggleLevel(LogLevel.Warn)
        assertFalse(LogLevel.Warn in vm.state.value.levels)
        assertTrue(vm.state.value.visible.none { it.level == LogLevel.Warn })
        vm.selectAllLevels()
        assertEquals(LogLevel.values().toSet(), vm.state.value.levels)
    }

    @Test
    fun `expandir um item fecha o anterior`() {
        val vm = LogsViewModel()
        val first = vm.state.value.logs.first().id
        vm.select(first)
        assertEquals(first, vm.state.value.selectedId)
        vm.select(first)
        assertEquals(null, vm.state.value.selectedId)
    }

    @Test
    fun `limpar zera a lista visivel`() {
        val vm = LogsViewModel()
        vm.clear()
        assertTrue(vm.state.value.visible.isEmpty())
    }
}
