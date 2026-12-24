package com.televault.ui.drive

import com.televault.ui.components.SafeName
import com.televault.ui.model.DriveItem
import com.televault.ui.model.DriveKind
import com.televault.ui.navigation.previewDeepLink
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * A2/A3/A4 (review Watchtower):
 *  - A2: `move()` no modo demo apagava o item e não o inseria no destino, e
 *    não bloqueava mover uma pasta para dentro de si/descendente.
 *  - A3: `createSubfolder()` criava na pasta visível em vez do alvo.
 *  - A4: "Copiar link" não encodava o nome (quebra em `&`, `?`, `#`, espaço).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DriveMoveTest {

    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    private fun folder(name: String, id: String = "/$name") = DriveItem(
        id = id,
        name = name,
        kind = DriveKind.Folder,
    )

    @Test
    fun `criar subpasta no demo insere no cache do alvo e nao na pasta visivel`() = runTest(dispatcher) {
        val viewModel = DriveViewModel(sessionProvider = { null })
        viewModel.navigateTo("")
        advanceUntilIdle()

        viewModel.createSubfolder(folder("fotos"), "2026")

        assertTrue("a pasta atual (raiz) não deve ganhar o item", viewModel.state.value.items.isEmpty())
        viewModel.navigateTo("fotos")
        advanceUntilIdle()
        assertEquals(listOf("2026"), viewModel.state.value.items.map { it.name })
    }

    @Test
    fun `mover no demo remove da origem e insere no destino`() = runTest(dispatcher) {
        val viewModel = DriveViewModel(sessionProvider = { null })
        viewModel.navigateTo("fotos")
        advanceUntilIdle()
        viewModel.createSubfolder(folder("fotos"), "2026")
        val sub = viewModel.state.value.items.first()

        viewModel.move(sub, "")

        assertTrue("origem deve ficar vazia", viewModel.state.value.items.none { it.name == "2026" })
        viewModel.navigateTo("")
        advanceUntilIdle()
        assertTrue(
            "destino deve receber o item movido",
            viewModel.state.value.items.any { it.name == "2026" },
        )
    }

    @Test
    fun `mover pasta para dentro de si ou de descendente e recusado`() = runTest(dispatcher) {
        val viewModel = DriveViewModel(sessionProvider = { null })
        viewModel.navigateTo("fotos")
        advanceUntilIdle()
        viewModel.createSubfolder(folder("fotos"), "2026")
        val sub = viewModel.state.value.items.first()

        viewModel.move(sub, "fotos/2026")
        assertTrue("item continua na origem", viewModel.state.value.items.any { it.name == "2026" })
        assertTrue(
            "toast explica a recusa",
            viewModel.state.value.toast.orEmpty().contains("Não é possível mover"),
        )
    }

    @Test
    fun `copiar link url-encoda nomes com caracteres de query`() {
        val link = previewDeepLink(msgId = 42, name = "foto & video #1?.jpg")
        assertEquals("televault://preview/42?part=0&name=foto%20%26%20video%20%231%3F.jpg", link)
        assertFalse("o nome cru não pode vazar na query", link.contains("video #1"))
    }

    @Test
    fun `nome de deep link malicioso vira basename seguro`() {
        assertEquals("indice.json", SafeName.sanitize("../../../indice.json"))
        assertEquals("passwd", SafeName.sanitize("..\\..\\etc\\passwd"))
        assertEquals("a_b", SafeName.sanitize("a\u0000b"))
        assertEquals(SafeName.DEFAULT, SafeName.sanitize(".."))
        assertEquals("", SafeName.sanitize("...", fallback = ""))
    }
}
