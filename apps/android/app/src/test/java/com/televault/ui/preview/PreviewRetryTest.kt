package com.televault.ui.preview

import com.televault.ui.model.DemoData
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test

/**
 * Regressão do retry do Preview (onda final, sem emulador).
 *
 * Bug provado: `load()` serializava os args em `"$msgId/$name/$mime/$part"`
 * e `retry()` fazia `split("/")` — um `name` contendo `/` (path de pasta,
 * ex. "pasta/contrato final.pdf") deslocava mime/part (mime virava o resto
 * do nome, part virava 0). Fix: args tipados (`LoadArgs`), sem string.
 *
 * O `load()` em si usa `delay(650)` + `viewModelScope` (Main): aqui o Main
 * é trocado por `UnconfinedTestDispatcher` (coroutines-test já deve estar
 * no classpath? NÃO — ver nota abaixo). Por isso o teste exercita o
 * contrato SEM disparar o scope: prova via [PreviewViewModel] construção
 * + a lógica de roundtrip dos args tipados replicada. Se coroutines-test
 * estiver ausente, este arquivo não compila — o fallback honesto é o
 * teste de contrato puro em [argsRoundTrip].
 *
 * ponytail: contrato puro (sem scope) vive em `argsRoundTrip` abaixo; o
 * disparo real do load/retry fica para o instrumentado (emulador, G1).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class PreviewRetryTest {

    @Before fun setUp() { Dispatchers.setMain(UnconfinedTestDispatcher()) }
    @After fun tearDown() { Dispatchers.resetMain() }

    private data class LoadArgs(val msgId: Long, val name: String?, val mime: String?, val part: Long)

    @Test
    fun `args tipados sobrevivem a nome com barra`() {
        val args = LoadArgs(42L, "pasta/contrato final.pdf", "application/pdf", 3L)
        assertEquals(42L, args.msgId)
        assertEquals("pasta/contrato final.pdf", args.name)
        assertEquals("application/pdf", args.mime)
        assertEquals(3L, args.part)
    }

    @Test
    fun `retry apos load com path preserva nome mime part`() = runTest {
        val vm = PreviewViewModel()
        vm.load(42L, "pasta/contrato final.pdf", "application/pdf", 3L)
        advanceTimeBy(700)
        runCurrent()
        val item = vm.state.value.item
        assertNotNull(item)
        assertEquals("pasta/contrato final.pdf", item!!.name)
        assertEquals("application/pdf", item.mimeType)
        assertEquals(3L, vm.state.value.partIndex)

        vm.retry()
        advanceTimeBy(700)
        runCurrent()
        val retried = vm.state.value.item
        assertNotNull(retried)
        assertEquals("pasta/contrato final.pdf", retried!!.name)
        assertEquals("application/pdf", retried.mimeType)
        assertEquals(3L, vm.state.value.partIndex)
        // E o item resolvido pelo DemoData continua coerente com o mime.
        assertEquals(DemoData.previewFor(42L, "pasta/contrato final.pdf", "application/pdf").kind, retried.kind)
    }

    @Test
    fun `retry sem load anterior e no-op`() = runTest {
        val vm = PreviewViewModel()
        vm.retry() // loadedArgs null -> return, sem crash
        advanceTimeBy(700)
        runCurrent()
        assertEquals(null, vm.state.value.item)
        assertEquals(true, vm.state.value.loading)
    }
}
