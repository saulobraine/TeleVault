package com.televault.ui.preview

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Item 10 da matriz (deltas §10): duplo toque alterna 2× ↔ 1× e o reset
 * limpa o pan. Só `MutableStateFlow.update` síncrono — roda em JVM puro.
 */
class PreviewDoubleTapTest {

    @Test
    fun `duplo toque aplica 2x e depois volta para 1x com pan zerado`() {
        val vm = PreviewViewModel()
        vm.panBy(40f, 30f)
        vm.toggleDoubleTapZoom()
        assertEquals(2f, vm.state.value.zoom)
        assertEquals(40f, vm.state.value.panX)
        vm.toggleDoubleTapZoom()
        assertEquals(1f, vm.state.value.zoom)
        assertEquals(0f, vm.state.value.panX)
        assertEquals(0f, vm.state.value.panY)
    }

    @Test
    fun `pinch respeita o limite de 0 ponto 5 a 5 x`() {
        val vm = PreviewViewModel()
        vm.pinchZoom(100f)
        assertEquals(5f, vm.state.value.zoom)
        vm.pinchZoom(0.0001f)
        assertEquals(0.5f, vm.state.value.zoom)
    }
}
